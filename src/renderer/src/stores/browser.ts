import { defineStore } from 'pinia'
import type {
  BrowserEvent,
  DomElementInfo,
  PickedElement,
  PopupDismissalRecord,
  SelectorCandidate,
  Viewport
} from '@shared/browser'
import { api, ev, onEvent } from '@/lib/api'

export interface BrowserStatusLine {
  level: 'info' | 'warn' | 'error'
  message: string
  ts: string
}

/**
 * 默认视口：按桌面尺寸进入（1440×900）。
 * 取太小会让页面命中响应式窄屏断点，抓取到的结构和用户在桌面浏览器里看到的不是一套。
 */
export const DEFAULT_VIEWPORT: Viewport = { width: 1440, height: 900 }

export const VIEWPORT_PRESETS: Array<{ value: string; label: string; width: number; height: number }> = [
  { value: 'desktop', label: '桌面 1440×900', width: 1440, height: 900 },
  { value: 'laptop', label: '笔记本 1280×800', width: 1280, height: 800 },
  { value: 'tablet', label: '平板 1024×768', width: 1024, height: 768 },
  { value: 'mobile', label: '手机 390×844', width: 390, height: 844 }
]

export const useBrowserStore = defineStore('browser', () => {
  const sessionId = ref<string | null>(null)
  const opening = ref(false)
  const frame = ref<string | null>(null)
  const frameSize = ref<Viewport>({ width: 0, height: 0 })
  const fps = ref(0)
  const url = ref('')
  const title = ref('')
  const viewport = ref<Viewport>({ ...DEFAULT_VIEWPORT })
  const picking = ref(false)
  const picked = ref<PickedElement | null>(null)
  const statuses = ref<BrowserStatusLine[]>([])
  /**
   * 本会话里被自动关掉的浮层。
   *
   * 用户看不到「守护到底有没有在跑」是最大的信任问题：页面上的弹窗被悄悄关掉，
   * 界面上没有任何痕迹。这里留着最近几条，编辑器能直接展示「关了哪个元素」。
   */
  const popupLog = ref<PopupDismissalRecord[]>([])
  const html = ref('')
  const htmlTruncated = ref(false)
  const loadingTree = ref(false)
  /** 页面已导航：结构快照与当前 DOM 不再对应，面板据此提示/自动刷新 */
  const treeStale = ref(false)
  /**
   * 当前结构快照来自哪个文档：空数组 = 主文档，非空 = 那条 iframe 选择器链。
   *
   * 拾取回传的 treePath 是「元素所在文档内」的局部路径，同一个 `div[1]` 在主文档和
   * `#amzv-web` 里完全不同。快照必须跟着拾取切到同一个文档，联动才对得上。
   */
  const treeFramePath = ref<string[]>([])
  /** treeFramePath 对应的文档地址（展示用，iframe 快照时是 iframe 的 url） */
  const treeFrameUrl = ref('')
  /**
   * 正在投屏的运行 id。
   * 正式运行的浏览器是独立会话（不是编辑器预览会话），不投屏的话舞台会一直空白，
   * 用户就看不到自动化到底在页面上做了什么。
   */
  const mirrorRunId = ref<string | null>(null)
  /** 实际投屏的会话：同一次运行可能并行开多个浏览器，只锁第一个上屏的，避免画面互闪 */
  const mirrorSessionId = ref<string | null>(null)
  /** 最近一次投屏过的运行会话：停止后本地会话尚未接管时，点拾取可直接转正 */
  const lastRunSessionId = ref<string | null>(null)

  const connected = computed(() => sessionId.value !== null)
  const mirroring = computed(() => mirrorRunId.value !== null)

  let frameCounter = 0
  let fpsTimer: number | undefined

  function pushStatus(level: BrowserStatusLine['level'], message: string): void {
    statuses.value = [
      ...statuses.value.slice(-19),
      { level, message, ts: new Date().toISOString() }
    ]
  }

  function startFpsMeter(): void {
    if (fpsTimer) return
    fpsTimer = window.setInterval(() => {
      fps.value = frameCounter
      frameCounter = 0
    }, 1000)
  }

  /** 会话结束时必须停表：store 是常驻的，漏掉一次就是一个永不结束的 1s tick */
  function stopFpsMeter(): void {
    if (fpsTimer) {
      window.clearInterval(fpsTimer)
      fpsTimer = undefined
    }
    frameCounter = 0
    fps.value = 0
  }

  function handleEvent(event: BrowserEvent): void {
    // 只消费两类会话：编辑器预览会话（可交互），以及被投屏的那次运行的浏览器（只读画面）
    const isEditor = event.sessionId === sessionId.value
    const isRun =
      !isEditor && mirrorRunId.value !== null && (event.runId ?? null) === mirrorRunId.value
    if (!isEditor && !isRun) return

    if (isRun) {
      // 一次运行可能并行开若干浏览器：锁定第一个上屏的会话，其余丢弃，避免画面来回闪
      if (mirrorSessionId.value === null) mirrorSessionId.value = event.sessionId
      lastRunSessionId.value = event.sessionId
      if (mirrorSessionId.value !== event.sessionId) return
      if (event.type === 'closed') {
        // 运行中会话被回收（页面崩溃 / 节点重开浏览器）：解锁，让新会话顶上来
        mirrorSessionId.value = null
        pushStatus('warn', event.reason)
        return
      }
    }

    switch (event.type) {
      case 'frame':
        // 首帧到达即开表：编辑器直接走 api.browser.open，ready 事件早于 sessionId 写入，
        // 不能依赖 ready 来启动 FPS 统计。
        startFpsMeter()
        frame.value = event.dataUrl
        frameSize.value = { width: event.width, height: event.height }
        // 运行会话的视口可能与预览不同，画面按运行侧比例铺开才不会拉伸
        if (isRun) viewport.value = frameSize.value
        frameCounter += 1
        break
      case 'ready':
        url.value = event.url
        title.value = event.title
        if (!isRun) viewport.value = event.viewport
        break
      case 'navigated':
        url.value = event.url
        title.value = event.title
        // 运行画面不清空：导航空窗期用上一帧顶着，自动化节奏快时清空会闪成白屏
        if (!isRun) {
          frame.value = null
          treeStale.value = true
        }
        break
      case 'picking':
        if (isRun) break
        picking.value = event.enabled
        // 页面侧退出拾取（Esc / 已选中）也要把浮出动作条收掉，否则它会挂在画面上一动不动
        if (!event.enabled) picked.value = null
        break
      case 'picked':
        if (isRun) break
        picked.value = event.element
        pushStatus('info', `已选中 <${event.element.tag}> · 置信度 ${(event.element.confidence * 100).toFixed(0)}%`)
        break
      case 'popup':
        // 只收编辑器会话：运行期的浮层记录会随节点日志落到运行详情里，
        // 混进左栏反而分不清「这是我刚打开页面时关的」还是「自动化跑的时候关的」
        if (isRun) break
        popupLog.value = [...popupLog.value, ...event.items].slice(-20)
        break
      case 'status':
        pushStatus(event.level, event.message)
        break
      case 'closed':
        // 走到这里必然是编辑器会话：运行会话的关闭在上面的分支里已处理
        pushStatus('warn', event.reason)
        sessionId.value = null
        frame.value = null
        stopFpsMeter()
        break
    }
  }

  /** 开跑前调用：把本次运行的浏览器画面接到舞台（此时预览会话已被关闭） */
  function attachRun(runId: string): void {
    mirrorRunId.value = runId
    mirrorSessionId.value = null
    lastRunSessionId.value = null
    // 清掉预览残留帧，等运行浏览器出首帧；否则会先显示一张不相干的旧画面
    frame.value = null
    stopFpsMeter()
  }

  /** 运行结束：不再接收该运行的帧，但保留最后一帧，方便事后看执行到哪里 */
  function detachRun(): void {
    mirrorRunId.value = null
    mirrorSessionId.value = null
    stopFpsMeter()
  }

  /**
   * 接管运行留下的浏览器会话（测试运行结束）。
   * 不重开、不清帧：舞台直接变成可交互的预览，页面就停在最后一个节点那一屏 ——
   * 重开预览会按起始 URL 重新加载，等于把用户刚看的过程跳回首页。
   */
  function adoptSession(nextSessionId: string): void {
    mirrorRunId.value = null
    mirrorSessionId.value = null
    sessionId.value = nextSessionId
    picking.value = false
    lastRunSessionId.value = null
    startFpsMeter()
  }

  /**
   * 把最近一次运行会话转成编辑器会话。
   * 用户点停止后立刻点拾取时，run:end 可能还没到；此时编辑器还没有 sessionId，
   * 但运行浏览器仍在，直接转正即可继续拾取，不必等终态事件。
   */
  async function adoptLastRunSession(): Promise<boolean> {
    const target = lastRunSessionId.value
    if (!target) return false
    const ok = await api.browser.adopt(target).catch(() => false)
    if (!ok) return false
    mirrorRunId.value = null
    mirrorSessionId.value = null
    sessionId.value = target
    picking.value = false
    lastRunSessionId.value = null
    startFpsMeter()
    return true
  }

  async function open(input: {
    workflowId: string
    url: string
    loginMode: 'guest' | 'authed'
    viewport?: Viewport
  }): Promise<void> {
    if (opening.value) return
    opening.value = true
    try {
      const result = await api.browser.open({
        workflowId: input.workflowId,
        url: input.url,
        viewport: input.viewport ?? viewport.value,
        picking: false,
        // 按当前窗口的 DPR 取图：否则 150% / 200% 缩放的屏幕上，1x 截图会被放大发虚
        deviceScaleFactor: window.devicePixelRatio || 1
      })
      sessionId.value = result.sessionId
      // 用户显式启动了预览：投屏让位，避免运行画面的帧盖掉可交互的预览画面
      mirrorRunId.value = null
      mirrorSessionId.value = null
      lastRunSessionId.value = null
      popupLog.value = []
      treeFramePath.value = []
      treeFrameUrl.value = ''
      url.value = result.url
      title.value = result.title
      viewport.value = result.viewport
      startFpsMeter()
      pushStatus('info', '内嵌浏览器已启动（CDP 截图流）')
    } catch (error) {
      pushStatus('error', error instanceof Error ? error.message : String(error))
      throw error
    } finally {
      opening.value = false
    }
  }

  async function close(): Promise<void> {
    const id = sessionId.value
    if (!id) return
    sessionId.value = null
    frame.value = null
    picked.value = null
    picking.value = false
    lastRunSessionId.value = null
    popupLog.value = []
    treeFramePath.value = []
    treeFrameUrl.value = ''
    stopFpsMeter()
    await api.browser.close(id).catch(() => undefined)
  }

  async function navigate(target: string): Promise<void> {
    if (!sessionId.value) return
    const result = await api.browser.navigate(sessionId.value, target)
    url.value = result.url
    title.value = result.title
  }

  async function goBack(): Promise<void> {
    if (!sessionId.value) return
    const result = await api.browser.goBack(sessionId.value)
    url.value = result.url
    title.value = result.title
  }

  async function reload(): Promise<void> {
    if (!sessionId.value) return
    const result = await api.browser.reload(sessionId.value)
    url.value = result.url
    title.value = result.title
  }

  async function setPicking(enabled: boolean): Promise<void> {
    /**
     * 退出拾取必须连选中结果一起清：动作条是「正在拾取」这个状态的 UI，
     * 不是页面的常驻信息。之前只关 picking，picked 还在，于是退出拾取后
     * 点击/填充/提取那排按钮仍浮在画面上。
     */
    if (!enabled) {
      picked.value = null
      picking.value = false
    }
    if (!sessionId.value) return
    picking.value = enabled
    await api.browser.setPicking(sessionId.value, enabled)
  }

  async function applyViewport(next: Viewport): Promise<void> {
    viewport.value = next
    if (!sessionId.value) return
    await api.browser.setViewport(sessionId.value, next)
  }

  /** 立刻保存当前会话的登录态（不等关闭浏览器）；无会话时返回未保存 */
  async function saveState(): Promise<{ saved: boolean; cookies: number; key: string }> {
    if (!sessionId.value) return { saved: false, cookies: 0, key: '' }
    const result = await api.browser.saveState(sessionId.value)
    if (result.saved) {
      pushStatus('info', `登录态已保存（${result.cookies} 个 Cookie）`)
    }
    return result
  }

  /**
   * 抓结构快照。
   * `framePath` 非空时抓 iframe 自己的文档 —— 只有和拾取同一份文档解析出来的树，
   * treePath 才对得上。
   */
  async function loadTree(framePath: string[] = []): Promise<void> {
    if (!sessionId.value) return
    loadingTree.value = true
    try {
      const result = await api.browser.htmlTree(sessionId.value, undefined, framePath)
      html.value = result.html
      htmlTruncated.value = result.truncated
      treeFramePath.value = result.framePath
      treeFrameUrl.value = result.url
      treeStale.value = false
    } finally {
      loadingTree.value = false
    }
  }

  /**
   * 高亮页面元素。treePath 用于「结构图 → 页面」：重复 class 的表格行只能靠路径区分；
   * framePath 决定在哪个文档里找 —— 结构图当前看的是 iframe 内文档时，路径只能在该 frame 里解析。
   */
  async function highlight(
    selector: string | null,
    mode: 'hover' | 'pick' = 'hover',
    scroll = false,
    treePath: string | null = null,
    framePath: string[] = []
  ): Promise<void> {
    if (!sessionId.value) return
    await api.browser.highlight(sessionId.value, selector, mode, scroll, treePath, framePath)
  }

  /** 坐标处的元素信息（结构定位用，不生成选择器） */
  async function elementAt(x: number, y: number): Promise<DomElementInfo | null> {
    if (!sessionId.value) return null
    const result = await api.browser.elementAt(sessionId.value, x, y)
    return result.element
  }

  async function selectorFor(
    selector: string
  ): Promise<{ candidates: SelectorCandidate[]; recommended: SelectorCandidate; confidence: number; describe: string }> {
    if (!sessionId.value) throw new Error('内嵌浏览器未启动')
    return api.browser.selectorFor(sessionId.value, selector)
  }

  /** 修复建议（R2 + P2 AI 兜底）：失效选择器按相似变体重找元素并生成候选；两条路都没修出返回 null */
  async function suggestFix(
    selector: string,
    actionType?: string
  ): Promise<{
    candidates: SelectorCandidate[]
    recommended: SelectorCandidate
    confidence: number
    describe: string
    source?: 'rules' | 'ai'
  } | null> {
    if (!sessionId.value) throw new Error('内嵌浏览器未启动')
    return api.browser.suggestFix(sessionId.value, selector, actionType)
  }

  function bindEvents(): () => void {
    return onEvent(ev.browserEvent, (payload) => handleEvent(payload as BrowserEvent))
  }

  /* ---------------- 输入反转发（即发即忘，不回压 UI） ---------------- */
  function sendMouseMove(x: number, y: number): void {
    if (!sessionId.value) return
    void api.browser.inputMouse({ sessionId: sessionId.value, action: 'move', x, y }).catch(() => undefined)
  }

  function sendMouse(
    action: 'down' | 'up',
    x: number,
    y: number,
    options: { button?: 'left' | 'middle' | 'right'; clickCount?: number } = {}
  ): void {
    if (!sessionId.value) return
    void api.browser
      .inputMouse({
        sessionId: sessionId.value,
        action,
        x,
        y,
        button: options.button ?? 'left',
        clickCount: Math.max(1, options.clickCount ?? 1)
      })
      .catch(() => undefined)
  }

  function sendWheel(x: number, y: number, deltaX: number, deltaY: number): void {
    if (!sessionId.value) return
    void api.browser
      .inputMouse({ sessionId: sessionId.value, action: 'wheel', x, y, deltaX, deltaY })
      .catch(() => undefined)
  }

  function sendText(value: string): void {
    if (!sessionId.value || !value) return
    void api.browser
      .inputKeyboard({ sessionId: sessionId.value, kind: 'text', value })
      .catch(() => undefined)
  }

  function sendPress(value: string): void {
    if (!sessionId.value) return
    void api.browser
      .inputKeyboard({ sessionId: sessionId.value, kind: 'press', value })
      .catch(() => undefined)
  }

  /** 清空监测记录：用户排查完一批误杀，需要有「从零开始看」的入口 */
  function clearPopupLog(): void {
    popupLog.value = []
  }

  /**
   * 浮层策略热更新。
   *
   * 页面已经加载完，重新注入守护脚本没有机会，只能把新值推给运行中的浏览器；
   * 会话没打开时静默跳过 —— 下次 open 会按工作流最新配置注入。
   */
  async function applyPopupPolicy(policy: {
    autoDismiss: boolean
    closeSelectors: string[]
  }): Promise<void> {
    if (!sessionId.value) return
    await api.browser
      .setPopupPolicy({ sessionId: sessionId.value, ...policy })
      .catch(() => undefined)
  }

  return {
    sessionId,
    opening,
    frame,
    frameSize,
    fps,
    url,
    title,
    viewport,
    picking,
    picked,
    statuses,
    popupLog,
    clearPopupLog,
    applyPopupPolicy,
    html,
    htmlTruncated,
    loadingTree,
    treeStale,
    treeFramePath,
    treeFrameUrl,
    mirrorRunId,
    mirrorSessionId,
    connected,
    mirroring,
    open,
    close,
    attachRun,
    detachRun,
    adoptSession,
    adoptLastRunSession,
    navigate,
    goBack,
    reload,
    setPicking,
    applyViewport,
    saveState,
    loadTree,
    highlight,
    elementAt,
    selectorFor,
    suggestFix,
    bindEvents,
    sendMouseMove,
    sendMouse,
    sendWheel,
    sendText,
    sendPress,
    pushStatus
  }
})
