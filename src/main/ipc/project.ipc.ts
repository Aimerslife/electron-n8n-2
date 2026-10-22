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
import { handle } from './handle'
import { projectDao } from '../store/dao/project.dao'
import { projectService } from '../services/project.service'
import { schedulerService } from '../services/scheduler.service'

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

  // cron 表达式预览：可视化生成器据此展示「接下来 N 次触发时间」
  handle(
    CH.schedule.preview,
    ({ expr, tz, count }) => schedulerService.preview(expr, tz ?? null, count ?? 3),
    zSchedulePreview
  )
}
