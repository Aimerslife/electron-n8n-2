/**
 * 报告 HTML 渲染原语（主进程）：离线窗口加载自包含 HTML → PDF / 整页图片。
 *
 * 与取数逻辑分离：本模块不碰数据库，只处理「给定 HTML 如何出图/出纸」，
 * 便于独立复用与验证（报告推送、手动导出、排障探针共用同一套参数）。
 *
 * 隐藏窗口使用独立内存 session：生产环境 defaultSession 带
 * `script-src 'self'` CSP，而报告 HTML 的图表靠内联 echarts 绘制，被拦掉会整页空白。
 */
import { BrowserWindow } from 'electron'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** echarts 发行版路径（dev 与打包后都在 node_modules 内；common.min 含全部图表类型） */
function echartsScriptPath(): string {
  return require.resolve('echarts/dist/echarts.common.min.js')
}

/** 内容 HTML 里的占位符替换为内联 echarts 脚本（自包含单文件，离线可开） */
export function inlineEcharts(html: string): string {
  const src = echartsScriptPath()
  return html.replace('/*__ECHARTS_INLINE__*/', () => {
    // 同步读一次（1MB 级）；读失败导出的图表块退化为提示文字
    return readFileSync(src, 'utf8')
  })
}

/** 临时 HTML 文件（隐藏窗口 loadFile 用；流程结束清理） */
async function writeTempHtml(html: string): Promise<{ tmpFile: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'flowpilot-report-'))
  const tmpFile = join(dir, 'report.html')
  await writeFile(tmpFile, html, 'utf8')
  return { tmpFile, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

/** 渲染宽度（与手动导出 PDF 的窗口宽一致；长图也按这个宽度截） */
const RENDER_WIDTH = 1200

export interface HiddenReportWindow {
  win: BrowserWindow
  cleanup: () => Promise<void>
}

/**
 * 打开隐藏窗口加载报告 HTML（自动补内联 echarts），图表渲染稳定后返回。
 * 调用方负责 finally 里 cleanup()。
 */
export async function openHiddenReport(html: string): Promise<HiddenReportWindow> {
  const { tmpFile, cleanup } = await writeTempHtml(inlineEcharts(html))
  const win = new BrowserWindow({
    show: false,
    width: RENDER_WIDTH,
    height: 1600,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      partition: 'reportdoc-render'
    }
  })
  try {
    await win.loadFile(tmpFile)
    // echarts init + 首帧布局
    await new Promise((r) => setTimeout(r, 600))
    await settleCharts(win)
  } catch (error) {
    win.destroy()
    await cleanup()
    throw error
  }
  return {
    win,
    cleanup: async () => {
      win.destroy()
      await cleanup()
    }
  }
}

/**
 * 截图/打印前把图表动画关掉重画一次。
 * ECharts 默认入场动画 1000ms，600ms 时截图会截到半截柱子/半张饼图。
 */
async function settleCharts(win: BrowserWindow): Promise<void> {
  try {
    await win.webContents.executeJavaScript(`
      (function () {
        var nodes = document.querySelectorAll('.rdoc-chart[data-option]')
        for (var i = 0; i < nodes.length; i++) {
          try {
            var opt = JSON.parse(nodes[i].getAttribute('data-option'))
            opt.animation = false
            var inst = window.echarts.getInstanceByDom(nodes[i]) || window.echarts.init(nodes[i])
            inst.setOption(opt, true)
          } catch (e) {}
        }
        return nodes.length
      })()
    `)
    await new Promise((r) => setTimeout(r, 200))
  } catch {
    /* 页面没有 echarts（图表块为空）时忽略 */
  }
}

/** 渲染 PDF（A4 纸张，与手动「导出 PDF」同参数） */
export async function htmlToPdf(html: string): Promise<Buffer> {
  const { win, cleanup } = await openHiddenReport(html)
  try {
    const buffer = win.webContents.isCrashed()
      ? null
      : await win.webContents.printToPDF({
          printBackground: true,
          margins: { top: 0.4, bottom: 0.4, left: 0.4, right: 0.4 }
        })
    if (!buffer || buffer.byteLength === 0) throw new Error('报告 PDF 渲染结果为空')
    return buffer
  } finally {
    await cleanup()
  }
}

/** 整页截图上限：Chromium 纹理高度硬上限约 16384px，超长报告等比缩小而不是整张截断 */
const MAX_IMAGE_HEIGHT = 16_000

/**
 * 渲染整页图片（PNG；超过飞书 10MB 上限时退化为 JPEG）。
 * 报告是竖长版面，用 CDP 的 captureBeyondViewport 一次截完整页。
 * 内容超过纹理高度上限时等比缩小（scale<1），保证「一张图里有全部内容」。
 */
export async function htmlToImage(html: string): Promise<Buffer> {
  const { win, cleanup } = await openHiddenReport(html)
  try {
    const size = (await win.webContents.executeJavaScript(`
      ({
        width: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth, ${RENDER_WIDTH}),
        height: Math.max(document.documentElement.scrollHeight, document.body.scrollHeight)
      })
    `)) as { width: number; height: number }
    const width = Math.round(size.width)
    const fullHeight = Math.round(size.height)
    // 超长报告：按比例缩小到上限高度，内容不丢（字体略小但整篇完整）
    const scale = fullHeight > MAX_IMAGE_HEIGHT ? MAX_IMAGE_HEIGHT / fullHeight : 1
    const png = await capture(win, width, fullHeight, 'png', scale)
    // 飞书图片上限 10MB：超了就换有损格式（报告以文字/图表为主，JPEG 观感可接受）
    if (png.byteLength <= 9.5 * 1024 * 1024) return png
    return await capture(win, width, fullHeight, 'jpeg', scale)
  } finally {
    await cleanup()
  }
}

async function capture(
  win: BrowserWindow,
  width: number,
  height: number,
  format: 'png' | 'jpeg',
  scale = 1
): Promise<Buffer> {
  const wc = win.webContents
  let attached = false
  try {
    wc.debugger.attach('1.3')
    attached = true
    // CDP 整页截图：偶发在隐藏窗口 + 软渲染下不返回，硬超时后走 capturePage 兜底
    const result = (await withTimeout(
      wc.debugger.sendCommand('Page.captureScreenshot', {
        format,
        ...(format === 'jpeg' ? { quality: 85 } : {}),
        captureBeyondViewport: true,
        clip: { x: 0, y: 0, width, height, scale }
      }) as Promise<{ data: string }>,
      15_000
    )) as { data: string }
    const buffer = Buffer.from(result.data, 'base64')
    if (buffer.byteLength) return buffer
  } catch {
    /* 下面是兜底路径 */
  } finally {
    if (attached) {
      try {
        wc.debugger.detach()
      } catch {
        /* 窗口已销毁 */
      }
    }
  }

  // 兜底：窗口撑到（缩放后的）内容高度后截可视区；缩放在这里用 zoomFactor 近似
  const outWidth = Math.max(1, Math.round(width * scale))
  const outHeight = Math.max(1, Math.round(height * scale))
  try {
    if (scale !== 1) wc.setZoomFactor(scale)
    win.setContentSize(outWidth, Math.min(outHeight, 12_000))
  } catch {
    /* 窗口尺寸超限 */
  }
  await new Promise((r) => setTimeout(r, 300))
  const image = await wc.capturePage()
  const buffer = format === 'png' ? image.toPNG() : image.toJPEG(85)
  if (!buffer.byteLength) throw new Error('报告截图结果为空')
  return buffer
}

/** Promise 超时保护：避免 CDP 调用在异常环境下永久挂起 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`渲染超时（${ms}ms）`)), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      }
    )
  })
}
