import { BrowserWindow } from 'electron'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * HTML → PNG 渲染核心（无节点语义的纯能力模块）。
 *
 * 用隐藏的离屏 BrowserWindow 把 HTML 渲染成 PNG：这是 Electron 主进程能力，
 * 放在独立模块而不是脚本沙箱里——沙盒子进程是纯 Node 环境（无 DOM/canvas），
 * 而「布局引擎 + 截图」天然属于浏览器内核。两个消费方：
 *  - render.html2png 节点执行器（节点语义：取 HTML → 渲染 → 落盘 → 输出）
 *  - 脚本沙盒的 html2png() 内建 API（经 RPC 从子进程桥回主进程执行）
 */

export const HARD_TIMEOUT_MS = 90_000
/** 内容高度硬上限（防超大页面拖爆内存） */
export const MAX_CONTENT_HEIGHT = 12_000

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

export interface Html2PngParams {
  html: string
  viewportWidth: number
  scale: number
  background: string
}

export interface Html2PngResult {
  png: Buffer
  width: number
  height: number
}

/** 视口宽度收敛到合法区间（100~8000） */
export function clampViewportWidth(value: unknown): number {
  const n = Math.round(Number(value ?? 1280))
  if (!Number.isFinite(n)) return 1280
  return Math.min(8000, Math.max(100, n))
}

/** 缩放倍率收敛到合法区间（1~4） */
export function clampScale(value: unknown): number {
  const n = Number(value ?? 2)
  if (!Number.isFinite(n)) return 2
  return Math.min(4, Math.max(1, n))
}

/** 背景色收敛：空值统一白底 */
export function clampBackground(value: unknown): string {
  return String(value ?? '#ffffff').trim() || '#ffffff'
}

/**
 * 外层包一层完整文档：注入背景色与 charset；body 加 0.05px padding
 * 阻断子元素 margin 塌陷穿透（否则 offsetHeight 量不到首尾 margin，截图底部被裁）。
 * 已含 <body> 的 HTML 视为完整文档直通。
 */
export function wrapHtmlDocument(html: string, background: string): string {
  return html.includes('<body')
    ? html
    : `<!DOCTYPE html><html><head><meta charset="UTF-8"><style>body{margin:0;padding:0.05px;background:${background};}</style></head><body>${html}</body></html>`
}

/**
 * 离屏渲染核心。
 * - offscreen 渲染不依赖窗口管理器，隐藏窗口也能持续绘制，capturePage 可靠；
 * - 高清：视口与窗口整体放大 scale 倍 + 根元素 CSS zoom=scale —— 内容按 scale
 *   倍布局渲染，截图物理尺寸即 width*scale，矢量级清晰（webContents.setZoomFactor
 *   只会放大内容裁窄视野、帧尺寸不变，nativeImage.resize 是拉伸会糊，都不用）。
 */
export async function renderHtmlToPng(options: Html2PngParams, signal: AbortSignal): Promise<Html2PngResult> {
  const { html, viewportWidth, scale, background } = options
  const win = new BrowserWindow({
    width: viewportWidth,
    height: 800,
    show: false,
    frame: false,
    webPreferences: {
      offscreen: true,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  })

  // 渲染 + 截图整体兜底超时；外部 abort 也要把窗口销毁掉
  const timer = setTimeout(() => win.destroy(), HARD_TIMEOUT_MS)
  const onAbort = () => {
    if (!win.isDestroyed()) win.destroy()
  }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    // data URL 免临时文件；报告级 HTML（几十 KB~MB 级）均可用
    await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)

    // 等字体就绪 + 两帧 rAF：保证首屏样式与自定义字体已绘制
    await win.webContents
      .executeJavaScript(
        `(function () {
          return new Promise(function (resolve) {
            var fontsReady = document.fonts && document.fonts.ready
              ? document.fonts.ready
              : Promise.resolve()
            fontsReady.then(function () {
              requestAnimationFrame(function () { requestAnimationFrame(function () { resolve(true) }) })
            })
          })
        })()`
      )
      .catch(() => undefined)

    // 先量内容逻辑尺寸（zoom 之前）。body 尺寸在包裹模板阻断 margin 塌陷后即为
    // 完整内容尺寸；而 documentElement 的 scroll 尺寸会被视口撑大（内容不足时
    // 等于视口尺寸，产生大片空白），故取两者较小值防虚高
    const size = (await win.webContents.executeJavaScript(
      `(function () {
        const bw = document.body.scrollWidth
        const bh = document.body.offsetHeight
        const hw = document.documentElement.scrollWidth
        const hh = document.documentElement.scrollHeight
        return {
          w: Math.ceil(Math.min(hw, Math.max(bw, 1))),
          h: Math.ceil(Math.min(hh, Math.max(bh, 1)))
        }
      })()`
    )) as { w: number; h: number }

    // 布局宽：以配置视口宽为准；内容自身超宽（nowrap 表格）则尊重内容宽度完整渲染
    const contentWidth = Math.max(1, Math.min(Math.max(size.w || viewportWidth, viewportWidth), 16000 / scale))
    // 内容逻辑高夹在「物理上限 / scale」内，保证输出不超过硬上限
    const contentHeight = Math.max(1, Math.min(size.h || 800, Math.ceil(MAX_CONTENT_HEIGHT / scale)))

    // 高清：根元素 CSS zoom 放大内容，窗口随之放大 scale 倍，帧物理尺寸 = 逻辑尺寸 × scale
    if (scale !== 1) {
      await win.webContents.executeJavaScript(
        `document.documentElement.style.zoom = ${JSON.stringify(String(scale))}`
      )
    }
    win.setContentSize(contentWidth * scale, contentHeight * scale)
    await sleep(220) // 等重排 + 一帧绘制落盘

    const image = await win.webContents.capturePage()
    const png = image.toPNG()
    return { png, width: image.getSize().width, height: image.getSize().height }
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', onAbort)
    if (!win.isDestroyed()) win.destroy()
  }
}

export interface RenderToFileParams extends Html2PngParams {
  /** PNG 落盘目录（运行级 download 目录） */
  downloadDir: string
  signal: AbortSignal
  onLog?: (message: string) => void
  /** 文件名前缀（不含扩展名），默认 html2png-<ts> */
  baseName?: string
}

export interface RenderToFileResult {
  /** dataURL 形式的 PNG（data:image/png;base64,...），供预览与 HTTP 上传 */
  image: string
  /** 落盘绝对路径，供「发文件/上传」类下游使用 */
  path: string
  width: number
  height: number
}

/** 渲染 + 落盘 + 统一输出形状：节点执行器与沙盒 API 共用的最后一公里 */
export async function renderToPngFile(params: RenderToFileParams): Promise<RenderToFileResult> {
  const wrapped = wrapHtmlDocument(params.html, params.background)
  params.onLog?.(`离屏渲染中：视口 ${params.viewportWidth}px，缩放 ${params.scale}x`)

  const result = await renderHtmlToPng(
    { html: wrapped, viewportWidth: params.viewportWidth, scale: params.scale, background: params.background },
    params.signal
  )

  await mkdir(params.downloadDir, { recursive: true })
  const filePath = join(params.downloadDir, `${params.baseName || 'html2png'}-${Date.now()}.png`)
  await writeFile(filePath, result.png)

  params.onLog?.(`截图完成：${result.width}x${result.height}，${Math.round(result.png.length / 1024)}KB`)
  return {
    image: `data:image/png;base64,${result.png.toString('base64')}`,
    path: filePath,
    width: result.width,
    height: result.height
  }
}
