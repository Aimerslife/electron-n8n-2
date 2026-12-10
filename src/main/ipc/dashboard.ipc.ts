import { BrowserWindow, dialog } from 'electron'
import { CH } from '@shared/channels'
import {
  zDashboardCreate,
  zDashboardUpdate,
  zBoardQueryRequest,
  zDashboardExportWidgetPng,
  zDashboardWorkflowOutput,
  zDashboardAsk,
  zDashboardSnapshotTest,
  zDashboardGenerate,
  zBoardAiPlan,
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
import { testBoardAlert } from '../services/board-alert.service'
import { askBoard } from '../services/board-ask.service'
import { testBoardSnapshot } from '../services/board-snapshot.service'
import { generateBoardFromSource } from '../services/board-generate.service'
import { planBoardByAi } from '../services/board-builder.service'
import { runDao } from '../store/dao/run.dao'
import { dashboardDao } from '../store/dao/dashboard.dao'

/** 文件名安全化：剔除文件系统非法字符（与 workflow.ipc exportScript 同款） */
function safeFileName(name: string): string {
  return (name || 'board').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_') // eslint-disable-line no-control-regex -- 剔除控制字符防止非法文件名
}

/** M8 数据看板 IPC */
export function registerDashboardIpc(): void {
  handle(CH.dashboard.list, () => listDashboards())
  handle(CH.dashboard.create, (payload) => createDashboard(payload), zDashboardCreate)
  handle(CH.dashboard.update, (payload) => updateDashboard(payload), zDashboardUpdate)
  handle(CH.dashboard.remove, ({ id }) => removeDashboard(id), zIdPayload)
  handle(CH.dashboard.runQuery, (payload) => runBoardQuery(payload), zBoardQueryRequest)

  // 单卡截图导出：渲染层先把卡片滚进可视区并量出它在窗口内的矩形，主进程按矩形裁剪
  // capturePage 存 PNG。截的是「这张卡片此刻真实渲染的像素」（图表 canvas / 表格 / 图片
  // 全原样），既不重建 DOM 也不依赖任何 DOM→canvas 库。
  handle(CH.dashboard.exportWidgetPng, async ({ name, rect }) => {
    const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? null
    if (!win) return null
    // 网页缩放不为 1 时 CSS px ≠ DIP（capturePage 收的是 DIP）；默认缩放 1 时两者相同
    const zoom = win.webContents.getZoomFactor() || 1
    const [contentWidth, contentHeight] = win.getContentSize()
    const x = Math.max(0, Math.floor(rect.x * zoom))
    const y = Math.max(0, Math.floor(rect.y * zoom))
    const width = Math.min(Math.ceil(rect.width * zoom), contentWidth - x)
    const height = Math.min(Math.ceil(rect.height * zoom), contentHeight - y)
    if (width < 2 || height < 2) throw new Error('卡片当前不可见，无法导出图片')
    const image = win.webContents.isCrashed()
      ? null
      : await win.webContents.capturePage({ x, y, width, height })
    if (!image || image.isEmpty()) return null
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
    const options = {
      title: '导出卡片图片',
      defaultPath: `${safeFileName(name)}-${stamp}.png`,
      filters: [{ name: 'PNG', extensions: ['png'] }]
    }
    const result = await dialog.showSaveDialog(win, options)
    if (result.canceled || !result.filePath) return null
    const { writeFile } = await import('node:fs/promises')
    await writeFile(result.filePath, image.toPNG())
    return result.filePath
  }, zDashboardExportWidgetPng)

  // 告警测试：立即按规则取数评估并推送（飞书 + 桌面 toast），验证配置连通性。
  // 卡片从当前落库看板里按 widgetId 找（测试的规则可能尚未保存，但卡片必然已存在）。
  handle(
    CH.dashboard.alertTest,
    async ({ alert }: { alert: import('@shared/types').BoardAlert }) => {
      const boardRow = dashboardDao.list().find((b) => {
        try {
          const layout = JSON.parse(b.layoutJson) as { widgets?: Array<{ id: string }> }
          return layout.widgets?.some((w) => w.id === alert.widgetId) ?? false
        } catch {
          return false
        }
      })
      if (!boardRow) throw new Error('找不到规则绑定的卡片（卡片需先保存落库）')
      const layout = JSON.parse(boardRow.layoutJson) as import('@shared/types').DashboardLayout
      const widget = layout.widgets?.find((w) => w.id === alert.widgetId)
      if (!widget) throw new Error('找不到规则绑定的卡片')
      return testBoardAlert(alert, widget, boardRow.name)
    }
  )

  // 工作流数据集：查某工作流最近一次成功运行的节点输出清单（卡片配置里选节点用）。
  // 预览串截到 140 字符，只为「这个节点输出长什么样」的辨认，不是完整数据。
  handle(CH.dashboard.workflowOutput, ({ workflowId }: { workflowId: string }) => {
    const run = runDao.query({ status: 'success', workflowId, limit: 1, offset: 0 }).items[0]
    if (!run) return null
    const outputs = (run.context?.nodeOutputs ?? {}) as Record<string, unknown>
    return {
      runId: run.id,
      endedAt: run.endedAt ?? '',
      nodes: Object.entries(outputs).map(([key, value]) => ({
        key,
        preview: JSON.stringify(value)?.slice(0, 140) ?? ''
      }))
    }
  }, zDashboardWorkflowOutput)

  // 看板问数：主进程取全部数据卡当前结果 + AI 回答（数据不出应用，密钥不出主进程）
  handle(CH.dashboard.ask, ({ boardId, question }: { boardId: string; question: string }) => {
    return askBoard(boardId, question)
  }, zDashboardAsk)

  // 快照测试：按落库配置立即取数推一次飞书（不碰排期状态，先测通再启用）
  handle(CH.dashboard.snapshotTest, ({ boardId }: { boardId: string }) => {
    return testBoardSnapshot(boardId)
  }, zDashboardSnapshotTest)

  // 一键生成看板：主进程完成列型分析与布局生成（可能调 AI），渲染层拿 layout 走既有 create 落库
  handle(CH.dashboard.generate, ({ sourceId }: { sourceId: string }) => {
    return generateBoardFromSource(sourceId)
  }, zDashboardGenerate)

  // AI 搭板：对话式变更计划（主进程 AI 出方案并物化校验，渲染层预览后应用到 draft）
  handle(CH.dashboard.aiPlan, (payload) => planBoardByAi(payload), zBoardAiPlan)
}
