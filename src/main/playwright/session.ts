/**
 * 内嵌浏览器会话（开发文档 7.4 方案 A：CDP 截图流 + 事件反向转发）。
 *
 * 关键实现细节：
 *  - `Page.startScreencast` 是「脏区驱动 + 上限帧率」：静态页面几乎不产帧，滚动/动画时才满帧。
 *    这是能力边界而不是 bug，因此渲染层不能依赖「每帧必到」。
 *  - 每帧必须 `Page.screencastFrameAck` 回执，否则 CDP 会停止推送后续帧。
 *  - 坐标换算是**渲染层用显示尺寸/视口尺寸的比例算好后传进来的**，主进程只做转发，
 *    这样 devicePixelRatio 与 CSS 缩放的双重换算只在一处发生，容易排查。
 */
import {
  chromium,
  type Browser,
  type BrowserContext,
  type CDPSession,
  type Frame,
  type Page
} from 'playwright-core'
import type {
  BrowserEvent,
  BrowserInputKeyboard,
  BrowserInputMouse,
  DomElementInfo,
  Viewport
} from '@shared/browser'
import { PICKER_INIT_SCRIPT } from './picker-script'
import { resolveBrowserExecutable } from './resolve'
import { listDescendants } from '../utils/proc'
import { generateSelectors, type PickedElementInfo } from './selector-gen'
import {
  hasUsableStorageState,
  loadStorageState,
  saveStorageState,
  storageStateInfo
} from './storage-state'
import { browserLog } from '../utils/logger'

/**
 * 截流参数：这是「内嵌浏览器」唯一的分辨率来源，调低一档画面就肉眼可见地糊。
 * quality 78 是文字场景的分水岭（65 会出现明显色块）；上限按 1920 设备像素给，
 * 让 150% / 200% 缩放的屏幕也能做到 1 物理像素对应 1 图像像素。
 */
const SCREENCAST_QUALITY = 78
/** 覆盖 1440×900 视口 @1.5 DPR（2160×1350）：低于这个数，默认视口会被降采样 */
const SCREENCAST_MAX_WIDTH = 2160
const SCREENCAST_MAX_HEIGHT = 1350
/** 40ms(25fps) 在 1920 宽下 IPC 压力偏大，50ms(20fps) 足够跟手 */
const MIN_FRAME_INTERVAL_MS = 50
const HTML_MAX_BYTES = 1_600_000

export interface SessionOptions {
  sessionId: string
  workflowId: string
  loginMode: 'guest' | 'authed'
  workspaceDir: string
  url: string
  viewport: Viewport
  userAgent?: string | null
  picking: boolean
  /** 归属的运行 id：正式运行的浏览器按运行统计资源（编辑器内打开的会话为 null） */
  runId?: string | null
  /**
   * 是否无头运行。
   * 刻意设为必填：编辑器内嵌浏览器必须无头（它要投屏到界面），
   * 而正式运行由设置项决定 —— 两者语义不同，不该有一个「默认值」蒙混过去。
   */
  headless: boolean
  /** 默认操作超时（来自设置项）。不传则退回 30s，保持旧行为 */
  defaultTimeoutMs?: number
  /** 显示端 DPR：渲染与截流都按它放大，避免高 DPI 屏上画面发虚 */
  deviceScaleFactor?: number
  /**
   * 绑定的凭证 id（M4.4 / 7.2）。
   * 有绑定时登录态快照按凭证保存，同一网站的不同工作流可共用一份登录态；
   * 没有绑定时退回旧行为（按工作流 id 保存），保证历史快照仍可用。
   */
  credentialId?: string | null
}

/* ------------------------------------------------------------------ */
/* 进程归属                                                            */
/* ------------------------------------------------------------------ */

/** 认领 Chromium 子进程的延迟：GPU / 渲染进程是启动后逐步 fork 的，一次快照会漏 */
const PID_ABSORB_DELAY_MS = 1500

/** 已被某个会话认领的 pid。会话关闭时释放，避免 pid 复用导致张冠李戴 */
const claimedPids = new Set<number>()

/** 认领「baseline 之后新出现、且还没被别的会话认领」的子孙进程 */
async function claimNewPids(baseline: Set<number>): Promise<number[]> {
  const current = await listDescendants(process.pid)
  const fresh: number[] = []
  for (const pid of current) {
    if (baseline.has(pid) || claimedPids.has(pid)) continue
    claimedPids.add(pid)
    fresh.push(pid)
  }
  return fresh
}



export class BrowserSession {
  readonly sessionId: string
  readonly workflowId: string
  /** 归属的运行 id（编辑器会话为 null）。运行结束后可被 adopt() 摘掉，交给编辑器持有 */
  runId: string | null

  /** 本会话认领的浏览器进程（含自身的子孙，用于按运行统计资源） */
  private ownedProcessIds: number[] = []

  private browser: Browser | null = null
  private context: BrowserContext | null = null
  private page: Page | null = null
  private cdp: CDPSession | null = null
  private viewport: Viewport
  /** 显示端 DPR：浏览器按它渲染，截流分辨率也乘它 */
  private scaleFactor: number
  private picking: boolean
  private lastFrameAt = 0
  private frameInFlight = false
  private closed = false
  private lastPicked: PickedElementInfo | null = null
  /** 延迟认领 PID 的定时器：会话关闭后必须清掉，否则会去操作已释放的认领表 */
  private absorbTimer: NodeJS.Timeout | null = null
  /** 并发 dispose 合并：页面崩溃与用户关闭可能同时触发 */
  private disposePromise: Promise<void> | null = null

  constructor(
    private readonly options: SessionOptions,
    private readonly emit: (event: BrowserEvent) => void,
    /** 会话自行关闭（页面崩溃/用户关页面）时通知会话池摘除自己 */
    private readonly onClosed?: () => void
  ) {
    this.sessionId = options.sessionId
    this.workflowId = options.workflowId
    this.runId = options.runId ?? null
    this.viewport = options.viewport
    this.picking = options.picking
    // DPR 决定渲染分辨率：1x 的图铺到 150% 缩放的窗口上一定发虚
    this.scaleFactor = Math.max(1, Math.min(3, options.deviceScaleFactor ?? 1))
  }

  /** 本会话占用的浏览器进程（调用方可再展开子孙获得完整进程树） */
  get ownedPids(): number[] {
    return [...this.ownedProcessIds]
  }

  /**
   * 从运行归因里摘出来，改由编辑器持有。
   * 测试运行结束后用户还要接着看最后那个页面：关掉再按起始 URL 重开会跳回首页，
   * 所以保留连接，只把归属改成「预览」。
   */
  adopt(): void {
    this.runId = null
  }

  get currentUrl(): string {
    return this.page?.url() ?? this.options.url
  }

  getPage(): Page {
    if (!this.page) throw new Error('浏览器会话未就绪')
    return this.page
  }

  get currentViewport(): Viewport {
    return this.viewport
  }

  /** 登录态快照的存储键：优先凭证（跨工作流复用），否则按工作流隔离 */
  private get storageStateKey(): string {
    return this.options.credentialId || this.options.workflowId
  }

  /** 读取登录态：凭证键优先；凭证没有快照时回退到「按工作流保存」的历史快照 */
  private loadStorage(): ReturnType<typeof loadStorageState> {
    const primary = loadStorageState(this.options.workspaceDir, this.storageStateKey)
    if (primary.state || !this.options.credentialId) return primary
    return loadStorageState(this.options.workspaceDir, this.options.workflowId)
  }

  get isPicking(): boolean {
    return this.picking
  }

  /** 当前会话是否复用了登录态（决定「登录状态检测」节点能否判定为有凭证） */
  get loginMode(): 'guest' | 'authed' {
    return this.options.loginMode
  }

  /** 该会话复用的凭证 id：清除登录态时按它找到需要一并关闭的会话 */
  get credentialId(): string | null {
    return this.options.credentialId ?? null
  }

  /**
   * 登录态快照元信息（会解一次密确认内容非空）。
   *
   * 读取顺序与 `loadStorage()` 保持一致：凭证键优先，凭证没有快照时回退到
   * 「按工作流保存」的历史快照 —— 否则会出现「实际已登录、检测节点却说没凭证」的自相矛盾。
   */
  stateInfo(): {
    exists: boolean
    key: string
    updatedAt: number | null
    encrypted: boolean
    path: string | null
  } {
    const primaryKey = this.storageStateKey
    const primary = storageStateInfo(this.options.workspaceDir, primaryKey)
    if (primary.exists || !this.options.credentialId) return { ...primary, key: primaryKey }
    const fallbackKey = this.options.workflowId
    return { ...storageStateInfo(this.options.workspaceDir, fallbackKey), key: fallbackKey }
  }

  /**
   * 立即把当前登录态落盘（延长快照有效期）。
   *
   * 与 `close()` 时保存用的是同一套加密逻辑，区别是这里可以**主动**触发：
   * 「登录状态检测」节点按刷新间隔调用它，长驻会话不用等浏览器关闭。
   *
   * 只在 authed 模式下保存：guest 会话里没有任何登录态，写进去会把已有凭证覆盖成
   * 「未登录」的 Cookie 集合，比不刷新糟糕得多。
   */
  async persistStorageState(): Promise<{
    saved: boolean
    cookies: number
    updatedAt: string | null
  }> {
    if (this.options.loginMode !== 'authed' || !this.context) {
      return { saved: false, cookies: 0, updatedAt: null }
    }
    try {
      const state = await this.context.storageState()
      const cookies = state.cookies?.length ?? 0
      if (!hasUsableStorageState(state)) {
        return { saved: false, cookies: 0, updatedAt: null }
      }
      saveStorageState(this.options.workspaceDir, this.storageStateKey, state)
      browserLog.info('登录态快照已刷新', {
        workflow: this.options.workflowId,
        credential: this.options.credentialId ?? null,
        cookies
      })
      return { saved: true, cookies, updatedAt: new Date().toISOString() }
    } catch (error) {
      browserLog.warn('刷新登录态快照失败', error)
      return { saved: false, cookies: 0, updatedAt: null }
    }
  }

  /** 页面操作默认超时：设置项优先，但不得低于 3s（过小会让真实站点必然超时） */
  private get defaultTimeout(): number {
    const configured = this.options.defaultTimeoutMs ?? 0
    return configured > 0 ? Math.max(3_000, configured) : 30_000
  }

  /** 导航超时：导航天然比元素操作慢，取默认值与 45s 的较大者 */
  private get navigationTimeout(): number {
    return Math.max(this.defaultTimeout, 45_000)
  }

  async open(): Promise<{ url: string; title: string; viewport: Viewport }> {
    const executable = resolveBrowserExecutable()
    if (executable.source === 'none') {
      throw new Error(
        '未找到可用的浏览器内核：请安装系统 Edge / Chrome，或把设置里的「浏览器目录」指向已下载的 Chromium。'
      )
    }
    if (executable.isFallback) {
      this.status('warn', `未使用自带 Chromium，已回退${executable.label}（功能等价）`)
    } else {
      browserLog.info('浏览器内核', { source: executable.source, path: executable.resolvedPath })
    }

    // 启动前后各做一次子孙进程快照：差集就是这次浏览器启动出来的进程
    const pidBaseline = new Set(await listDescendants(process.pid))
    this.browser = await chromium.launch({
      headless: this.options.headless,
      executablePath: executable.executablePath,
      args: ['--disable-background-timer-throttling', '--disable-renderer-backgrounding']
    })
    this.ownedProcessIds = await claimNewPids(pidBaseline)
    // Chromium 的 GPU / 渲染进程是稍后才 fork 的，补一次延迟认领
    this.absorbTimer = setTimeout(() => {
      this.absorbTimer = null
      void this.absorbLatePids(pidBaseline)
    }, PID_ABSORB_DELAY_MS)

    const storage = this.loadStorage()
    if (this.options.loginMode === 'authed') {
      if (storage.encrypted && !storage.state) {
        this.status('warn', '登录态快照无法解密，本次以未登录打开，请重新登录')
      } else if (storage.state) {
        this.status('info', '已注入登录态快照')
      } else {
        this.status('info', '尚无登录态快照，首次登录后会自动保存')
      }
    }

    this.context = await this.browser.newContext({
      viewport: this.viewport,
      // 按显示端 DPR 渲染：这是清晰度的第一道关口，后面的截流只是把它搬过来
      deviceScaleFactor: this.scaleFactor,
      userAgent: this.options.userAgent ?? undefined,
      storageState: this.options.loginMode === 'authed' ? storage.state : undefined
    })

    await this.context.addInitScript({ content: PICKER_INIT_SCRIPT })
    /**
     * 必须用 exposeBinding 而不是 exposeFunction：绑定回调的第一个参数是 source，
     * 里面带着**触发调用的 frame**。拾取脚本会注入到每个 frame，靠它才能区分
     * 「拾取发生在主文档还是某个 iframe 里」—— 这正是自动回填 frameSelector 的前提。
     */
    await this.context.exposeBinding('__flowpilotPick', (source, payload: PickedElementInfo) => {
      void this.handlePicked(payload, source.frame)
    })

    this.page = await this.context.newPage()
    this.page.setDefaultTimeout(this.defaultTimeout)

    this.page.on('framenavigated', (frame) => {
      /**
       * 拾取开关必须跨 frame 生效：脚本注入到所有 frame，但 `page.evaluate` 只作用于主文档。
       * 子 frame 导航后会拿到一份「未开启拾取」的新脚本，这里补一次开关同步，
       * 否则 iframe 内的点击既不会被拦截、也不会产出 picked 事件。
       */
      if (this.picking) void this.applyPickingToFrame(frame, true)
      if (frame !== this.page?.mainFrame()) return
      void this.page
        ?.title()
        .then((title) => this.emitNavigation(frame.url(), title))
        .catch(() => this.emitNavigation(frame.url(), ''))
    })

    this.page.on('close', () => this.markClosed('页面已关闭'))
    this.page.on('crash', () => this.markClosed('页面崩溃'))

    await this.page.goto(this.options.url || 'about:blank', {
      waitUntil: 'domcontentloaded',
      timeout: this.navigationTimeout
    })

    await this.startScreencast()
    if (this.picking) await this.setPicking(true)

    const title = await this.page.title().catch(() => '')
    this.emit({
      sessionId: this.sessionId,
      type: 'ready',
      url: this.page.url(),
      title,
      viewport: this.viewport
    })
    return { url: this.page.url(), title, viewport: this.viewport }
  }

  private async startScreencast(): Promise<void> {
    if (!this.context || !this.page) return
    if (this.cdp) {
      await this.cdp.send('Page.stopScreencast').catch(() => undefined)
    } else {
      this.cdp = await this.context.newCDPSession(this.page)
      this.cdp.on('Page.screencastFrame', (frame) => this.onFrame(frame))
    }

    this.cdp.send('Page.startScreencast', {
      format: 'jpeg',
      quality: SCREENCAST_QUALITY,
      // max* 的单位是设备像素，必须乘 DPR；否则 150% 缩放的屏幕只有 1/1.5 的像素密度
      maxWidth: Math.min(
        SCREENCAST_MAX_WIDTH,
        Math.max(320, Math.round(this.viewport.width * this.scaleFactor))
      ),
      maxHeight: Math.min(
        SCREENCAST_MAX_HEIGHT,
        Math.max(240, Math.round(this.viewport.height * this.scaleFactor))
      ),
      everyNthFrame: 1
    }).catch((error) => browserLog.warn('启动截图流失败', error))
  }

  private onFrame(frame: {
    data: string
    sessionId: number
    metadata: { deviceWidth: number; deviceHeight: number }
  }): void {
    const cdp = this.cdp
    if (!cdp || this.closed) return

    // 必须回执，否则 CDP 不再推送后续帧
    void cdp.send('Page.screencastFrameAck', { sessionId: frame.sessionId }).catch(() => undefined)

    const now = Date.now()
    if (this.frameInFlight || now - this.lastFrameAt < MIN_FRAME_INTERVAL_MS) return
    this.frameInFlight = true
    this.lastFrameAt = now

    /**
     * 尺寸一律换算回 CSS 像素再上报。
     * 渲染层用它算缩放比（截图 → 舞台），坐标却来自页面的 CSS 坐标；
     * 这里若上报设备像素，DPR > 1 时动作条、拾取高亮会整体偏移。
     */
    const width = Math.round(
      (frame.metadata?.deviceWidth ?? this.viewport.width * this.scaleFactor) / this.scaleFactor
    )
    const height = Math.round(
      (frame.metadata?.deviceHeight ?? this.viewport.height * this.scaleFactor) / this.scaleFactor
    )
    this.emit({
      sessionId: this.sessionId,
      type: 'frame',
      dataUrl: `data:image/jpeg;base64,${frame.data}`,
      width,
      height,
      ts: now
    })
    this.frameInFlight = false
  }

  private async handlePicked(info: PickedElementInfo, frame?: Frame): Promise<void> {
    if (!this.page) return
    this.lastPicked = info
    try {
      /**
       * 选择器回测必须发生在元素真正所在的 frame 里：
       * 在 `page` 上跑 `locator.count()` 时，iframe 内的选择器恒为 0，
       * 所有候选都会被判成「不唯一」而降权，推荐结果直接失去意义。
       */
      const target = frame ?? this.page.mainFrame()
      const framePath = await this.framePathOf(target)
      if (target !== this.page.mainFrame() && !framePath.length) {
        // 解析不出 iframe 归属时宁可不出结果：把 frame 内部的局部选择器写进节点，
        // 只会在运行时变成「元素找不到」，而且很难看出根因
        this.status('warn', '该元素位于 iframe 内，但未能解析出 iframe 选择器，请在节点里手动填写「所在 iframe」')
        return
      }
      const generated = await generateSelectors(target, info)
      /**
       * iframe 内元素的 getBoundingClientRect 是相对**该 frame 的视口**的，
       * 直接拿去定位浮出动作条会飘到页面左上区域。逐层加上每层 iframe 在父文档中的位置，
       * 换算成主文档坐标（跨域 iframe 也能拿到，因为走的是协议层句柄）。
       */
      const offset = framePath.length ? await this.frameOffsetOf(target) : { x: 0, y: 0 }
      this.emit({
        sessionId: this.sessionId,
        type: 'picked',
        element: {
          sessionId: this.sessionId,
          tag: info.tag,
          id: info.id,
          classes: info.classes,
          text: info.text,
          attributes: info.attributes,
          boundingBox: {
            x: info.boundingBox.x + offset.x,
            y: info.boundingBox.y + offset.y,
            width: info.boundingBox.width,
            height: info.boundingBox.height
          },
          domPath: info.segments.map((s) => s.tag).join(' > '),
          // 结构快照只抓主文档：iframe 内的 treePath 与它对不上，留着会把结构图定位到错节点
          treePath: framePath.length ? '' : (info.treePath ?? ''),
          candidates: generated.candidates,
          recommended: generated.recommended,
          confidence: generated.confidence,
          framePath
        }
      })
    } catch (error) {
      browserLog.warn('选择器生成失败', error)
      this.status('error', error instanceof Error ? error.message : String(error))
    }
  }

  /**
   * 收集「从主文档到该 frame」的 iframe 选择器链（最外层在前）。
   *
   * 任何一层解析失败都返回空数组：宁可不回填，也不能给出指错 frame 的半截链 ——
   * 那会让节点在错误的文档里查找元素，排查成本远高于手填一次。
   */
  private async framePathOf(frame: Frame): Promise<string[]> {
    const main = this.page?.mainFrame()
    if (!main || frame === main) return []
    const reversed: string[] = []
    let current: Frame | null = frame
    while (current && current !== main) {
      const selector = await this.frameSelectorOf(current)
      if (!selector) return []
      reversed.push(selector)
      current = current.parentFrame()
    }
    return reversed.reverse()
  }

  /**
   * 逐层累加 iframe 在父文档中的位置，把 frame 内坐标换算成主文档坐标。
   * 用于浮出动作条定位：否则 iframe 内拾取的元素会让动作条出现在错误位置。
   */
  private async frameOffsetOf(frame: Frame): Promise<{ x: number; y: number }> {
    const main = this.page?.mainFrame()
    if (!main || frame === main) return { x: 0, y: 0 }
    const handle = await frame.frameElement().catch(() => null)
    if (!handle) return { x: 0, y: 0 }
    try {
      /**
       * Playwright 的 boundingBox 已经是「相对主 frame 视口」的坐标，
       * 嵌套 iframe 也不需要逐层累加 —— 累加反而会把偏移放大一倍。
       */
      const box = await handle.boundingBox().catch(() => null)
      return box ? { x: box.x, y: box.y } : { x: 0, y: 0 }
    } finally {
      await handle.dispose().catch(() => undefined)
    }
  }

  /**
   * 取「父文档中指向该 iframe 元素」的选择器。
   *
   * 用 Playwright 的 `frameElement()` 拿元素句柄，再在父 frame 里生成选择器：
   * 跨域 iframe 里读不到 `window.frameElement`，但协议层返回的句柄不受同源限制。
   */
  private async frameSelectorOf(frame: Frame): Promise<string> {
    const handle = await frame.frameElement().catch(() => null)
    if (!handle) return ''
    try {
      /**
       * 在父文档执行：优先稳定 id / name，其次退化成 nth-of-type 路径。
       * 函数会被序列化到页面上下文，因此不能引用外部变量（forcePath 通过参数传入）。
       */
      const buildSelector = (el: unknown, forcePath: boolean): string => {
        type ElementLike = {
          id: string
          tagName: string
          nodeType: number
          getAttribute(name: string): string | null
          previousElementSibling: ElementLike | null
          parentElement: ElementLike | null
        }
        const escape = (value: string): string => {
          const css = (globalThis as unknown as { CSS?: { escape?: (input: string) => string } }).CSS
          if (css && typeof css.escape === 'function') return css.escape(value)
          return value.replace(/([^\w-])/g, '\\$1')
        }
        const start = el as ElementLike
        if (!forcePath && start.id && start.id.length <= 80) return `#${escape(start.id)}`
        if (!forcePath) {
          const name = start.getAttribute('name')
          if (name) return `iframe[name="${name.replace(/"/g, '\\"')}"]`
        }
        const parts: string[] = []
        let current: ElementLike | null = start
        while (current && current.nodeType === 1 && parts.length < 8) {
          if (!forcePath && current !== start && current.id) {
            parts.unshift(`#${escape(current.id)}`)
            break
          }
          let index = 1
          let sibling = current.previousElementSibling
          while (sibling) {
            if (sibling.tagName === current.tagName) index += 1
            sibling = sibling.previousElementSibling
          }
          parts.unshift(`${current.tagName.toLowerCase()}:nth-of-type(${index})`)
          current = current.parentElement
        }
        return parts.join(' > ')
      }

      const parent = frame.parentFrame()
      const preferred = await handle.evaluate(buildSelector, false).catch(() => '')
      if (!preferred) return ''
      if (!parent) return preferred
      // id / name 也可能不唯一：回测一次，不唯一就退化成完整 nth-of-type 路径
      const count = await parent.locator(preferred).count().catch(() => 0)
      if (count === 1) return preferred
      const fallback = await handle.evaluate(buildSelector, true).catch(() => '')
      return fallback || preferred
    } finally {
      await handle.dispose().catch(() => undefined)
    }
  }

  async setPicking(enabled: boolean): Promise<void> {
    this.picking = enabled
    /**
     * 逐个 frame 推送开关：iframe 里的元素也要能拾取。
     * `page.evaluate` 只作用于主文档，只调它会让 iframe 内的点击直接穿透到站点。
     */
    const frames = this.page?.frames() ?? []
    await Promise.all(frames.map((frame) => this.applyPickingToFrame(frame, enabled)))
    this.emit({ sessionId: this.sessionId, type: 'picking', enabled })
  }

  /** 把拾取开关推给单个 frame；脚本尚未注入（about:blank 等）时静默跳过 */
  private async applyPickingToFrame(frame: Frame, enabled: boolean): Promise<void> {
    // 回调在浏览器上下文执行：主进程类型环境没有 DOM，且回调不能闭包外部变量，
    // 因此这里用 globalThis 显式断言出所需的最小能力。
    await frame
      .evaluate((value) => {
        const api = globalThis as unknown as { __flowpilotSetPicking?: (v: boolean) => void }
        api.__flowpilotSetPicking?.(value)
      }, enabled)
      .catch(() => undefined)
  }

  async highlight(
    selector: string | null,
    mode: 'hover' | 'pick' = 'hover',
    scroll = false
  ): Promise<void> {
    if (!this.page) return
    if (mode === 'pick' && selector) {
      // 拾取模式下用真实「点击前」的悬停高亮，避免 DOM highlight 与拾取高亮互相覆盖
      await this.setPicking(true)
      return
    }
    await this.page
      .evaluate((value) => {
        const api = globalThis as unknown as {
          __flowpilotSetHighlight?: (v: string | null, scroll?: boolean) => void
        }
        api.__flowpilotSetHighlight?.(value.selector, value.scroll)
      }, { selector, scroll })
      .catch(() => undefined)
  }

  /**
   * 渲染层点击浏览器画面后调用：只取该点元素的结构定位键，
   * 不生成选择器（不写节点配置），服务于「点击页面 → 定位结构图节点」。
   */
  async elementAt(x: number, y: number): Promise<DomElementInfo | null> {
    if (!this.page) throw new Error('浏览器会话未就绪')
    const info = await this.page
      .evaluate((point) => {
        const api = globalThis as unknown as {
          __flowpilotElementAt?: (x: number, y: number) => unknown
        }
        return api.__flowpilotElementAt?.(point.x, point.y) ?? null
      }, { x, y })
      .catch(() => null)
    if (!info) return null
    const described = info as PickedElementInfo
    return {
      tag: described.tag,
      id: described.id,
      classes: described.classes,
      text: described.text,
      treePath: described.treePath ?? '',
      boundingBox: described.boundingBox
    }
  }

  async navigate(url: string): Promise<{ url: string; title: string }> {
    if (!this.page) throw new Error('浏览器会话未就绪')
    await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: this.navigationTimeout })
    const title = await this.page.title().catch(() => '')
    return { url: this.page.url(), title }
  }

  async goBack(): Promise<{ url: string; title: string }> {
    if (!this.page) throw new Error('浏览器会话未就绪')
    await this.page
      .goBack({ waitUntil: 'domcontentloaded', timeout: this.defaultTimeout })
      .catch(() => null)
    const title = await this.page.title().catch(() => '')
    return { url: this.page.url(), title }
  }

  async reload(): Promise<{ url: string; title: string }> {
    if (!this.page) throw new Error('浏览器会话未就绪')
    await this.page.reload({ waitUntil: 'domcontentloaded', timeout: this.defaultTimeout })
    const title = await this.page.title().catch(() => '')
    return { url: this.page.url(), title }
  }

  async setViewport(viewport: Viewport): Promise<Viewport> {
    this.viewport = viewport
    if (!this.page) return viewport
    await this.page.setViewportSize(viewport)
    await this.startScreencast()
    return viewport
  }

  async htmlTree(maxBytes = HTML_MAX_BYTES): Promise<{ html: string; truncated: boolean }> {
    if (!this.page) throw new Error('浏览器会话未就绪')
    // 用 page.content() 而不是 evaluate：无需在页面里访问 DOM，也避免再声明一套 DOM 类型
    const html = await this.page.content()
    if (html.length > maxBytes) {
      return { html: html.slice(0, maxBytes), truncated: true }
    }
    return { html, truncated: false }
  }

  /**
   * 由渲染层的 HTML 结构树发起：给定 CSS 选择器，回传元素信息 + 选择器候选。
   * 同样在浏览器上下文里手工描述元素，理由与 setPicking 一致。
   */
  async selectorFor(selector: string): Promise<ReturnType<typeof generateSelectors>> {
    if (!this.page) throw new Error('浏览器会话未就绪')
    const page = this.page

    const info = await page
      .evaluate((value) => {
        interface El {
          tagName: string
          id: string
          classList: ArrayLike<string>
          attributes: ArrayLike<{ name: string; value: string }>
          textContent: string | null
          getBoundingClientRect(): { x: number; y: number; width: number; height: number }
          previousElementSibling: El | null
          parentElement: El | null
        }
        const doc = globalThis as unknown as {
          document: { querySelector(sel: string): El | null }
        }
        const el = doc.document.querySelector(value)
        if (!el) return null

        const rect = el.getBoundingClientRect()
        const attrs: Record<string, string> = {}
        const attributeList = Array.from(el.attributes)
        for (const attr of attributeList) {
          if (attr.name === 'style') continue
          attrs[attr.name] = attr.value
        }

        const segments: Array<{ tag: string; id: string | null; classes: string[]; nth: number }> = []
        let current: El | null = el
        while (current && segments.length < 12) {
          let nth = 1
          let sibling: El | null = current
          while (sibling.previousElementSibling) {
            sibling = sibling.previousElementSibling
            if (current && sibling.tagName === current.tagName) nth++
          }
          segments.unshift({
            tag: current.tagName.toLowerCase(),
            id: current.id || null,
            classes: Array.from(current.classList).slice(0, 3),
            nth
          })
          if (current.id) break
          current = current.parentElement
        }

        return {
          tag: el.tagName.toLowerCase(),
          id: el.id || null,
          classes: Array.from(el.classList),
          text: (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 160),
          attributes: attrs,
          boundingBox: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
          segments
        } as PickedElementInfo
      }, selector)
      .catch(() => null)

    if (!info) throw new Error(`未找到匹配元素：${selector}`)
    return generateSelectors(page, info)
  }

  async inputMouse(payload: BrowserInputMouse): Promise<void> {
    if (!this.page) return
    const { action, x, y } = payload
    try {
      switch (action) {
        case 'move':
          await this.page.mouse.move(x, y)
          break
        case 'down':
          await this.page.mouse.down({
            button: payload.button ?? 'left',
            clickCount: payload.clickCount ?? 1
          })
          break
        case 'up':
          await this.page.mouse.up({
            button: payload.button ?? 'left',
            clickCount: payload.clickCount ?? 1
          })
          break
        case 'wheel':
          await this.page.mouse.wheel(payload.deltaX ?? 0, payload.deltaY ?? 0)
          break
      }
    } catch (error) {
      // 鼠标事件在页面跳转瞬间失败是正常现象，只记 debug
      browserLog.debug('鼠标事件转发失败', error)
    }
  }

  async inputKeyboard(payload: BrowserInputKeyboard): Promise<void> {
    if (!this.page) return
    try {
      if (payload.kind === 'text') await this.page.keyboard.insertText(payload.value)
      else await this.page.keyboard.press(payload.value)
    } catch (error) {
      browserLog.debug('键盘事件转发失败', error)
    }
  }

  private emitNavigation(url: string, title: string): void {
    if (this.closed) return
    this.emit({ sessionId: this.sessionId, type: 'navigated', url, title })
  }

  private status(level: 'info' | 'warn' | 'error', message: string): void {
    this.emit({ sessionId: this.sessionId, type: 'status', level, message })
  }

  /**
   * 会话被动结束（页面被关闭 / 渲染进程崩溃）。
   *
   * 这里必须**主动回收浏览器**并通知会话池摘除：崩溃的页面不会自己释放 Chromium 进程，
   * 若只在池里留一个 closed 标记，后续 acquirePage 会复用死页面，
   * 而占用的进程认领（claimedPids）也永远不会释放 —— 资源统计随即开始串味。
   */
  private markClosed(reason: string): void {
    if (this.closed) return
    this.closed = true
    this.emit({ sessionId: this.sessionId, type: 'closed', reason })
    void this.dispose()
    this.onClosed?.()
  }

  /** 关闭前保存登录态快照（authed 模式） */
  async close(): Promise<void> {
    if (!this.closed) {
      try {
        if (this.options.loginMode === 'authed' && this.context) {
          const state = await this.context.storageState()
          const cookies = state.cookies?.length ?? 0
          /**
           * 空状态不落盘：`{ cookies: [], origins: [] }` 这种文件存在但没有任何登录信息，
           * 「登录状态检测」若按文件存在判定，就会把全新会话误报成「已登录」
           *（表现正是「清空登录态后依然检测到已登录」）。
           */
          if (hasUsableStorageState(state)) {
            saveStorageState(this.options.workspaceDir, this.storageStateKey, state)
            browserLog.info('登录态快照已保存', {
              workflow: this.options.workflowId,
              credential: this.options.credentialId ?? null,
              cookies
            })
          } else {
            browserLog.info('会话未持有任何登录信息，跳过登录态保存')
          }
        }
      } catch (error) {
        browserLog.warn('保存登录态快照失败', error)
      }
      this.markClosed('会话已关闭')
    }
    await this.dispose()
  }

  /** 延迟补认领 Chromium 后续 fork 出来的进程 */
  private async absorbLatePids(baseline: Set<number>): Promise<void> {
    if (this.closed) return
    try {
      const late = await claimNewPids(baseline)
      if (late.length) this.ownedProcessIds = [...this.ownedProcessIds, ...late]
    } catch {
      // 认领失败只影响资源统计精度，不影响会话本身
    }
  }

  /** 释放进程认领：会话关闭后 pid 可能被系统复用给别的进程 */
  private releaseOwnedPids(): void {
    for (const pid of this.ownedProcessIds) claimedPids.delete(pid)
    this.ownedProcessIds = []
  }

  /** 回收顺序：停止投屏 → 关页面 → 关上下文 → 关浏览器 → 释放进程认领 */
  private dispose(): Promise<void> {
    if (!this.disposePromise) this.disposePromise = this.doDispose()
    return this.disposePromise
  }

  private async doDispose(): Promise<void> {
    if (this.absorbTimer) {
      clearTimeout(this.absorbTimer)
      this.absorbTimer = null
    }
    try {
      await this.cdp?.send('Page.stopScreencast')
    } catch {
      /* noop */
    }
    this.cdp = null
    await this.page?.close().catch(() => undefined)
    await this.context?.close().catch(() => undefined)
    await this.browser?.close().catch(() => undefined)
    this.page = null
    this.context = null
    this.browser = null
    this.releaseOwnedPids()
  }
}
