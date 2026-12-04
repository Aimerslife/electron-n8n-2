import { BrowserWindow, app, shell } from 'electron'
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { EVENT_CH } from '@shared/channels'
import { isSafeExternalUrl } from '@shared/http-config'
import type { BrowserPickRelay, BrowserWindowSync, CloseConfirmPayload, WindowState } from '@shared/api'
import { projectDao } from './store/dao/project.dao'
import { mainLog } from './utils/logger'
import { bootMark } from './utils/boot'

const isDev = Boolean(process.env.ELECTRON_RENDERER_URL)

/** 主窗口 / 独立聊天窗口的常驻引用：跨窗口联动（聚焦、导航、状态广播）都依赖它 */
let mainWindow: BrowserWindow | null = null
let chatWindow: BrowserWindow | null = null

function chatWindowAlive(win: BrowserWindow | null): win is BrowserWindow {
  return win !== null && !win.isDestroyed()
}

/**
 * 所有窗口的外链统一入口：只把 http(s) 交给系统浏览器，其余一律拒绝。
 * 与 app:openExternal IPC 共用 isSafeExternalUrl，避免两处白名单漂移。
 */
function openExternalSafely(url: string): void {
  if (!isSafeExternalUrl(url)) {
    mainLog.warn('已拒绝打开非 http(s) 外链', { url: url.slice(0, 200) })
    return
  }
  void shell.openExternal(url)
}

/* ---- 关闭确认：有运行中/排期中的实例时先问用户 ----
 * 用户点 X（close 事件）先于 before-quit；而 app.quit()/托盘退出会先触发
 * before-quit 再关窗口 —— 用 quitRequested 区分两条路径，退出流程不被二次拦截。
 */
let quitRequested = false
let closeAllowed = false
/** 已发出、等待渲染层回答的关闭确认；重复点 X 不会重复弹框 */
let closeConfirmPending: BrowserWindow | null = null

app.on('before-quit', () => {
  quitRequested = true
})

/**
 * 渲染层的确认结果回传（app:closeConfirmResult）。
 * 取消时什么都不做，窗口保持原样；确认时置放行标记并重新 close。
 */
export function respondCloseConfirm(confirm: boolean): void {
  const win = closeConfirmPending
  closeConfirmPending = null
  if (!confirm || !win || win.isDestroyed()) return
  closeAllowed = true
  win.close()
}

/** 运行中的实例（含排队/暂停）；stopped 只是在收尾的旧运行，不算busy */
async function busyRunCount(): Promise<number> {
  // 动态 import：run.service → run-notify → window 已有环，顶层静态导入会放大循环依赖
  const { runService } = await import('./services/run.service')
  return runService
    .instances()
    .filter((inst) => inst.status === 'running' || inst.status === 'queued' || inst.status === 'paused')
    .length
}

/** 排期点亮且已发布的项目（调度口径与 schedulerService 一致：draft+armed 不会自动跑） */
function armedProjects(): Array<{ name: string; nextRunAt: string | null }> {
  return projectDao
    .listScheduleFields()
    .filter((p) => p.scheduleArmed && p.status === 'published')
    .map((p) => ({ name: p.name, nextRunAt: p.nextRunAt }))
}

async function confirmCloseWithBusy(win: BrowserWindow): Promise<void> {
  // 先占位再查状态：异步等待期间重复点 X 不会连发多次确认请求
  closeConfirmPending = win
  const runningCount = await busyRunCount()
  const armed = armedProjects()
  if (closeConfirmPending !== win || win.isDestroyed()) return

  // 无运行中实例且无排期项目：直接关闭
  if (runningCount === 0 && armed.length === 0) {
    closeConfirmPending = null
    closeAllowed = true
    win.close()
    return
  }

  const zh = app.getLocale().toLowerCase().startsWith('zh')
  const lines: string[] = []
  if (runningCount > 0) {
    lines.push(zh ? `· ${runningCount} 个运行中的实例（关闭会被中断）` : `· ${runningCount} running instance(s) will be interrupted`)
  }
  if (armed.length > 0) {
    lines.push(
      zh
        ? `· ${armed.length} 个排期中的项目：${armed.map((p) => p.name).join('、')}`
        : `· ${armed.length} scheduled project(s): ${armed.map((p) => p.name).join(', ')}`
    )
  }

  /**
   * 交给渲染层用应用内对话框展示：原生 showMessageBox 是系统控件，无法跟随主题，
   * 和项目自绘窗口的视觉断层很明显。文案仍由主进程按系统语言生成，
   * 用户的选择经 app:closeConfirmResult 回传，上面 respondCloseConfirm 决定是否放行。
   */
  const payload: CloseConfirmPayload = {
    title: zh ? '退出 FlowPilot' : 'Exit FlowPilot',
    message: zh ? '还有实例正在运行或排期中，确定要退出吗？' : 'Instances are still running or scheduled. Exit anyway?',
    details: [zh ? '退出后：' : 'On exit:'].concat(lines),
    footnote: zh
      ? '已启用排期的项目在下次启动后会继续按计划运行。'
      : 'Scheduled projects resume automatically after relaunch.',
    cancelText: zh ? '取消' : 'Cancel',
    confirmText: zh ? '仍然退出' : 'Exit anyway'
  }
  win.webContents.send(EVENT_CH.closeConfirm, payload)
}

/**
 * 视觉冒烟钩子（CI / 本地验收用）：
 * 设置 FLOWPILOT_SCREENSHOT=<绝对路径> 后，应用启动完成即截图并退出。
 * 默认不生效，不影响正常运行行为。
 */
function scheduleScreenshot(win: BrowserWindow): void {
  const target = process.env.FLOWPILOT_SCREENSHOT
  if (!target) return

  win.webContents.once('did-finish-load', () => {
    const delay = Number(process.env.FLOWPILOT_SCREENSHOT_DELAY ?? 3000)
    setTimeout(() => {
      // 可选：FLOWPILOT_SHOT_RECT="x,y,w,h" 只截取指定区域
      // 用途：整窗截图会被看图工具缩放，细节（字形/图标）会失真；截小块可 1:1 检查排版与抗锯齿。
      const rectEnv = process.env.FLOWPILOT_SHOT_RECT
      const rect = rectEnv
        ? (() => {
            const [x, y, width, height] = rectEnv.split(',').map(Number)
            return { x, y, width, height }
          })()
        : undefined

      void win.webContents
        .capturePage(rect)
        .then((image) => {
          writeFileSync(target, image.toPNG())
          mainLog.info('视觉冒烟截图已保存', { target })
        })
        .catch((error) => mainLog.error('视觉冒烟截图失败', error))
        .finally(() => {
          app.quit()
        })
    }, delay)
  })
}

function emitWindowState(win: BrowserWindow): void {
  const payload: WindowState = { maximized: win.isMaximized(), focused: win.isFocused() }
  if (!win.isDestroyed()) win.webContents.send(EVENT_CH.windowState, payload)
}

export function createMainWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1120,
    minHeight: 700,
    show: false,
    frame: false,
    // macOS 保留原生红绿灯，Windows/Linux 用自绘窗口控制
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'hidden',
    trafficLightPosition: process.platform === 'darwin' ? { x: 14, y: 12 } : undefined,
    // 暗色是默认主题，先给黑底避免开窗白闪
    backgroundColor: '#000000',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
      devTools: isDev
    }
  })

  mainWindow = win
  win.once('closed', () => {
    if (mainWindow === win) mainWindow = null
    if (closeConfirmPending === win) closeConfirmPending = null
  })

  // 关闭确认：有运行中/排期中的实例先弹窗问用户，否则直接关。
  // app.quit 退出路径已把 quitRequested 置位，不再拦截。
  win.on('close', (event) => {
    if (quitRequested || closeAllowed) return
    event.preventDefault()
    // 确认框已弹出时忽略重复点击，避免连发多次事件
    if (closeConfirmPending === win) return
    void confirmCloseWithBusy(win).catch((error) => {
      // 确认流程本身出错（如 DAO 异常）不能把窗口卡死：放行关闭
      mainLog.error('关闭确认流程失败，放行关闭', error)
      closeAllowed = true
      win.close()
    })
  })

  win.once('ready-to-show', () => {
    win.show()
    mainLog.info('主窗口已显示')
    bootMark('窗口已显示')
  })

  // 冷启动的终点：界面首帧真正画完（此时用户已可操作）
  win.webContents.once('did-finish-load', () => bootMark('界面加载完成'))

  const notify = (): void => emitWindowState(win)
  win.on('maximize', notify)
  win.on('unmaximize', notify)
  win.on('focus', notify)
  win.on('blur', notify)

  // 外链一律交给系统浏览器且只放行 http(s)，坚决不在应用内开新窗口
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternalSafely(url)
    return { action: 'deny' }
  })

  /* ---- 渲染层诊断：把前端错误收进主进程日志，避免「白屏但无日志」 ---- */
  win.webContents.on('console-message', (event) => {
    if (event.level === 'error' || event.level === 'warning') {
      mainLog.warn(`[renderer:${event.level}] ${event.message}`, {
        source: `${event.sourceId}:${event.lineNumber}`
      })
    }
  })

  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL) => {
    mainLog.error('渲染层加载失败', { errorCode, errorDescription, validatedURL })
  })

  win.webContents.on('render-process-gone', (_event, details) => {
    mainLog.error('渲染进程异常退出', details)
  })

  win.webContents.on('preload-error', (_event, preloadPath, error) => {
    mainLog.error('preload 执行失败', { preloadPath, message: error.message })
  })

  win.webContents.on('will-navigate', (event, url) => {
    const devUrl = process.env.ELECTRON_RENDERER_URL
    if (devUrl && url.startsWith(devUrl)) return
    if (!url.startsWith('file://')) {
      event.preventDefault()
      void shell.openExternal(url)
    }
  })

  if (isDev) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL as string)
    win.webContents.openDevTools({ mode: 'detach' })
  } else {
    // FLOWPILOT_OPEN=<hash> 可让应用直接打开指定路由，配合视觉冒烟做逐页截图
    const hash = process.env.FLOWPILOT_OPEN
    void win.loadFile(
      join(import.meta.dirname, '../renderer/index.html'),
      hash ? { hash } : undefined
    )
  }

  scheduleScreenshot(win)

  return win
}

export function focusExistingWindow(): void {
  // 双击图标/second-instance 永远回到主窗口（独立聊天窗口不接管激活语义）
  const win = chatWindowAlive(mainWindow) ? mainWindow : BrowserWindow.getAllWindows()[0]
  if (!win) return
  // 必须补 show()：窗口若被最小化到托盘/以隐藏参数启动，仅 focus() 不会让它出现，
  // 用户看到的现象就是「双击没反应、启动不了」，而进程一直占着单实例锁。
  if (!win.isVisible()) win.show()
  if (win.isMinimized()) win.restore()
  win.focus()
}

/* ---- 独立 AI 聊天窗口 ----
 * 聊天从主窗口「独立出去」：独立窗口加载同入口 + hash 直落 /chat?detached=1，
 * 渲染层据 query 切精简布局；开关状态广播给所有窗口，主窗口据此隐藏 AppRail 聊天入口。
 * 业务零复制：两个窗口 invoke 同一批 IPC handler、连同一个 DB，
 * 实时事件（运行/AI 增量/设置变更）广播本来就遍历所有窗口。
 */

function broadcastChatWindowState(): void {
  const open = chatWindowAlive(chatWindow)
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(EVENT_CH.chatWindowChanged, { open })
  }
}

export function chatWindowOpen(): boolean {
  return chatWindowAlive(chatWindow)
}

export function focusMainWindow(): void {
  const win = chatWindowAlive(mainWindow) ? mainWindow : BrowserWindow.getAllWindows()[0]
  if (!win) return
  if (!win.isVisible()) win.show()
  if (win.isMinimized()) win.restore()
  win.focus()
}

/** 主窗口导航（独立窗口的跨页动作用）：推送路由并聚焦主窗口 */
export function navigateMainWindow(route: string): void {
  const win = chatWindowAlive(mainWindow) ? mainWindow : BrowserWindow.getAllWindows()[0]
  if (!win) return
  win.webContents.send(EVENT_CH.appNavigate, { route })
  focusMainWindow()
}

/** 打开独立聊天窗口（单例：已存在则聚焦）。 */
export function openChatWindow(): void {
  if (chatWindowAlive(chatWindow)) {
    if (!chatWindow.isVisible()) chatWindow.show()
    if (chatWindow.isMinimized()) chatWindow.restore()
    chatWindow.focus()
    return
  }

  const win = new BrowserWindow({
    // 初始即「正常宽度」：全宽聊天页（侧栏默认收起）在 ~1080 下空态/卡片栏/输入框才舒展，
    // 720 曾被嫌太窄。用户仍可自由拖窄（下限 640）或拖大。
    width: 1080,
    height: 840,
    minWidth: 640,
    minHeight: 560,
    show: false,
    frame: false,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'hidden',
    trafficLightPosition: process.platform === 'darwin' ? { x: 14, y: 12 } : undefined,
    backgroundColor: '#000000',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
      devTools: isDev
    }
  })
  chatWindow = win

  win.once('ready-to-show', () => {
    win.show()
    mainLog.info('独立聊天窗口已显示')
  })

  // 关闭即广播：主窗口恢复 AppRail 聊天入口，并把焦点交还主窗口（「回到主窗口」）
  win.once('closed', () => {
    if (chatWindow === win) chatWindow = null
    broadcastChatWindowState()
    focusMainWindow()
  })

  // 与主窗口一致：外链交系统浏览器且只放行 http(s)，绝不在应用内开新窗口
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternalSafely(url)
    return { action: 'deny' }
  })

  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL) => {
    mainLog.error('独立聊天窗口加载失败', { errorCode, errorDescription, validatedURL })
  })

  if (isDev) {
    void win.loadURL(`${process.env.ELECTRON_RENDERER_URL as string}/#/chat?detached=1`)
  } else {
    // loadFile 的 hash 参数落在 file:// 的 #：vue-router hash 模式解析出 /chat + query.detached
    void win.loadFile(join(import.meta.dirname, '../renderer/index.html'), {
      hash: '/chat?detached=1'
    })
  }

  broadcastChatWindowState()
}

/** 关闭独立聊天窗口（独立窗口内「回到主窗口」）。没有窗口时是幂等 no-op */
export function closeChatWindow(): void {
  if (chatWindowAlive(chatWindow)) chatWindow.close()
}

/* ---- 独立浏览器窗口 ----
 * 把页面编辑器的内嵌浏览器「摘出来」单独成窗：进入循环体编辑后画布被 v-show 隐藏，
 * 拾取与观看运行就没有落点了 —— 独立窗口让这两件事在哪个编辑层级都可用。
 * 会话零复制：主进程会话池的事件广播本来就遍历所有窗口（pool.broadcast），
 * 独立窗口的渲染层按 sessionId 过滤帧流即可；headless 截流不依赖可见性，无需放开无头。
 */

let browserWindow: BrowserWindow | null = null
/** 最近一次会话快照：窗口晚开/重开时补推，避免渲染层订阅前的推送丢失 */
let lastBrowserSync: BrowserWindowSync = { sessionId: null, runId: null }

function browserWindowAlive(win: BrowserWindow | null): win is BrowserWindow {
  return win !== null && !win.isDestroyed()
}

/** 把会话快照推给独立浏览器窗口（未打开时静默跳过） */
function pushBrowserSync(): void {
  if (!browserWindowAlive(browserWindow)) return
  browserWindow.webContents.send(EVENT_CH.browserWindowSync, lastBrowserSync)
}

/** 会话状态同步（静默）：主窗口的预览会话 / 投屏运行变化时调用 */
export function syncBrowserWindow(sync: BrowserWindowSync): void {
  lastBrowserSync = sync
  pushBrowserSync()
}

export function browserWindowOpen(): boolean {
  return browserWindowAlive(browserWindow)
}

export function browserWindowState(): { open: boolean; sync: BrowserWindowSync } {
  return { open: browserWindowAlive(browserWindow), sync: lastBrowserSync }
}

/** 独立窗口的画布动作回传主窗口：拾取生成节点 / 点击反查节点 */
export function relayBrowserPickAction(payload: BrowserPickRelay): void {
  if (!chatWindowAlive(mainWindow)) return
  mainWindow.webContents.send(EVENT_CH.browserPickAction, payload)
}

/** 打开独立浏览器窗口（单例：已存在则聚焦并推送最新会话快照） */
export function openBrowserWindow(sync: BrowserWindowSync): void {
  lastBrowserSync = sync
  if (browserWindowAlive(browserWindow)) {
    if (!browserWindow.isVisible()) browserWindow.show()
    if (browserWindow.isMinimized()) browserWindow.restore()
    browserWindow.focus()
    pushBrowserSync()
    return
  }

  const win = new BrowserWindow({
    // 预览视口 1440×900 起：画面按会话视口等比铺开，窗口太小会把页面挤进滚动区
    width: 1280,
    height: 860,
    minWidth: 720,
    minHeight: 520,
    show: false,
    // App.vue 对 ?detached=1 自绘精简标题栏（拖拽区 + 窗口控制），必须无边框
    frame: false,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'hidden',
    trafficLightPosition: process.platform === 'darwin' ? { x: 14, y: 12 } : undefined,
    autoHideMenuBar: true,
    backgroundColor: '#000000',
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
      devTools: isDev
    }
  })
  browserWindow = win

  win.once('ready-to-show', () => {
    win.show()
    mainLog.info('独立浏览器窗口已显示')
  })

  // 挂载即补推一次：渲染层 onEvent 订阅可能晚于首帧推送，快照兜底防「白屏等不到会话」
  win.webContents.once('did-finish-load', () => pushBrowserSync())

  win.once('closed', () => {
    if (browserWindow === win) browserWindow = null
  })

  // 与主窗口一致：外链交系统浏览器且只放行 http(s)，绝不在应用内开新窗口
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternalSafely(url)
    return { action: 'deny' }
  })

  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL) => {
    mainLog.error('独立浏览器窗口加载失败', { errorCode, errorDescription, validatedURL })
  })

  if (isDev) {
    void win.loadURL(`${process.env.ELECTRON_RENDERER_URL as string}/#/browser?detached=1`)
  } else {
    // loadFile 的 hash 参数落在 file:// 的 #：vue-router hash 模式解析出 /browser + query.detached
    void win.loadFile(join(import.meta.dirname, '../renderer/index.html'), {
      hash: '/browser?detached=1'
    })
  }
}
