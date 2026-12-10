import type { Project, RunInstance } from '@shared/types'

/**
 * 项目运行态 —— 空间面板与运行面板共用的唯一判定口径。
 *
 * 背景：两个页面此前各写一套「运行中」判定（空间面板把排期也算运行、运行面板
 * 只认实例，暂停 / 排期 / 待命的措辞也各不相同），同一个项目会在两个页面显示成
 * 不同状态，且刷新数据也无法对齐 —— 差异来自定义而不是数据。
 *
 * 优先级（从高到低）：
 *  1. 有正式（非测试）活动实例 → running / queued / paused；
 *  2. 未发布 → draft（草稿项目即使保留 armed 也只是「发布后恢复排期」的挂起标记，
 *     调度器 isSchedulable 要求 published，不能显示成运行中 / 排期中）；
 *  3. 已发布 + 定时 + 排期启用 → scheduled（用户口径的「运行中」，会按 cron 自动跑）；
 *  4. 已发布但未启用排期 → standby（待命，点击才跑）。
 */
export type ProjectRunState = 'running' | 'paused' | 'scheduled' | 'standby' | 'draft'

/** 项目是否具备自动调度条件（与主进程 scheduler.service 的 isSchedulable 同口径） */
export function isProjectScheduled(project: Project): boolean {
  return (
    project.status === 'published' &&
    project.triggerType === 'cron' &&
    project.scheduleArmed === true &&
    !!project.cronExpr?.trim()
  )
}

export function resolveProjectRunState(
  project: Project,
  instances: readonly RunInstance[]
): ProjectRunState {
  const active = instances.find(
    (instance) =>
      instance.projectId === project.id &&
      !instance.isTest &&
      (instance.status === 'running' ||
        instance.status === 'queued' ||
        instance.status === 'paused')
  )
  if (active) return active.status === 'paused' ? 'paused' : 'running'
  if (project.status !== 'published') return 'draft'
  return isProjectScheduled(project) ? 'scheduled' : 'standby'
}
