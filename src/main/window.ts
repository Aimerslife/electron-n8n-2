import { BrowserWindow, app, shell } from 'electron'
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { EVENT_CH } from '@shared/channels'
import { isSafeExternalUrl } from '@shared/http-config'
import type { WindowState } from '@shared/api'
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
