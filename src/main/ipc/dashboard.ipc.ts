import { BrowserWindow, dialog } from 'electron'
import { CH } from '@shared/channels'
import {
  zDashboardCreate,
  zDashboardUpdate,
  zBoardQueryRequest,
  zDashboardExportPng,
  zIdPayload
} from '@shared/schemas'
import { handle } from './handle'
import {
  createDashboard,
  listDashboards,
  removeDashboard,
  runBoardQuery,
  updateDashboard
} from '../services/dashboard.service'

/** 文件名安全化：剔除文件系统非法字符（与 workflow.ipc exportScript 同款） */
function safeFileName(name: string): string {
  return (name || 'board').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
}

/** M8 数据看板 IPC */
export function registerDashboardIpc(): void {
  handle(CH.dashboard.list, () => listDashboards())
  handle(CH.dashboard.create, (payload) => createDashboard(payload), zDashboardCreate)
  handle(CH.dashboard.update, (payload) => updateDashboard(payload), zDashboardUpdate)
  handle(CH.dashboard.remove, ({ id }) => removeDashboard(id), zIdPayload)
  handle(CH.dashboard.runQuery, (payload) => runBoardQuery(payload), zBoardQueryRequest)

  // 整板截图导出：对当前主窗口 capturePage 存 PNG。截图的是「用户此刻看到的窗口」，
  // 渲染层负责在调用前切到展示态/滚动到位，主进程只负责截与存。
  handle(CH.dashboard.exportPng, async ({ name }: { name: string }) => {
    const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? null
    if (!win) return null
    const image = win.webContents.isCrashed() ? null : await win.webContents.capturePage()
    if (!image || image.isEmpty()) return null
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
    const options = {
      title: '导出看板图片',
      defaultPath: `${safeFileName(name)}-${stamp}.png`,
      filters: [{ name: 'PNG', extensions: ['png'] }]
    }
    const result = await dialog.showSaveDialog(win, options)
    if (result.canceled || !result.filePath) return null
    const { writeFile } = await import('node:fs/promises')
    await writeFile(result.filePath, image.toPNG())
    return result.filePath
  }, zDashboardExportPng)
}
