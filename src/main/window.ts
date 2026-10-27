import { BrowserWindow, app, shell } from 'electron'
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { EVENT_CH } from '@shared/channels'
import type { WindowState } from '@shared/api'
import { mainLog } from './utils/logger'
import { bootMark } from './utils/boot'

const isDev = Boolean(process.env.ELECTRON_RENDERER_URL)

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

  // 外链一律交给系统浏览器，坚决不在应用内开新窗口
  win.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url)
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
  const [win] = BrowserWindow.getAllWindows()
  if (!win) return
  // 必须补 show()：窗口若被最小化到托盘/以隐藏参数启动，仅 focus() 不会让它出现，
  // 用户看到的现象就是「双击没反应、启动不了」，而进程一直占着单实例锁。
  if (!win.isVisible()) win.show()
  if (win.isMinimized()) win.restore()
  win.focus()
}
