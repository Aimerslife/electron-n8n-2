/**
 * 主进程 → 渲染层的事件广播（全窗口、忽略已销毁窗口）。
 *
 * run.service / playwright/pool / ai-workflow.service / scheduler.service
 * 原本各自复制一份同款实现（2026-12-03 收敛）；新的事件源直接用它，
 * 不再抄第四份。
 */
import { BrowserWindow } from 'electron'

export function broadcastToWindows(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, payload)
  }
}
