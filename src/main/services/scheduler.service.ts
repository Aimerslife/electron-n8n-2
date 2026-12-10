/**
 * 项目调度器 —— cron 项目的「到点自动运行」（验收 #4）。
 *
 * 三条边界（桌面应用不是守护服务，见文档 R6）：
 *  1. 只在应用运行期间调度。启动时做一次「错过调度」检查并**提示**，不补跑 ——
 *     开机瞬间补跑一堆定时任务只会把机器打满，用户真正需要的是知道「错过了什么」。
 *  2. 同一项目同时只允许一个运行实例：重复触发会让同一个项目的浏览器配额翻倍。
 *  3. 全局并发受设置里的「最大并发工作流数」约束：满了就把这次计划**延后到下一个 tick**，
 *     而不是丢弃触发（next_run_at 保持不动，tick 会再检查一次）。
 */
/**
 * 必须用具名导入：cron-parser 的类型声明里有 default 导出，但 ESM 运行时拿到的是
 * 命名空间对象（`default.parse` 为 undefined）—— 类型检查过得去，运行时静默失效。
 * 踩过一次：表达式解析永远失败，调度器看起来「配置成功」却永不触发。
 */
import { CronExpressionParser, type CronExpression } from 'cron-parser'
import type { Project, ScheduleNotice, SchedulePreview } from '@shared/types'
import { EVENT_CH } from '@shared/channels'
import { projectDao, type ProjectScheduleMeta } from '../store/dao/project.dao'
import { runService } from './run.service'
import { syncReportDocSchedules, tickScheduledReportDocs } from './reportdoc.service'
import { tickBoardAlerts } from './board-alert.service'
import { tickBoardSnapshots } from './board-snapshot.service'
import { getSettings } from './config.service'
import { mainLog } from '../utils/logger'
import { nowIso } from '../utils/id'
import { broadcastToWindows } from '../utils/ipc-broadcast'

const TICK_MS = 15_000
/** 全局兜底最小间隔：吸收时钟抖动与重复 tick；项目可配更大的「触发频率限制」 */
const MIN_GAP_MS = 10_000

let timer: NodeJS.Timeout | null = null
/** 首次检查的延时定时器：退出时若不清掉，可能在数据库已关闭后仍执行 tick() */
let firstCheckTimer: NodeJS.Timeout | null = null
let ticking = false
/** 本次应用会话里已提示过的项目，避免反复弹同一条 */
const notified = new Set<string>()

function broadcastNotice(notice: ScheduleNotice): void {
  broadcastToWindows(EVENT_CH.scheduleNotice, notice)
}

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

/** 本地可读时间（提示文案用，不要给用户看 ISO 串） */
function formatLocal(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`
}

function parseAt(expr: string, tz: string | null, from: Date): CronExpression | null {
  const trimmed = expr.trim()
  if (!trimmed) return null
  try {
    return CronExpressionParser.parse(trimmed, tz ? { currentDate: from, tz } : { currentDate: from })
  } catch {
    return null
  }
}

/** 下一个触发时间点（表达式非法或没有下一次时为 null） */
export function nextOccurrence(expr: string, tz: string | null, from = new Date()): Date | null {
  const parser = parseAt(expr, tz, from)
  if (!parser) return null
  try {
    return parser.next().toDate()
  } catch {
    return null
  }
}

/** 上一个触发时间点（用于错过调度检查） */
export function previousOccurrence(expr: string, tz: string | null, from = new Date()): Date | null {
  const parser = parseAt(expr, tz, from)
  if (!parser) return null
  try {
    return parser.prev().toDate()
  } catch {
    return null
  }
}

/** 表达式预览：可视化生成器展示「接下来 N 次」 */
export function previewSchedule(expr: string, tz: string | null, count: number): SchedulePreview {
  const parser = parseAt(expr, tz, new Date())
  if (!parser) {
    return { valid: false, error: '表达式无法解析：请使用标准 5 段 cron（分 时 日 月 周）', times: [] }
  }
  const times: string[] = []
  for (let index = 0; index < count; index += 1) {
    try {
      // 用 toDate().toISOString()：CronDate.toISOString() 的类型是 string | null
      times.push(parser.next().toDate().toISOString())
    } catch {
      break
    }
  }
  if (!times.length) return { valid: false, error: '该表达式不会产生任何触发时间点', times: [] }
  return { valid: true, error: null, times }
}

/**
 * 项目是否具备被调度的条件：cron 触发 + 已发布 + 表达式有效 + 已点亮。
 * 「已点亮」= 用户在面板上点击过一次正式运行 —— 纯待命的已发布项目
 * 即使配置了 cron 也不会被调度器触发，避免「没运行过就开始自动执行」。
 * 参数收窄为字段投影：调用方（tick/checkMissed）传轻量行即可，无需完整 Project。
 */
function isSchedulable(
  project: Pick<Project, 'triggerType' | 'status' | 'scheduleArmed' | 'cronExpr'>
): boolean {
  return (
    project.triggerType === 'cron' &&
    project.status === 'published' &&
    project.scheduleArmed === true &&
    !!project.cronExpr?.trim()
  )
}

/** 重新计算某个项目的下次运行时间（项目增删改、发布、运行结束后调用） */
export function syncProject(id: string): void {
  const project = projectDao.get(id)
  if (!project) return
  const next = isSchedulable(project) ? nextOccurrence(project.cronExpr ?? '', project.timezone) : null
  const nextIso = next ? next.toISOString() : null
  if (project.nextRunAt === nextIso) return
  projectDao.setSchedule(id, { nextRunAt: nextIso })
}

function syncAll(): void {
  for (const { id } of projectDao.listScheduleFields()) syncProject(id)
}

/**
 * 启动时的错过调度检查：只提示一次，不补跑。
 * 判据：上一个计划时间点晚于「最近一次按计划触发时间」→ 那一次确实没跑成。
 */
function checkMissed(): void {
  const now = new Date()
  for (const project of projectDao.listScheduleFields()) {
    if (!isSchedulable(project)) continue
    if (notified.has(project.id)) continue

    const previous = previousOccurrence(project.cronExpr ?? '', project.timezone, now)
    if (!previous) continue
    const last = project.lastRunAt ? new Date(project.lastRunAt) : null
    if (last && last.getTime() >= previous.getTime()) continue
    // 那个时间点项目还没按现在这套配置排期（例如刚发布/刚改表达式）→ 不算错过
    if (previous.getTime() < new Date(project.updatedAt).getTime()) continue

    notified.add(project.id)
    mainLog.warn('检测到错过调度', { project: project.name, missedAt: previous.toISOString() })
    broadcastNotice({
      projectId: project.id,
      projectName: project.name,
      level: 'warn',
      message: `应用未运行期间错过了 ${formatLocal(previous)} 的计划运行（桌面端不会自动补跑）`,
      ts: nowIso()
    })
  }
}

/** 把计划推进到下一个时间点 */
function advance(project: ProjectScheduleMeta, reason: string | null): void {
  const next = nextOccurrence(project.cronExpr ?? '', project.timezone)
  projectDao.setSchedule(project.id, { nextRunAt: next ? next.toISOString() : null })
  if (reason) mainLog.warn(reason, { project: project.name })
}

async function tick(): Promise<void> {
  if (ticking) return
  ticking = true
  try {
    const now = Date.now()
    const active = runService.instances()
    let activeCount = active.length
    const maxConcurrent = Math.max(1, getSettings().maxConcurrentRuns)

    for (const project of projectDao.listScheduleFields()) {
      if (!isSchedulable(project) || !project.nextRunAt) continue
      const due = new Date(project.nextRunAt).getTime()
      if (!Number.isFinite(due) || due > now) continue

      // 互斥：本项目已在运行 → 跳过本次并推进计划
      if (active.some((item) => item.projectId === project.id)) {
        if (!notified.has(`busy:${project.id}`)) {
          notified.add(`busy:${project.id}`)
          broadcastNotice({
            projectId: project.id,
            projectName: project.name,
            level: 'info',
            message: '上一轮运行还没结束，本次计划已跳过',
            ts: nowIso()
          })
        }
        advance(project, '同一项目上一轮仍在运行，跳过本次计划')
        continue
      }

      // 全局并发上限：延后到下一个 tick（计划时间保持不动）
      if (activeCount >= maxConcurrent) {
        mainLog.info('并发已满，计划运行延后', {
          project: project.name,
          running: activeCount,
          max: maxConcurrent
        })
        continue
      }

      // 最小间隔：全局防抖（时钟抖动/重复 tick）与项目级「触发频率限制」取大
      const minGap = Math.max(MIN_GAP_MS, project.minIntervalMs ?? 0)
      if (project.lastRunAt && now - new Date(project.lastRunAt).getTime() < minGap) {
        advance(project, `与上次触发间隔不足 ${Math.round(minGap / 1000)}s，跳过本次计划`)
        continue
      }

      const scheduledAt = project.nextRunAt
      const next = nextOccurrence(project.cronExpr ?? '', project.timezone)
      try {
        const { runId } = runService.start({ projectId: project.id, trigger: 'cron' })
        projectDao.setSchedule(project.id, {
          lastRunAt: nowIso(),
          nextRunAt: next ? next.toISOString() : null
        })
        activeCount += 1
        notified.delete(`busy:${project.id}`)
        mainLog.info('计划运行已触发', {
          project: project.name,
          runId,
          scheduledAt,
          nextRunAt: next ? next.toISOString() : null
        })
      } catch (error) {
        // 画布校验不过、被删空等：仍然推进计划，避免每个 tick 都在同一个坑上撞
        projectDao.setSchedule(project.id, {
          lastRunAt: nowIso(),
          nextRunAt: next ? next.toISOString() : null
        })
        mainLog.error('计划运行启动失败', error)
        broadcastNotice({
          projectId: project.id,
          projectName: project.name,
          level: 'warn',
          message: `计划运行未能启动：${error instanceof Error ? error.message : String(error)}`,
          ts: nowIso()
        })
      }
    }
  } finally {
    ticking = false
  }
}

/** 叙事报告调度走同一 tick 节拍：到点 armed 文档串行生成推送（内部自防重入） */
async function tickReports(): Promise<void> {
  try {
    await tickScheduledReportDocs()
  } catch (error) {
    mainLog.warn('叙事报告调度 tick 失败', error instanceof Error ? error.message : String(error))
  }
}

/** 看板数据告警走同一 tick 节拍：各规则按 intervalSec 排期，未到点零成本跳过（内部自防抖） */
async function tickAlerts(): Promise<void> {
  try {
    await tickBoardAlerts()
  } catch (error) {
    mainLog.warn('看板告警 tick 失败', error instanceof Error ? error.message : String(error))
  }
}

/** 看板定时快照走同一 tick 节拍：各看板按 snapshot.cronExpr 排期（内存 nextAt），到点推飞书 */
async function tickSnapshots(): Promise<void> {
  try {
    await tickBoardSnapshots()
  } catch (error) {
    mainLog.warn('看板快照 tick 失败', error instanceof Error ? error.message : String(error))
  }
}

export const schedulerService = {
  start(): void {
    if (timer) return
    syncAll()
    syncReportDocSchedules()
    timer = setInterval(() => {
      void tick()
      void tickReports()
      void tickAlerts()
      void tickSnapshots()
    }, TICK_MS)
    /**
     * 首次检查延后 3s：一是让「已到点」的计划立刻补一次，不必等第一个 tick；
     * 二是错过调度的提示必须等渲染层订阅好事件之后才发，否则提示会掉在空处。
     */
    firstCheckTimer = setTimeout(() => {
      firstCheckTimer = null
      checkMissed()
      void tick()
      void tickReports()
      void tickAlerts()
      void tickSnapshots()
    }, 3000)
    mainLog.info('调度器已启动', { tickMs: TICK_MS })
  },

  stop(): void {
    if (timer) {
      clearInterval(timer)
      timer = null
    }
    if (firstCheckTimer) {
      clearTimeout(firstCheckTimer)
      firstCheckTimer = null
    }
    mainLog.info('调度器已停止')
  },

  syncProject,
  syncAll,
  preview: previewSchedule,
  nextOccurrence
}
