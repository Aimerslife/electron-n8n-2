/**
 * 项目编排（M6）IPC 路由。
 * 从 workflow.ipc.ts 拆出来：工作流与项目是两套生命周期（前者是「可复用单元」，后者是「可调度运行单元」），
 * 路由按域对齐后，找代码不用再猜。
 */
import { CH } from '@shared/channels'
import {
  zIdPayload,
  zProjectCreate,
  zProjectSaveCanvas,
  zProjectUpdate,
  zSchedulePreview
} from '@shared/schemas'
import { zProjectExport } from '@shared/project-bundle'
import { BrowserWindow, dialog } from 'electron'
import { readFileSync, writeFileSync } from 'node:fs'
import { handle } from './handle'
import { projectDao } from '../store/dao/project.dao'
import { projectService } from '../services/project.service'
import { schedulerService } from '../services/scheduler.service'
import {
  bundleToMarkdown,
  buildProjectBundle,
  exportDefaultName,
  importProjectContent
} from '../services/project-bundle.service'

export function registerProjectIpc(): void {
  handle(CH.project.list, () => projectDao.all())
  handle(CH.project.get, ({ id }) => projectDao.get(id), zIdPayload)

  handle(
    CH.project.create,
    ({ name, description }) => {
      const created = projectDao.create(name, description)
      schedulerService.syncProject(created.id)
      return created
    },
    zProjectCreate
  )

  handle(
    CH.project.update,
    ({ id, ...patch }) => {
      const next = projectDao.update(id, patch)
      if (!next) throw new Error('项目不存在')
      // 触发方式 / cron 表达式 / 状态任一变化都会影响「下次计划时间」；
      // 同步后回读一次 —— 否则响应里的 nextRunAt 是同步前的旧值，界面会显示「未排期」
      schedulerService.syncProject(id)
      return projectDao.get(id) ?? next
    },
    zProjectUpdate
  )

  handle(
    CH.project.remove,
    ({ id }) => {
      projectDao.remove(id)
      schedulerService.syncAll()
    },
    zIdPayload
  )

  handle(
    CH.project.saveCanvas,
    ({ id, canvas }) => {
      const next = projectService.saveCanvas(id, canvas)
      // 已发布项目的画布一旦改动会退回草稿 → 必须同步调度计划（否则会继续按老计划跑）
      schedulerService.syncProject(id)
      return next
    },
    zProjectSaveCanvas
  )

  handle(CH.project.validate, ({ id }) => projectService.validate(id), zIdPayload)

  handle(
    CH.project.publish,
    ({ id }) => {
      const published = projectService.publish(id)
      // 发布是进入调度队列的唯一入口
      schedulerService.syncProject(id)
      return published
    },
    zIdPayload
  )

  handle(
    CH.project.duplicate,
    ({ id }) => {
      const created = projectService.duplicate(id)
      // 副本沿用 triggerType（可能带 cron）：sync 一次，未启用调度时不会真的进队列
      schedulerService.syncProject(created.id)
      return created
    },
    zIdPayload
  )

  // 导出：组装 bundle → 另存为 JSON（全量保真）或 Markdown（文档 + 内嵌数据块）
  handle(
    CH.project.export,
    async ({ id, format, targetPath: targetPathPayload }) => {
      const project = projectDao.get(id)
      if (!project) throw new Error('项目不存在')
      const bundle = buildProjectBundle(id)
      let targetPath = targetPathPayload
      if (!targetPath) {
        const window = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? null
        const result = await dialog.showSaveDialog(window, {
          title: '导出项目',
          defaultPath: exportDefaultName(project.name, format),
          filters:
            format === 'json'
              ? [{ name: 'FlowPilot 项目', extensions: ['json'] }]
              : [{ name: 'FlowPilot 文档', extensions: ['md'] }]
        })
        if (result.canceled || !result.filePath) return null
        targetPath = result.filePath
      }
      const content =
        format === 'json' ? JSON.stringify(bundle, null, 2) : bundleToMarkdown(bundle)
      writeFileSync(targetPath, content, 'utf-8')
      return { path: targetPath, format }
    },
    zProjectExport
  )

  // 导入：文件对话框（或 sourcePath 直传）→ JSON 走全量重建，纯 Markdown 走骨架生成
  handle(CH.project.import, async ({ sourcePath }) => {
    let file = sourcePath
    if (!file) {
      const window = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? null
      const result = await dialog.showOpenDialog(window, {
        title: '导入项目',
        filters: [{ name: 'FlowPilot 项目', extensions: ['json', 'md', 'markdown'] }],
        properties: ['openFile']
      })
      if (result.canceled || !result.filePaths[0]) return null
      file = result.filePaths[0]
    }
    const imported = importProjectContent(readFileSync(file, 'utf-8'), file.split(/[\\/]/).pop() ?? file)
    // 导入的项目可能带 cron 触发配置：同步一次调度计划
    schedulerService.syncProject(imported.projectId)
    return imported
  })

  // cron 表达式预览：可视化生成器据此展示「接下来 N 次触发时间」
  handle(
    CH.schedule.preview,
    ({ expr, tz, count }) => schedulerService.preview(expr, tz ?? null, count ?? 3),
    zSchedulePreview
  )
}
