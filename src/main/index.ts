import { BrowserWindow, app, session } from 'electron'
import { registerAllIpc } from './ipc'
import { closeDatabase, initDatabase } from './store/db'
import { runDao } from './store/dao/run.dao'
import { getSettings } from './services/config.service'
import { runService } from './services/run.service'
import { schedulerService } from './services/scheduler.service'
import { startDataSourcePolling } from './services/datasource.service'
import { browserPool } from './playwright/pool'
import { createMainWindow, focusExistingWindow } from './window'
import { mainLog } from './utils/logger'
import { bootMark } from './utils/boot'

app.setAppUserModelId('com.flowpilot.app')

/**
 * 主进程异常兜底（文档第 9 章「工作流执行崩溃不得导致主进程退出」）。
 * 桌面应用的未捕获异常只记日志不退出：宁可带着错误活着，也不要把用户正在
 * 编辑的草稿、正在跑的运行和已打开的浏览器会话一起带走。退出时机交给用户。
 */
process.on('uncaughtException', (error) => {
  mainLog.error('主进程未捕获异常', error)
})
process.on('unhandledRejection', (reason) => {
  mainLog.error('主进程未处理的 Promise 拒绝', reason instanceof Error ? reason : String(reason))
})

/**
 * 单实例锁：桌面应用多开会造成 SQLite 写冲突与浏览器进程泄漏。
 */
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => focusExistingWindow())

  app.whenReady().then(async () => {
    try {
      bootMark('主进程就绪')
      const settings = getSettings()

      initDatabase(settings.workspaceDir)
      runService.init()
      runService.reconcileOrphans()

      // 日志保留策略：按天数 + 条数清理增长最快的两张表
      const removed = runDao.prune(settings.logRetentionDays, settings.logRetentionCount)
      if (removed > 0) mainLog.info(`按保留策略清理了 ${removed} 条运行记录`)

      // 生产环境收紧 CSP（开发环境需要 Vite HMR 的 ws 连接）
      if (!process.env.ELECTRON_RENDERER_URL) {
        session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
          callback({
            responseHeaders: {
              ...details.responseHeaders,
              'Content-Security-Policy': [
                "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; worker-src 'self' blob:; connect-src 'self'"
              ]
            }
          })
        })
      }

      registerAllIpc()
      // 调度器在窗口创建前启动：计划到点的项目不必等用户打开界面
      schedulerService.start()
      // 开了轮询的 API 数据源随应用启动拉起（运行时直接吃缓存）
      startDataSourcePolling()
      createMainWindow()

      app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createMainWindow()
      })

      mainLog.info('应用启动完成', {
        electron: process.versions.electron,
        node: process.versions.node,
        workspace: settings.workspaceDir
      })
    } catch (error) {
      mainLog.error('启动失败', error)
      app.quit()
    }
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  let shuttingDown = false
  app.on('before-quit', (event) => {
    if (shuttingDown) return
    shuttingDown = true
    event.preventDefault()
    schedulerService.stop()
    void runService
      .shutdown()
      .catch((error) => mainLog.error('运行服务关闭失败', error))
      .then(() => browserPool.closeAll())
      .catch((error) => mainLog.error('浏览器会话回收失败', error))
      .finally(() => {
        closeDatabase()
        app.quit()
      })
  })
}
