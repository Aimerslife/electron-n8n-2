import type {
  Project,
  ProjectCanvas,
  ProjectFailurePolicy,
  ProjectResourceQuota,
  ProjectRetryPolicy,
  TriggerType
} from '@shared/types'
import { normalizePopupPolicy } from '@shared/popup'
import { getDb } from '../db'
import { newId, nowIso } from '../../utils/id'

interface ProjectRow {
  id: string
  name: string
  description: string | null
  canvas_json: string | null
  trigger_type: string
  cron_expr: string | null
  timezone: string | null
  resource_json: string | null
  retry_json: string | null
  failure_policy: string | null
  popup_json: string | null
  min_interval_ms: number | null
  status: string
  last_test_run_id: string | null
  next_run_at: string | null
  last_run_at: string | null
  schedule_armed: number | null
  created_at: string
  updated_at: string
}

const DEFAULT_QUOTA: ProjectResourceQuota = { maxMemoryMB: 1024, maxBrowsers: 1, maxPages: 4 }
/** 默认不重试、不限频：老项目升级后行为保持不变 */
const DEFAULT_RETRY: ProjectRetryPolicy = { count: 0, intervalMs: 0 }
/** 默认继续执行无依赖分支：与 v1.0 引擎固有行为一致 */
const DEFAULT_FAILURE_POLICY: ProjectFailurePolicy = 'continue-independent'

function safeParse<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

/**
 * 画布归一化：历史数据没有 `kind`，按「有没有 projectId」推断。
 * 读路径（dao）与写路径（保存画布）共用，避免两处推断规则漂移。
 */
export function normalizeCanvas(canvas: ProjectCanvas): ProjectCanvas {
  return {
    nodes: (canvas.nodes ?? []).map((node) => ({
      ...node,
      kind: node.kind ?? (node.projectId ? 'project' : 'workflow'),
      workflowId: node.workflowId ?? null,
      projectId: node.projectId ?? null,
      versionId: node.versionId ?? null
    })),
    edges: canvas.edges ?? []
  }
}

function mapProject(row: ProjectRow): Project {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    canvas: normalizeCanvas(safeParse<ProjectCanvas>(row.canvas_json, { nodes: [], edges: [] })),
    triggerType: (row.trigger_type as TriggerType) ?? 'manual',
    cronExpr: row.cron_expr,
    timezone: row.timezone,
    resource: safeParse<ProjectResourceQuota>(row.resource_json, DEFAULT_QUOTA),
    retryPolicy: safeParse<ProjectRetryPolicy>(row.retry_json, DEFAULT_RETRY),
    failurePolicy:
      row.failure_policy === 'fail-fast' ? 'fail-fast' : DEFAULT_FAILURE_POLICY,
    popupPolicy: normalizePopupPolicy(safeParse<unknown>(row.popup_json, null)),
    minIntervalMs: row.min_interval_ms ?? 0,
    // 历史数据里的 'tested' 折叠为未发布：现在项目只有「未发布 / 已发布」，运行中由实例推导
    status: row.status === 'published' ? 'published' : 'draft',
    lastTestRunId: row.last_test_run_id ?? null,
    nextRunAt: row.next_run_at ?? null,
    lastRunAt: row.last_run_at ?? null,
    scheduleArmed: row.schedule_armed === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

/**
 * 调度器轻量投影（listScheduleFields 的行类型）：
 * tick / checkMissed / isSchedulable 实际读取字段的并集，不含 canvas 与 JSON 策略列。
 */
export type ProjectScheduleMeta = Pick<
  Project,
  | 'id'
  | 'name'
  | 'triggerType'
  | 'status'
  | 'scheduleArmed'
  | 'cronExpr'
  | 'timezone'
  | 'nextRunAt'
  | 'lastRunAt'
  | 'minIntervalMs'
  | 'updatedAt'
>

interface ProjectScheduleRow {
  id: string
  name: string
  trigger_type: string
  cron_expr: string | null
  timezone: string | null
  min_interval_ms: number | null
  status: string
  next_run_at: string | null
  last_run_at: string | null
  schedule_armed: number | null
  updated_at: string
}

export const projectDao = {
  all(): Project[] {
    return getDb()
      .prepare<[], ProjectRow>('SELECT * FROM project ORDER BY updated_at DESC')
      .all()
      .map(mapProject)
  },

  /**
   * 调度器专用轻量投影：只取 tick/checkMissed/isSchedulable 实际读取的标量列。
   * 刻意不查 canvas_json（可达数百 KB/项目）与 resource/retry/popup 等 JSON——
   * 调度 tick 每 15s 跑一次，全表反序列化画布是纯浪费的主线程阻塞 + GC 压力。
   */
  listScheduleFields(): ProjectScheduleMeta[] {
    return getDb()
      .prepare<[], ProjectScheduleRow>(
        `SELECT id, name, trigger_type, cron_expr, timezone, min_interval_ms, status,
                next_run_at, last_run_at, schedule_armed, updated_at
           FROM project ORDER BY updated_at DESC`
      )
      .all()
      .map((row) => ({
        id: row.id,
        name: row.name,
        triggerType: (row.trigger_type as TriggerType) ?? 'manual',
        cronExpr: row.cron_expr,
        timezone: row.timezone,
        minIntervalMs: row.min_interval_ms ?? 0,
        status: row.status === 'published' ? 'published' : 'draft',
        nextRunAt: row.next_run_at ?? null,
        lastRunAt: row.last_run_at ?? null,
        scheduleArmed: row.schedule_armed === 1,
        updatedAt: row.updated_at
      }))
  },

  get(id: string): Project | null {
    const row = getDb()
      .prepare<[string], ProjectRow>('SELECT * FROM project WHERE id = ?')
      .get(id)
    return row ? mapProject(row) : null
  },

  create(name: string, description?: string): Project {
    const id = newId('proj')
    const ts = nowIso()
    getDb()
      .prepare(
        `INSERT INTO project
           (id, name, description, canvas_json, trigger_type, cron_expr, timezone, resource_json,
            retry_json, failure_policy, min_interval_ms, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'manual', NULL, NULL, ?, ?, ?, 0, 'draft', ?, ?)`
      )
      .run(
        id,
        name,
        description ?? null,
        JSON.stringify({ nodes: [], edges: [] }),
        JSON.stringify(DEFAULT_QUOTA),
        JSON.stringify(DEFAULT_RETRY),
        DEFAULT_FAILURE_POLICY,
        ts,
        ts
      )
    const created = this.get(id)
    if (!created) throw new Error('项目创建失败')
    return created
  },

  update(id: string, patch: Partial<Project>): Project | null {
    const sets: string[] = []
    const params: unknown[] = []
    const push = (column: string, value: unknown): void => {
      sets.push(`${column} = ?`)
      params.push(value)
    }

    if (patch.name !== undefined) push('name', patch.name)
    if (patch.description !== undefined) push('description', patch.description)
    if (patch.canvas !== undefined) push('canvas_json', JSON.stringify(patch.canvas))
    if (patch.triggerType !== undefined) push('trigger_type', patch.triggerType)
    if (patch.cronExpr !== undefined) push('cron_expr', patch.cronExpr)
    if (patch.timezone !== undefined) push('timezone', patch.timezone)
    if (patch.resource !== undefined) push('resource_json', JSON.stringify(patch.resource))
    if (patch.retryPolicy !== undefined) push('retry_json', JSON.stringify(patch.retryPolicy))
    if (patch.failurePolicy !== undefined) push('failure_policy', patch.failurePolicy)
    if (patch.popupPolicy !== undefined) push('popup_json', JSON.stringify(patch.popupPolicy))
    if (patch.minIntervalMs !== undefined) push('min_interval_ms', Math.max(0, Math.round(patch.minIntervalMs)))
    if (patch.status !== undefined) push('status', patch.status)
    if (patch.lastTestRunId !== undefined) push('last_test_run_id', patch.lastTestRunId)
    if (patch.nextRunAt !== undefined) push('next_run_at', patch.nextRunAt)
    if (patch.lastRunAt !== undefined) push('last_run_at', patch.lastRunAt)
    if (patch.scheduleArmed !== undefined) push('schedule_armed', patch.scheduleArmed ? 1 : 0)

    if (!sets.length) return this.get(id)
    push('updated_at', nowIso())
    params.push(id)
    getDb()
      .prepare(`UPDATE project SET ${sets.join(', ')} WHERE id = ?`)
      .run(...params)
    return this.get(id)
  },

  remove(id: string): void {
    const db = getDb()
    db.transaction(() => {
      db.prepare('DELETE FROM project_workflow_ref WHERE project_id = ?').run(id)
      db.prepare('UPDATE run_record SET project_id = NULL WHERE project_id = ?').run(id)
      db.prepare('DELETE FROM project WHERE id = ?').run(id)
    })()
  },

  syncRefs(projectId: string, refs: Array<{ nodeKey: string; workflowId: string; versionId: string | null }>): void {
    const db = getDb()
    db.transaction(() => {
      db.prepare('DELETE FROM project_workflow_ref WHERE project_id = ?').run(projectId)
      const stmt = db.prepare(
        `INSERT INTO project_workflow_ref (project_id, workflow_id, version_id, node_key)
         VALUES (?, ?, ?, ?)`
      )
      for (const ref of refs) {
        stmt.run(projectId, ref.workflowId, ref.versionId, ref.nodeKey)
      }
    })()
  },

  /**
   * 调度状态更新。
   * 刻意**不碰 updated_at**：调度推进不是内容修改，不该把项目顶到工作区列表最前面；
   * 否则每次定时运行都会让列表顺序跳动，用户会以为数据被改了。
   */
  setSchedule(
    id: string,
    patch: { nextRunAt?: string | null; lastRunAt?: string | null; scheduleArmed?: boolean }
  ): void {
    const sets: string[] = []
    const params: unknown[] = []
    if (patch.nextRunAt !== undefined) {
      sets.push('next_run_at = ?')
      params.push(patch.nextRunAt)
    }
    if (patch.lastRunAt !== undefined) {
      sets.push('last_run_at = ?')
      params.push(patch.lastRunAt)
    }
    if (patch.scheduleArmed !== undefined) {
      sets.push('schedule_armed = ?')
      params.push(patch.scheduleArmed ? 1 : 0)
    }
    if (!sets.length) return
    params.push(id)
    getDb()
      .prepare(`UPDATE project SET ${sets.join(', ')} WHERE id = ?`)
      .run(...params)
  },

  count(): number {
    return (
      getDb().prepare<[], { count: number }>('SELECT COUNT(*) AS count FROM project').get()?.count ?? 0
    )
  }
}
