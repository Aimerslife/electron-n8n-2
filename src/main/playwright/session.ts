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
  type Locator,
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
import { POPUP_GUARD_SCRIPT, drainPopupLog } from './popup-guard'
import { frameAtPath, frameChainOf, frameSelectorOf } from './frame-chain'
import { resolveBrowserExecutable } from './resolve'
import { listDescendants } from '../utils/proc'
import { generateSelectors, selectorVariants, type PickedElementInfo } from './selector-gen'
import {
  hasUsableStorageState,
  isStorageStateCleared,
  loadStorageState,
  saveStorageState,
  storageStateInfo
} from './storage-state'
import { createHash } from 'node:crypto'
import { readLoginConfig } from '../services/credential-secrets'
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

/** 登录态自动落盘：导航后去抖，避免一次跳转链写十几次盘 */
const AUTO_SAVE_DEBOUNCE_MS = 1500
/** SPA 登录没有导航事件（只有 XHR + 局部渲染），低频轮询补漏；一次 storageState 开销可忽略 */
const AUTO_SAVE_POLL_MS = 20_000
/** 登录页上等密码框渲染的上限：SPA 首屏常常 2~4s 才画出表单 */
const LOGIN_FORM_WAIT_MS = 8_000
/** 无登录态时业务页跳登录页通常很快，但也要给前端一个渲染窗口；有登录态的会话不付这个成本 */
const LOGIN_REDIRECT_PROBE_MS = 2_500

/** AI 快照的 HTML 预算：模型上下文内保留结构语义即可（P2） */
const AI_HTML_BUDGET = 48_000

/**
 * 给 LLM 看的 HTML 精简：剥脚本/样式/图形/头部、长 data 属性与注释、压掉空白。
 * 正则级处理即可——快照只用于语义理解，不参与任何 DOM 解析。
 */
function compactHtmlForAi(raw: string): string {
  const html = raw
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|svg|head)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/\s(?:data-[a-z-]+|aria-[a-z-]+)="[^"]{80,}"/gi, '')
    .replace(/\s(?:style|srcset)="[^"]*"/gi, '')
    .replace(/\s{2,}/g, ' ')
  return html.length > AI_HTML_BUDGET ? html.slice(0, AI_HTML_BUDGET) : html
}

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
  /**
   * 是否自动清扫「升级通知 / 系统错误提示 / Cookie 横幅」这类浮层。
   *
   * 运行期与编辑器预览都按工作流自己的配置传：用户配好之后手动打开预览就是要看效果，
   * 只在运行期生效会让人以为配置没起作用。编辑器里正在「拾取元素」时由
   * __flowpilotPopupPause 让路，不会把他想点的元素点掉。
   */
  autoDismissPopups?: boolean
  /**
   * 项目级自定义关闭选择器：脚本每轮先尝试这些（按顺序，命中即点），
   * 之后才走启发式。用于「关闭按钮 class 是随机 hash、也没有 aria-label」的站点。
   */
  popupCloseSelectors?: string[]
  /**
   * 是否把关闭记录推给渲染层（编辑器的浮层监测面板）。
   *
   * 运行期不能开：那些记录要留给节点日志（sweepPopups 消费），
   * 被 1.5s 节拍提前取走，运行日志里就看不到「到底关了什么」了。
   */
  reportPopupLog?: boolean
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



/**
 * 在浏览器上下文里把 selector 命中的首个元素描述成 PickedElementInfo。
 * selectorFor（结构树反查）与 suggestFix（修复建议）共用；
 * 不在 Node 侧解析 HTML——page.evaluate 拿到的是活 DOM，理由与 setPicking 一致。
 */
async function describeElementByCss(page: Page, selector: string): Promise<PickedElementInfo | null> {
  return page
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
  /**
   * 登录态自动落盘。
   *
   * 以前只有「关会话」或「点保存登录态」才写盘：用户在内嵌浏览器里登录完，
   * 直接去跑工作流，运行会话从磁盘读到的是上一次的旧快照 —— 表现就是
   * 「明明登录了，一运行还是未登录」。导航去抖 + Cookie 指纹去重后自动写一次，
   * 登录动作本身就把凭证存下来了。
   */
  private autoSaveTimer: NodeJS.Timeout | null = null
  /** SPA 登录不触发导航（只有 XHR + 局部渲染），靠低频轮询补漏 */
  private autoSaveTicker: NodeJS.Timeout | null = null
  /** 上一次落盘的 Cookie 指纹：内容没变就别重复写盘 */
  private lastSavedSignature = ''
  /**
   * 既有快照读不出来（钥匙串密钥变了 / 换了启动方式导致 userData 不同）。
   *
   * 这种会话必须启动为「未登录」，但绝不能把关闭时的匿名 Cookie 写回那份文件：
   * 它只是读不出来，内容可能仍然是有效的登录态。等用户真的登录成功
   * （自动登录或手动登录后点保存）再解除这层保护。
   */
  private storageBroken = false
  /**
   * 本次会话里出现过可见的密码框 = 走过登录表单。
   *
   * 快照读不出来（broken）时会禁止自动落盘，但用户手动登录完成后必须解除这层保护，
   * 否则「读不出来」会变成永久的只读状态 —— 表现就是「明明重新登录了，还是存不住」。
   * 判定依据只能是「密码框出现过、且现在没了」。
   */
  private loginFormSeen = false
  /** 手动清除提示只发一次，避免每个 goto 都刷一条 */
  private clearedLoginNoticeShown = false
  /** 开局没有可用登录态：登录页可能由前端跳转后才出现，探测要给一点等待窗口 */
  private loginLikelyMissing = false
  /** 并发 dispose 合并：页面崩溃与用户关闭可能同时触发 */
  private disposePromise: Promise<void> | null = null
  /**
   * 浮层守护的运行态。
   *
   * 「自动关闭浮层」在编辑器里是可以随时拨的开关：值必须存成字段，
   * 才能在不重开浏览器的情况下推给已经加载完的页面
   * （addInitScript 只对之后的加载生效，改不了当前文档）。
   */
  private popupAutoDismiss = false
  private popupCloseSelectors: string[] = []
  /** 浮层记录的推送节拍：编辑器靠它实时看到「到底关了什么」 */
  private popupDrainTimer: NodeJS.Timeout | null = null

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
    this.popupAutoDismiss = options.autoDismissPopups ?? false
    this.popupCloseSelectors = [...(options.popupCloseSelectors ?? [])]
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
    /**
     * 凭证快照在、但解不开（broken）时必须原样返回，不能再回退到工作流旧快照：
     * 回退结果里没有 broken 标记，会话会以为「本来就没有登录态」，
     * 关闭时于是拿几个匿名 Cookie 把那份读不出来的快照覆盖掉（实测踩过）。
     */
    if (primary.state || primary.broken || !this.options.credentialId) return primary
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
    key: string
  }> {
    const key = this.storageStateKey
    if (this.options.loginMode !== 'authed' || !this.context) {
      return { saved: false, cookies: 0, updatedAt: null, key }
    }
    try {
      const state = await this.context.storageState()
      const cookies = state.cookies?.length ?? 0
      if (!hasUsableStorageState(state)) {
        return { saved: false, cookies: 0, updatedAt: null, key }
      }
      // 显式刷新：解除「手动清除」标记，登录态从这里重新生效
      saveStorageState(this.options.workspaceDir, key, state, { explicit: true })
      // 用户/自动登录已经把新凭据写进去了，之前那份读不出来的快照不再是障碍
      this.storageBroken = false
      browserLog.info('登录态快照已刷新', {
        workflow: this.options.workflowId,
        credential: this.options.credentialId ?? null,
        cookies
      })
      return { saved: true, cookies, updatedAt: new Date().toISOString(), key }
    } catch (error) {
      browserLog.warn('刷新登录态快照失败', error)
      return { saved: false, cookies: 0, updatedAt: null, key }
    }
  }

  /**
   * Cookie / localStorage 指纹。
   *
   * 只用于「内容变没变」判断：顺序无关（按 key 排序），值参与哈希。
   * 有了它，每次导航都调 storageState 也不会反复写盘。
   */
  private storageSignature(state: unknown): string {
    const source = (state ?? {}) as {
      cookies?: Array<Record<string, unknown>>
      origins?: Array<Record<string, unknown>>
    }
    const cookies = (Array.isArray(source.cookies) ? source.cookies : [])
      .map((c) => `${String(c.name)}\u0000${String(c.domain)}\u0000${String(c.path ?? '/')}\u0000${String(c.value)}`)
      .sort()
    const origins = (Array.isArray(source.origins) ? source.origins : [])
      .map((o) => {
        const items = Array.isArray(o.localStorage) ? (o.localStorage as Array<Record<string, unknown>>) : []
        const pairs = items.map((p) => `${String(p.name)}=${String(p.value)}`).sort()
        return `${String(o.origin)}|${pairs.join('\u0001')}`
      })
      .sort()
    return createHash('sha1').update(`${cookies.join('\n')}\u0002${origins.join('\n')}`).digest('hex')
  }

  /** 排一次自动落盘（去抖）：导航链上只留最后一次 */
  private scheduleAutoSave(delay = AUTO_SAVE_DEBOUNCE_MS): void {
    if (this.options.loginMode !== 'authed' || this.closed) return
    if (this.autoSaveTimer) clearTimeout(this.autoSaveTimer)
    this.autoSaveTimer = setTimeout(() => {
      this.autoSaveTimer = null
      void this.tickAutoSave()
    }, delay)
  }

  /**
   * 找可见的密码框（主文档 + 所有子 frame），可等一小段时间。
   *
   * 必须扫 frame：不少后台把登录页塞进 iframe（业务页在 `iframe#app` 里时尤其常见），
   * 只查主文档会得出「没有登录表单」的结论，自动登录和登录页识别全失效。
   * 也需要等：SPA 登录页的输入框在 `domcontentloaded` 之后才渲染出来，
   * 立刻查必然「看不见密码框」，自动登录因此一次都不会触发。
   */
  private async findPasswordField(timeoutMs = 0): Promise<{ box: Locator; frame: Frame } | null> {
    const page = this.page
    if (!page) return null
    const deadline = Date.now() + timeoutMs
    for (;;) {
      for (const frame of page.frames()) {
        const box = frame.locator('input[type="password"]:visible').first()
        if (await box.isVisible().catch(() => false)) return { box, frame }
      }
      if (Date.now() >= deadline) return null
      await new Promise((resolve) => setTimeout(resolve, 300))
    }
  }

  /** 当前页面是否还停在登录表单上（SPA 登录页不看 URL，只认密码框） */
  private async passwordFieldVisible(): Promise<boolean> {
    return (await this.findPasswordField()) !== null
  }

  /** 当前页是否就是凭证里配的登录页 */
  private onLoginPage(): boolean {
    const page = this.page
    if (!page) return false
    const config = readLoginConfig(this.options.credentialId)
    if (!config) return false
    return BrowserSession.samePath(page.url(), config.loginUrl)
  }

  /** 只比路径：登录页常带 `?redirect=` / `#/login`，带查询串会永远匹配不上 */
  private static samePath(left: string, right: string): boolean {
    const pathOf = (raw: string): string | null => {
      try {
        return new URL(raw).pathname.replace(/\/+$/, '') || '/'
      } catch {
        return null
      }
    }
    const a = pathOf(left)
    return Boolean(a) && a === pathOf(right)
  }

  /**
   * 自动落盘前的闸门。
   *
   * 停在登录表单上时不能落盘：那时浏览器里只有匿名 Cookie，写进去等于给凭证
   * 盖一个「未登录」的章，下一轮检测会照着这个结论走。只记下「登录表出现过」，
   * 等它消失（登录完成）再写。
   */
  private async tickAutoSave(): Promise<void> {
    if (this.closed || this.options.loginMode !== 'authed') return
    if (await this.passwordFieldVisible()) {
      this.loginFormSeen = true
      return
    }
    await this.autoSaveLoginState()
  }

  /**
   * 自动落盘登录态。
   *
   * 触发时机是「页面动了」而不是「用户点了保存」：人工登录一次、或站点自己续了
   * 有效期，都当场写进凭证，下次运行（含无头运行）直接复用。
   * 走 merge 模式 —— 掉登录时拿到的匿名 Cookie 只能补空缺，洗不掉真正的登录 Cookie。
   */
  private async autoSaveLoginState(): Promise<void> {
    if (this.closed || !this.context || this.options.loginMode !== 'authed') return
    /**
     * 停在登录页时绝不落盘：那时的 Cookie 全是匿名的，写进去等于给凭证盖一个
     * 「未登录」的章 —— 后续会话照着这份快照启动，永远等不到登录态。
     * 登录完成会跳走，届时照常保存。
     */
    if (this.onLoginPage()) {
      this.loginFormSeen = true
      return
    }
    /**
     * 旧快照读不出来时不自动写盘：这份匿名 Cookie 会把它彻底冲掉。
     * 但用户手动登录过（密码框出现过、现在消失）就是新登录态，此时解除保护，
     * 否则「读不出来」会变成永久的只读状态。
     */
    if (this.storageBroken) {
      if (!this.loginFormSeen || (await this.passwordFieldVisible())) return
      this.storageBroken = false
      this.lastSavedSignature = ''
      browserLog.info('检测到手动登录完成，解除登录态快照保护', {
        workflow: this.options.workflowId,
        credential: this.options.credentialId ?? null
      })
    }
    try {
      const state = await this.context.storageState()
      if (!hasUsableStorageState(state)) return
      const signature = this.storageSignature(state)
      if (signature === this.lastSavedSignature) return
      const firstTime = !this.lastSavedSignature
      const saved = saveStorageState(this.options.workspaceDir, this.storageStateKey, state)
      if (saved.skipped) return
      this.lastSavedSignature = signature
      const cookies = state.cookies?.length ?? 0
      browserLog.info('登录态快照已自动保存', {
        workflow: this.options.workflowId,
        credential: this.options.credentialId ?? null,
        cookies,
        merged: saved.merged
      })
      // 只在「第一次真正拿到登录态」时提示，后续续期不打扰
      if (firstTime) this.status('info', `已自动保存登录态（${cookies} 个 Cookie）`)
    } catch (error) {
      browserLog.warn('自动保存登录态失败', error)
    }
  }

  /**
   * 掉登录后自动重新登录。
   *
   * 快照里的 Cookie 会过期、也会被服务端踢下线，这时工作流第一步 goto 会落到登录页。
   * 有账号密码 + 登录页地址的凭证可以自己把这条路走回来：填表 → 提交 → 等离开登录页
   * → 立刻刷新快照 → 把目标页重新打开一次，后续节点就无感了。
   *
   * 只在「真的看得见密码框」时才动手：很多站点会把登录页做成 SPA 路由，
   * 光看 URL 会误判，填错一次可能触发风控。
   */
  async recoverLoginIfNeeded(targetUrl?: string): Promise<boolean> {
    if (this.options.loginMode !== 'authed' || this.closed || !this.page) return false
    const config = readLoginConfig(this.options.credentialId)
    if (!config) return false

    /**
     * 「手动清除登录态」必须赢过自动重登，否则两者会打架：
     * 用户刚点完「清除登录态」，下一次 goto 落到登录页就自动填表登回去，
     * 还顺手解除清除标记 —— 「清除」在几秒内就被完全作废（实测日志 11:47:28 清除、
     * 11:47:31 自动登录成功）。标记压住自动落盘的同时也要压住自动登录，
     * 直到用户重新登录并显式「保存登录态」解除标记为止。
     */
    if (isStorageStateCleared(this.options.workspaceDir, this.storageStateKey)) {
      if (!this.clearedLoginNoticeShown) {
        this.clearedLoginNoticeShown = true
        this.status('info', '登录态已被手动清除，跳过自动登录；重新登录后请点「保存登录态」')
        browserLog.info('存在手动清除标记，跳过自动登录', {
          workflow: this.options.workflowId,
          credential: this.options.credentialId ?? null
        })
      }
      return false
    }

    const page = this.page
    /**
     * 只有「当前页就是凭证里配的登录页」时才值得多等几秒：
     * SPA 登录页的输入框晚于 domcontentloaded 渲染，立刻查必然查不到。
     * 其余页面只做一次瞬时检查，避免每次 goto 都被拖着等。
     */
    const waitMs = BrowserSession.samePath(page.url(), config.loginUrl)
      ? LOGIN_FORM_WAIT_MS
      : this.loginLikelyMissing
        ? LOGIN_REDIRECT_PROBE_MS
        : 0
    const found = await this.findPasswordField(waitMs)
    if (!found) return false
    const { box: passwordBox, frame } = found

    this.status('warn', '登录态已失效，正在用凭证账号密码自动登录')
    browserLog.info('检测到登录表单，尝试自动登录', {
      workflow: this.options.workflowId,
      credential: this.options.credentialId ?? null,
      frame: frame === page.mainFrame() ? null : frame.url()
    })

    try {
      // 用户名框：密码框所在表单里第一个可见文本输入框；找不到就只填密码（部分站点会回填账号）
      const form = frame.locator('form:has(input[type="password"])').first()
      const scope = (await form.count()) > 0 ? form : frame
      const userBox = scope
        .locator('input[type="text"]:visible, input[type="email"]:visible, input[type="tel"]:visible, input:not([type]):visible')
        .first()
      if (config.username && (await userBox.isVisible().catch(() => false))) {
        await userBox.fill(config.username, { timeout: 5000 }).catch(() => undefined)
      }
      await passwordBox.fill(config.password, { timeout: 5000 })
      await this.submitLoginForm(passwordBox, frame).catch(() => undefined)

      const left = await this.waitForLoginFormGone()
      if (!left) {
        this.status('warn', '自动登录未完成（可能有验证码），请手动登录后重试')
        browserLog.warn('自动登录失败：登录表单仍在', { workflow: this.options.workflowId })
        return false
      }

      // 这里是「人已经登进来了」，属于显式确认：允许覆盖旧快照（含解除清除标记）
      await this.persistStorageState()
      // 已经有登录态了，后续 goto 不必再为「可能跳登录页」等待
      this.loginLikelyMissing = false
      this.status('info', '自动登录成功，登录态已保存')
      browserLog.info('自动登录成功并已刷新登录态快照', { workflow: this.options.workflowId })

      if (targetUrl) await page.goto(targetUrl, { waitUntil: 'domcontentloaded' }).catch(() => undefined)
      return true
    } catch (error) {
      browserLog.warn('自动登录失败', { workflow: this.options.workflowId, error })
      this.status('warn', '自动登录失败，请手动登录')
      return false
    }
  }

  /** 提交登录表单：优先 submit 按钮，其次「登录」文案，都没有就回车 */
  private async submitLoginForm(passwordBox: Locator, frame: Frame): Promise<void> {
    const candidates = [
      'button[type="submit"]:visible',
      'button:has-text("登录"):visible',
      'button:has-text("登 录"):visible',
      'button:has-text("Login"):visible',
      'button:has-text("Sign in"):visible',
      '[role="button"]:has-text("登录"):visible'
    ]
    for (const selector of candidates) {
      const button = frame.locator(selector).first()
      if (await button.isVisible().catch(() => false)) {
        await button.click({ timeout: 10_000 })
        return
      }
    }
    await passwordBox.press('Enter')
  }

  /** 等登录表单消失（SPA 会把密码框整个卸载），最多 20s */
  private async waitForLoginFormGone(): Promise<boolean> {
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline) {
      if (!(await this.passwordFieldVisible())) return true
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    return false
  }

  /** SPA 登录不产生导航事件，靠低频轮询兜底 */
  private startAutoSaveTicker(): void {
    if (this.options.loginMode !== 'authed' || this.autoSaveTicker) return
    this.autoSaveTicker = setInterval(() => this.scheduleAutoSave(0), AUTO_SAVE_POLL_MS)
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
      args: ['--disable-background-timer-throttling', '--disable-renderer-backgrounding'],
      // Linux：不少发行版默认禁用 unprivileged user namespaces，Chromium 的
      // SUID 沙箱起不来会直接 launch 失败；自动化实例不承载交互浏览的攻击面，
      // 用 playwright 官方参数关掉 Chromium 沙箱换可用性（仅 Linux 生效）。
      ...(process.platform === 'linux' ? { chromiumSandbox: false } : {})
    })
    this.ownedProcessIds = await claimNewPids(pidBaseline)
    // Chromium 的 GPU / 渲染进程是稍后才 fork 的，补一次延迟认领
    this.absorbTimer = setTimeout(() => {
      this.absorbTimer = null
      void this.absorbLatePids(pidBaseline)
    }, PID_ABSORB_DELAY_MS)

    const storage = this.loadStorage()
    // 基线指纹：载入时已有的内容不算「新登录」，避免一启动就无意义地覆盖一遍快照
    this.lastSavedSignature = storage.state ? this.storageSignature(storage.state) : ''
    this.storageBroken = Boolean(storage.broken)
    // 开局就没有可用登录态：首次导航大概率被踢去登录页，值得多等一小会儿看它出现
    this.loginLikelyMissing = !storage.state || this.storageBroken
    if (this.storageBroken) {
      // 读不出来 ≠ 没有：提示用户重新登录，同时保护原文件不被覆盖
      this.status('warn', '既有登录态无法解密（系统钥匙串变更或换了启动环境），本次按未登录启动，请重新登录后保存登录态')
    }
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
     * 浮层守护：与拾取脚本同样注入到每个 frame。
     *
     * 无论开关是否打开都注入 —— 这个开关是编辑器里的实时配置，关掉再打开时
     * 页面早就加载完了，没有第二次 addInitScript 的机会。真正「扫不扫」由
     * __flowpilotPopupPause 控制，applyPopupPolicy 可以随时改它。
     *
     * 选择器必须写进注入内容本身：`addInitScript` 只接受静态脚本，页面加载后
     * 无法再补参数（后续改动走 frame.evaluate）。JSON.stringify 同时负责转义。
     */
    const popupSelectors = JSON.stringify(this.popupCloseSelectors)
    const popupPaused = !this.popupAutoDismiss || this.options.picking
    await this.context.addInitScript({
      content:
        `globalThis.__flowpilotPopupSelectors = ${popupSelectors};\n` +
        `globalThis.__flowpilotPopupPause = ${popupPaused ? 'true' : 'false'};\n` +
        POPUP_GUARD_SCRIPT
    })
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
      /**
       * 新文档要确认守护脚本「真的在跑」：
       *  - addInitScript 在个别 iframe（about:blank + document.write、动态插入的 srcdoc）
       *    可能没有机会执行 —— 缺失时按 frame 补注入一次（脚本自身幂等，不会重复挂载）；
       *  - 装好后把当前的开关/选择器推过去（改过的值不会自己跟到新文档）。
       */
      setTimeout(() => void this.ensurePopupGuard(frame).then(() => this.syncPopupGuard()), 120)
      if (frame !== this.page?.mainFrame()) return
      // 页面动了就排一次登录态快照：登录成功后无需再点「保存登录态」
      this.scheduleAutoSave()
      void this.page
        ?.title()
        .then((title) => this.emitNavigation(frame.url(), title))
        .catch(() => this.emitNavigation(frame.url(), ''))
    })
    this.startAutoSaveTicker()
    // 只有编辑器预览需要实时推送；运行期的记录留给节点日志消费
    if (this.options.reportPopupLog) this.startPopupDrain()

    /**
     * 原生对话框（alert / confirm / prompt / beforeunload）。
     *
     * Playwright 在没人监听时也会自动 dismiss，但它不会留下任何痕迹：
     * 运行日志里看不出「页面弹了个 confirm 被顺手关掉了」，排查时非常误导。
     * 显式注册后至少能在浏览器状态栏看到它弹过什么。
     */
    this.page.on('dialog', (dialog) => {
      const message = dialog.message().replace(/\s+/g, ' ').slice(0, 80)
      this.status('info', `已自动关闭浏览器对话框（${dialog.type()}）：${message || '无文案'}`)
      void dialog.dismiss().catch(() => undefined)
    })

    this.page.on('close', () => this.markClosed('页面已关闭'))
    this.page.on('crash', () => this.markClosed('页面崩溃'))

    await this.page.goto(this.options.url || 'about:blank', {
      waitUntil: 'domcontentloaded',
      timeout: this.navigationTimeout
    })

    /**
     * 编辑器里打开页面同样自动重登：快照过期时用户会直接看到登录页，
     * 既然凭证里有账号密码+登录页地址，就不该让他再手敲一遍。
     */
    await this.recoverLoginIfNeeded(this.options.url || undefined).catch(() => false)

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
          /**
           * treePath 是「元素所在文档内」的局部路径，iframe 内也照常回传：
           * 渲染层会按 framePath 先把结构快照切到同一个 frame 再定位，
           * 置空只会让「拾取 → 结构树联动」在 iframe 场景彻底失联。
           */
          treePath: info.treePath ?? '',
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
   * 解析失败返回空数组：宁可不回填，也不能给出指错 frame 的半截链。
   */
  private async framePathOf(frame: Frame): Promise<string[]> {
    const main = this.page?.mainFrame()
    if (!main || frame === main) return []
    return frameChainOf(frame)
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
   * 实现已抽到 frame-chain.ts，拾取与执行两侧共用。
   */

  async setPicking(enabled: boolean): Promise<void> {
    this.picking = enabled
    /**
     * 逐个 frame 推送开关：iframe 里的元素也要能拾取。
     * `page.evaluate` 只作用于主文档，只调它会让 iframe 内的点击直接穿透到站点。
     */
    const frames = this.page?.frames() ?? []
    await Promise.all(frames.map((frame) => this.applyPickingToFrame(frame, enabled)))
    // 拾取期间必须让路：自动关浮层会把用户正想点的那个元素点掉
    await this.syncPopupGuard()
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

  /**
   * 编辑器里改了浮层策略：立刻同步到当前页面。
   *
   * 不同步的话用户会陷入「开关打开了但页面没反应」的困惑 —— 页面早就加载完，
   * 注入的初值改不了，只能靠 evaluate 补推。
   */
  async applyPopupPolicy(policy: { autoDismiss: boolean; closeSelectors: string[] }): Promise<void> {
    this.popupAutoDismiss = policy.autoDismiss
    this.popupCloseSelectors = [...policy.closeSelectors]
    await this.syncPopupGuard()
  }

  /**
   * 确保某个 frame 里装了浮层守护。
   *
   * 为什么需要补注入：`context.addInitScript` 对新文档通常够用，但业务系统的 iframe
   * 常是 `about:blank` + `document.write` 或动态插入的 srcdoc —— 这两种情况下脚本
   * 可能在「空白文档」阶段执行过一次（flag 已置位），内容写入后 MutationObserver
   * 挂在已被替换的 document 上，守卫形同虚设。补注入按「flag 不存在」判定，脚本幂等。
   */
  private async ensurePopupGuard(frame: Frame): Promise<void> {
    if (this.closed) return
    try {
      const installed = await frame.evaluate(() =>
        Boolean((globalThis as unknown as { __flowpilotPopupGuard?: boolean }).__flowpilotPopupGuard)
      )
      if (installed) return
      const paused = !this.popupAutoDismiss || this.picking
      await frame.evaluate(
        `globalThis.__flowpilotPopupSelectors = ${JSON.stringify([...this.popupCloseSelectors])};\n` +
          `globalThis.__flowpilotPopupPause = ${paused ? 'true' : 'false'};\n` +
          POPUP_GUARD_SCRIPT
      )
    } catch {
      // frame 已 detach / 跨域访问被拒：忽略，不影响运行
    }
  }

  /** 把「是否清扫 + 自定义选择器」推给每个 frame；detach 中的 frame 静默跳过 */
  private async syncPopupGuard(): Promise<void> {
    if (!this.page || this.closed) return
    const enabled = this.popupAutoDismiss && !this.picking
    const selectors = [...this.popupCloseSelectors]
    await Promise.all(
      this.page.frames().map((frame) =>
        frame
          .evaluate((args) => {
            const guard = globalThis as unknown as {
              __flowpilotPopupPause?: boolean
              __flowpilotPopupSelectors?: string[]
              __flowpilotPopupSweep?: () => number
            }
            guard.__flowpilotPopupSelectors = args.selectors
            guard.__flowpilotPopupPause = !args.enabled
            // 刚打开开关时立刻扫一次：页面已加载完，等下一个节拍会让人以为没生效
            if (args.enabled) {
              try {
                guard.__flowpilotPopupSweep?.()
              } catch {
                // 页面自己的报错不该影响主进程
              }
            }
          }, { enabled, selectors })
          .catch(() => undefined)
      )
    )
  }

  /**
   * 浮层记录节拍。
   *
   * 只取日志、不触发扫描（页面脚本自己每 1.2s 扫一次）：这里 1.5s 一跳是为了
   * 「关掉的东西两三秒内出现在编辑器里」，多扫一遍纯属浪费。
   */
  private startPopupDrain(): void {
    if (this.popupDrainTimer) clearInterval(this.popupDrainTimer)
    this.popupDrainTimer = setInterval(() => void this.drainPopups(), 1500)
  }

  private async drainPopups(): Promise<void> {
    if (this.closed || !this.page) return
    const items = await drainPopupLog(this.page)
    if (!items.length) return
    this.emit({ sessionId: this.sessionId, type: 'popup', items })
  }

  /**
   * 结构图 → 页面：把某个节点对应的元素框出来（scroll=true 时顺带滚进视口）。
   *
   * treePath 是「该元素所在文档内」的局部路径，跨 iframe 时必须配合 framePath 还原出
   * 目标 frame 再执行，否则同一个 `div[1]` 会打到主文档里完全不相干的节点。
   */
  async highlight(
    selector: string | null,
    mode: 'hover' | 'pick' = 'hover',
    scroll = false,
    treePath: string | null = null,
    framePath: string[] = []
  ): Promise<void> {
    if (!this.page) return
    if (mode === 'pick' && selector) {
      // 拾取模式下用真实「点击前」的悬停高亮，避免 DOM highlight 与拾取高亮互相覆盖
      await this.setPicking(true)
      return
    }
    const clear = (target: Page | Frame): Promise<unknown> =>
      target
        .evaluate((value) => {
          const api = globalThis as unknown as {
            __flowpilotSetHighlight?: (
              v: string | null,
              scroll?: boolean,
              treePath?: string | null
            ) => void
          }
          api.__flowpilotSetHighlight?.(value.selector, value.scroll, value.treePath)
        }, { selector, scroll, treePath })
        .catch(() => undefined)

    // 清除高亮要清所有文档：框画在各 frame 自己的 document 里，
    // 只清当前 frame 会让「切到 iframe 结构后再移开」在主文档留下一个残框
    if (!selector && !treePath) {
      for (const frame of this.page.frames()) await clear(frame)
      return
    }
    // frame 解析失败（iframe 已被销毁等）时退回主文档，宁可在主文档试一次也不静默失败
    const target = framePath.length
      ? (await frameAtPath(this.page, framePath)) ?? this.page.mainFrame()
      : this.page.mainFrame()
    await clear(target)
  }

  /**
   * 渲染层点击浏览器画面后调用：只取该点元素的结构定位键，
   * 不生成选择器（不写节点配置），服务于「点击页面 → 定位结构图节点」。
   *
   * 必须逐层下探 iframe：点在企业系统那种「整页塞进 #app iframe」的站点上时，
   * 只问主文档只会拿到那个 `<iframe>` 本身，结构图永远跟着 iframe 块走。
   */
  async elementAt(x: number, y: number): Promise<DomElementInfo | null> {
    if (!this.page) throw new Error('浏览器会话未就绪')
    const hit = await this.elementAtInFrame(this.page.mainFrame(), x, y, [], 0, 0)
    if (!hit) return null
    const { info, framePath, originX, originY } = hit
    return {
      tag: info.tag,
      id: info.id,
      classes: info.classes,
      text: info.text,
      treePath: info.treePath ?? '',
      // frame 内 rect 相对该 frame 的视口：换算回主文档坐标，浮出动作条才不会飘
      boundingBox: {
        x: info.boundingBox.x + originX,
        y: info.boundingBox.y + originY,
        width: info.boundingBox.width,
        height: info.boundingBox.height
      },
      framePath
    }
  }

  /**
   * 坐标 → 元素（递归所有子 frame）。
   *
   * 坐标始终是**主文档坐标**：Playwright 的 frameElement().boundingBox() 也是主文档坐标，
   * 所以逐层只需记住累加偏移，下发到具体 frame 时再减掉，嵌套也不会算重。
   */
  private async elementAtInFrame(
    frame: Frame,
    x: number,
    y: number,
    chain: string[],
    originX: number,
    originY: number
  ): Promise<{
    info: PickedElementInfo
    framePath: string[]
    originX: number
    originY: number
  } | null> {
    // 子 frame 在视觉上盖在父文档之上：先问最内层，命中就不用再看父文档
    for (const child of frame.childFrames()) {
      const handle = await child.frameElement().catch(() => null)
      if (!handle) continue
      const box = await handle.boundingBox().catch(() => null)
      await handle.dispose().catch(() => undefined)
      if (!box) continue
      if (x < box.x || y < box.y || x >= box.x + box.width || y >= box.y + box.height) continue
      const selector = await frameSelectorOf(child).catch(() => '')
      if (!selector) continue
      const nested = await this.elementAtInFrame(
        child,
        x,
        y,
        [...chain, selector],
        box.x,
        box.y
      )
      if (nested) return nested
    }

    const info = await frame
      .evaluate((point) => {
        const api = globalThis as unknown as {
          __flowpilotElementAt?: (x: number, y: number) => unknown
        }
        return api.__flowpilotElementAt?.(point.x, point.y) ?? null
      }, { x: x - originX, y: y - originY })
      .catch(() => null)
    if (!info) return null
    const described = info as PickedElementInfo
    // 落在 iframe 内的空白处时只能拿到 html/body：这不是用户想定位的元素，
    // 返回 null 让上层退回「父文档里的 iframe 元素」
    if (chain.length && (described.tag === 'html' || described.tag === 'body')) return null
    return { info: described, framePath: chain, originX, originY }
  }

  async navigate(url: string): Promise<{ url: string; title: string }> {
    if (!this.page) throw new Error('浏览器会话未就绪')
    await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: this.navigationTimeout })
    // 快照过期时导航会落在登录页：有账号密码就先登回来，再重开目标页
    await this.recoverLoginIfNeeded(url).catch(() => false)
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

  /**
   * 抓结构快照。
   *
   * `framePath` 非空时抓的是 iframe 自己的文档：拾取回传的 treePath 是 frame 局部路径，
   * 只有用同一份文档解析出来的结构树才能和它对上。跨界 iframe 也能抓，
   * 因为走的是协议层的 Frame.content()。
   */
  async htmlTree(
    maxBytes = HTML_MAX_BYTES,
    framePath: string[] = []
  ): Promise<{ html: string; truncated: boolean; framePath: string[]; url: string }> {
    if (!this.page) throw new Error('浏览器会话未就绪')
    const frame = framePath.length ? await frameAtPath(this.page, framePath) : this.page.mainFrame()
    if (!frame) throw new Error('目标 iframe 已失效，刷新页面后重试')
    // 用 content() 而不是 evaluate：无需在页面里访问 DOM，也避免再声明一套 DOM 类型
    const html = await frame.content()
    const url = frame.url()
    if (html.length > maxBytes) {
      return { html: html.slice(0, maxBytes), truncated: true, framePath, url }
    }
    return { html, truncated: false, framePath, url }
  }

  /**
   * AI 修复的页面快照（P2）：精简 HTML + URL + 标题，塞进 LLM 上下文预算内。
   * 与 htmlTree 的区别：剥掉 script/style/svg/head、长 data 属性与注释、压掉空白——
   * 给模型看的只是结构语义，不是给浏览器渲染的完整文档。
   */
  async aiPageSnapshot(): Promise<{ html: string; pageUrl: string; pageTitle: string }> {
    if (!this.page) throw new Error('浏览器会话未就绪')
    const raw = await this.page.content()
    const title = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.trim() ?? ''
    return { html: compactHtmlForAi(raw), pageUrl: this.page.url(), pageTitle: title }
  }

  /**
   * 由渲染层的 HTML 结构树发起：给定 CSS 选择器，回传元素信息 + 选择器候选。
   */
  async selectorFor(selector: string): Promise<ReturnType<typeof generateSelectors>> {
    if (!this.page) throw new Error('浏览器会话未就绪')
    const info = await describeElementByCss(this.page, selector)
    if (!info) throw new Error(`未找到匹配元素：${selector}`)
    return generateSelectors(this.page, info)
  }

  /**
   * 修复建议（R2）：原选择器失效时，按相似变体在当前页面重新找到元素，
   * 复用与拾取同一套 generateSelectors 产出高质量候选。
   * 先试原选择器（仍命中时行为与 selectorFor 一致），再按特异性从高到低
   * 逐个尝试变体；全部落空返回 null，由渲染层提示手动拾取。
   */
  async suggestFix(selector: string): Promise<ReturnType<typeof generateSelectors> | null> {
    if (!this.page) throw new Error('浏览器会话未就绪')
    for (const variant of [selector, ...selectorVariants(selector)]) {
      const info = await describeElementByCss(this.page, variant)
      if (info) return generateSelectors(this.page, info)
    }
    return null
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
          if (this.storageBroken) {
            browserLog.info('既有登录态无法解密，跳过关闭时自动保存（避免匿名 Cookie 覆盖）', {
              workflow: this.options.workflowId,
              credential: this.options.credentialId ?? null
            })
          } else if (this.onLoginPage()) {
            // 停在登录页 = 从没登进去过，落盘只会得到一份匿名 Cookie 快照
            browserLog.info('停留在登录页，跳过关闭时自动保存', {
              workflow: this.options.workflowId,
              credential: this.options.credentialId ?? null,
              cookies
            })
          } else if (hasUsableStorageState(state)) {
            const saved = saveStorageState(this.options.workspaceDir, this.storageStateKey, state)
            if (saved.skipped) {
              browserLog.info('登录态已被手动清除，跳过关闭时自动保存', {
                workflow: this.options.workflowId,
                credential: this.options.credentialId ?? null,
                cookies
              })
            } else {
              browserLog.info('登录态快照已保存', {
                workflow: this.options.workflowId,
                credential: this.options.credentialId ?? null,
                cookies
              })
            }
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
    if (this.autoSaveTimer) {
      clearTimeout(this.autoSaveTimer)
      this.autoSaveTimer = null
    }
    if (this.autoSaveTicker) {
      clearInterval(this.autoSaveTicker)
      this.autoSaveTicker = null
    }
    if (this.popupDrainTimer) {
      clearInterval(this.popupDrainTimer)
      this.popupDrainTimer = null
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
