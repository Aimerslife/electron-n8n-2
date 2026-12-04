/**
 * 项目编排（M6）IPC 路由。
 * 从 workflow.ipc.ts 拆出来：工作流与项目是两套生命周期（前者是「可复用单元」，后者是「可调度运行单元」），
 * 路由按域对齐后，找代码不用再猜。
 */
import { CH } from '@shared/channels'
import {
  zArmSchedulePayload,
  zIdPayload,
  zProjectCreate,
  zProjectSaveCanvas,
  zProjectUpdate,
  zSchedulePreview
} from '@shared/schemas'
import { zProjectExport } from '@shared/project-bundle'
import { z } from 'zod'
import { BrowserWindow, dialog } from 'electron'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { handle } from './handle'
import { getSettings } from '../services/config.service'
import { projectDao } from '../store/dao/project.dao'
import { projectService } from '../services/project.service'
import { schedulerService } from '../services/scheduler.service'
import {
  bundleToMarkdown,
  buildProjectBundle,
  exportDefaultName,
  importProjectContent
} from '../services/project-bundle.service'

const zProjectImport = z.object({ sourcePath: z.string().min(1).optional() })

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
      const prev = projectDao.get(id)
      const next = projectDao.update(id, patch)
      if (!next) throw new Error('项目不存在')
      // 撤掉定时配置（改回手动触发 / 清空 cron 表达式）= 停用调度 → 熄灭开关：
      // 重新配上 cron 也不会自动恢复定时，需再次显式启用
      const scheduleStopped =
        (patch.triggerType !== undefined && patch.triggerType !== 'cron') ||
        (patch.cronExpr !== undefined && !patch.cronExpr?.trim())
      if (prev?.scheduleArmed === true && scheduleStopped) {
        projectDao.setSchedule(id, { scheduleArmed: false })
      }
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

  handle(CH.project.saveCanvas, ({ id, canvas }) => {
    const next = projectService.saveCanvas(id, canvas)
    // 画布改动让已发布项目退回草稿 → 调度门槛不满足，必须同步调度计划清掉
    // nextRunAt（否则残留的旧计划会被 tick 当成到期继续跑）；排期点亮保留挂起
    schedulerService.syncProject(id)
    return next
  }, zProjectSaveCanvas)

  handle(CH.project.validate, ({ id }) => projectService.validate(id), zIdPayload)

  handle(
    CH.project.publish,
    ({ id }) => {
      const published = projectService.publish(id)
      // 发布同步调度计划：排期已启用（armed）且满足 cron+发布门槛时重算 nextRunAt；
      // 未启用排期的项目 sync 后 nextRunAt 仍为 null，不会被调度器触发
      schedulerService.syncProject(id)
      return published
    },
    zIdPayload
  )

  // 启用/停用自动调度：排期显式开关（检查器「按计划自动运行」/ 排期图「停止自动运行」）。
  // 排期语义：定义了 cron ≠ 自动运行，必须显式启用才会被调度器触发；
  // 停止运行中的正式实例也会熄灭（run.service stop()），手动运行不改变调度状态。
  handle(
    CH.project.armSchedule,
    ({ id, armed }) => {
      const project = projectDao.get(id)
      if (!project) throw new Error('项目不存在')
      projectDao.setSchedule(id, { scheduleArmed: armed })
      schedulerService.syncProject(id)
      return projectDao.get(id) ?? project
    },
    zArmSchedulePayload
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
      // 直传 targetPath 时只接受工作空间 / 下载目录内的路径 ——
      // 这是渲染层可达的通道，不设闸就是任意文件写入原语；
      // 对话框返回的 filePath 由用户主动选择，天然可信，与 import 的处理一致
      if (targetPathPayload) {
        const settings = getSettings()
        const target = resolve(targetPath)
        const roots = [settings.workspaceDir, settings.downloadDir].map((dir) => resolve(dir))
        if (!roots.some((root) => target === root || target.startsWith(root + sep))) {
          throw new Error('导出路径必须在工作空间或下载目录内')
        }
      }
      const content =
        format === 'json' ? JSON.stringify(bundle, null, 2) : bundleToMarkdown(bundle)
      const target = resolve(targetPath)
      writeFileSync(target, content, 'utf-8')
      targetPath = target
      return { path: targetPath, format }
    },
    zProjectExport
  )

  // 导入：文件对话框（或 sourcePath 直传）→ JSON 走全量重建，纯 Markdown 走骨架生成
  handle(
    CH.project.import,
    async ({ sourcePath }) => {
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
      } else {
        // 直传路径（自动化 / CLI 场景）必须限制在工作空间 / 下载目录内，
        // 否则这个通道就是渲染层的任意文件读取原语；对话框路径由用户主动选择，天然可信
        const settings = getSettings()
        const target = resolve(file)
        const roots = [settings.workspaceDir, settings.downloadDir].map((dir) => resolve(dir))
        if (!roots.some((root) => target === root || target.startsWith(root + sep))) {
          throw new Error('导入路径必须在工作空间或下载目录内')
        }
      }
      if (!/\.(json|md|markdown)$/i.test(file)) throw new Error('只支持导入 json / md 文件')
      const imported = importProjectContent(readFileSync(file, 'utf-8'), file.split(/[\\/]/).pop() ?? file)
      // 导入的项目可能带 cron 触发配置：同步一次调度计划
      schedulerService.syncProject(imported.projectId)
      return imported
    },
    zProjectImport
  )

  // cron 表达式预览：可视化生成器据此展示「接下来 N 次触发时间」
  handle(
    CH.schedule.preview,
    ({ expr, tz, count }) => schedulerService.preview(expr, tz ?? null, count ?? 3),
    zSchedulePreview
  )
}
