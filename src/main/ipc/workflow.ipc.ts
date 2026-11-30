import { writeFile } from 'node:fs/promises'
import { BrowserWindow, dialog } from 'electron'
import { CH, EVENT_CH } from '@shared/channels'
import {
  zCreateWorkflow,
  zIdPayload,
  zUpdateWorkflow,
  zWorkflowArchive,
  zWorkflowSaveGraph
} from '@shared/schemas'
import { handle } from './handle'
import { workflowService } from '../services/workflow.service'

function broadcastWorkflowChange(id: string, reason: 'created' | 'updated' | 'removed'): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(EVENT_CH.workflowChanged, { id, reason })
  }
}

export function registerWorkflowIpc(): void {
  handle(
    CH.workflow.list,
    (payload) =>
      workflowService.list({
        includeArchived: payload?.includeArchived,
        type: payload?.type
      })
  )
  handle(CH.workflow.get, ({ id }) => workflowService.get(id), zIdPayload)

  handle(
    CH.workflow.create,
    (payload) => {
      const created = workflowService.create(payload)
      broadcastWorkflowChange(created.id, 'created')
      return created
    },
    zCreateWorkflow
  )

  handle(
    CH.workflow.update,
    async (payload) => {
      const next = await workflowService.update(payload)
      broadcastWorkflowChange(next.id, 'updated')
      return next
    },
    zUpdateWorkflow
  )

  handle(
    CH.workflow.saveGraph,
    ({ id, graph }) => {
      const next = workflowService.saveGraph(id, graph)
      broadcastWorkflowChange(id, 'updated')
      return next
    },
    zWorkflowSaveGraph
  )

  handle(
    CH.workflow.duplicate,
    ({ id }) => {
      const copy = workflowService.duplicate(id)
      broadcastWorkflowChange(copy.id, 'created')
      return copy
    },
    zIdPayload
  )

  handle(
    CH.workflow.archive,
    ({ id, archived }) => {
      const next = workflowService.archive(id, archived)
      broadcastWorkflowChange(id, 'updated')
      return next
    },
    zWorkflowArchive
  )

  handle(CH.workflow.remove, ({ id }) => {
    const result = workflowService.remove(id)
    if (result.removed) broadcastWorkflowChange(id, 'removed')
    return result
  }, zIdPayload)

  handle(CH.workflow.publish, ({ id }) => workflowService.publish(id), zIdPayload)
  handle(CH.workflow.versions, ({ id }) => workflowService.versions(id), zIdPayload)

  /**
   * M4.8「导出为脚本」：把节点图翻译出的 Playwright 源码另存为 .ts 文件。
   * 渲染层此前只有「复制全文」，导出到文件才算真正闭环（也是验收 #1 的可交付物）。
   */
  handle(
    CH.workflow.exportScript,
    async ({ id }) => {
      const workflow = workflowService.get(id)
      if (!workflow) throw new Error('工作流不存在')
      const { code } = workflowService.previewScript(id)
      const safeName = (workflow.name || 'workflow').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_') // eslint-disable-line no-control-regex -- 剔除控制字符防止非法文件名
      const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? null
      const options = {
        title: '导出 Playwright 脚本',
        defaultPath: `${safeName}.spec.ts`,
        filters: [{ name: 'TypeScript', extensions: ['ts'] }]
      }
      const result = win
        ? await dialog.showSaveDialog(win, options)
        : await dialog.showSaveDialog(options)
      if (result.canceled || !result.filePath) return null
      await writeFile(result.filePath, code, 'utf8')
      return result.filePath
    },
    zIdPayload
  )

  // 项目相关路由见 project.ipc.ts（M6 独立成域）
}
