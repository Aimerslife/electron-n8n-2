import type {
  LoginMode,
  PopupPolicy,
  Workflow,
  WorkflowCardSpec,
  WorkflowGraph,
  WorkflowStat,
  WorkflowSummary,
  WorkflowType,
  WorkflowVersion
} from '@shared/types'
import { normalizeEnvironment, type WorkflowEnvironment } from '@shared/env'
import { normalizePopupPolicy } from '@shared/popup'
import { getDb } from '../db'
import { newId, nowIso } from '../../utils/id'

interface WorkflowRow {
  id: string
  name: string
  type: string
  description: string | null
  tags_json: string | null
  folder: string | null
  draft_json: string
  target_url: string | null
  login_mode: string
  credential_id: string | null
  env_json: string | null
  popup_json: string | null
  card_json: string | null
  archived: number
  created_at: string
  updated_at: string
}

interface VersionRow {
  id: string
  workflow_id: string
  version: number
  snapshot_json: string
  published_at: string
}

const EMPTY_GRAPH: WorkflowGraph = { nodes: [], edges: [] }

function safeParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function mapWorkflow(row: WorkflowRow): Workflow {
  return {
    id: row.id,
    name: row.name,
    type: row.type as WorkflowType,
    description: row.description,
    tags: safeParse<string[]>(row.tags_json, []),
    folder: row.folder ?? null,
    draft: safeParse<WorkflowGraph>(row.draft_json, EMPTY_GRAPH),
    targetUrl: row.target_url,
    loginMode: (row.login_mode as LoginMode) ?? 'guest',
    credentialId: row.credential_id,
    environment: normalizeEnvironment(safeParse<unknown>(row.env_json, null)),
    popupPolicy: normalizePopupPolicy(safeParse<unknown>(row.popup_json, null)),
    card: safeParse<WorkflowCardSpec | null>(row.card_json, null),
    archived: row.archived === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

function mapVersion(row: VersionRow): WorkflowVersion {
  return {
    id: row.id,
    workflowId: row.workflow_id,
    version: row.version,
    snapshot: safeParse<WorkflowGraph>(row.snapshot_json, EMPTY_GRAPH),
    publishedAt: row.published_at
  }
}

function emptyStat(): WorkflowStat {
  return {
    runCount: 0,
    successCount: 0,
    failureCount: 0,
    successRate: 0,
    avgDurationMs: 0,
    peakMemoryMb: 0
  }
}

export const workflowDao = {
  all(includeArchived = false, type?: WorkflowType | 'all'): WorkflowRow[] {
    const conditions: string[] = []
    const params: unknown[] = []
    if (!includeArchived) conditions.push('archived = 0')
    if (type && type !== 'all') {
      conditions.push('type = ?')
      params.push(type)
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    return getDb()
      .prepare<unknown[], WorkflowRow>(`SELECT * FROM workflow ${where} ORDER BY updated_at DESC`)
      .all(...params)
  },

  get(id: string): Workflow | null {
    const row = getDb()
      .prepare<[string], WorkflowRow>('SELECT * FROM workflow WHERE id = ?')
      .get(id)
    return row ? mapWorkflow(row) : null
  },

  insert(input: {
    name: string
    type: WorkflowType
    description: string | null
    tags?: string[]
    folder?: string | null
    draft: WorkflowGraph
    targetUrl: string | null
    loginMode: LoginMode
    credentialId: string | null
    environment?: WorkflowEnvironment
    popupPolicy?: PopupPolicy
    card?: WorkflowCardSpec | null
  }): Workflow {
    const id = newId('wf')
    const ts = nowIso()
    getDb()
      .prepare(
        `INSERT INTO workflow
          (id, name, type, description, tags_json, folder, draft_json, target_url, login_mode, credential_id, env_json, popup_json, card_json, archived, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
      )
      .run(
        id,
        input.name,
        input.type,
        input.description,
        JSON.stringify(input.tags ?? []),
        input.folder ?? null,
        JSON.stringify(input.draft),
        input.targetUrl,
        input.loginMode,
        input.credentialId,
        input.environment ? JSON.stringify(input.environment) : null,
        input.popupPolicy ? JSON.stringify(input.popupPolicy) : null,
        input.card ? JSON.stringify(input.card) : null,
        ts,
        ts
      )
    const created = this.get(id)
    if (!created) throw new Error('工作流创建失败')
    return created
  },

  update(
    id: string,
    patch: Partial<{
      name: string
      type: WorkflowType
      description: string | null
      tags: string[]
      folder: string | null
      draft: WorkflowGraph
      targetUrl: string | null
      loginMode: LoginMode
      credentialId: string | null
      environment: WorkflowEnvironment
      popupPolicy: PopupPolicy
      card: WorkflowCardSpec | null
      archived: boolean
    }>
  ): Workflow | null {
    const sets: string[] = []
    const params: unknown[] = []
    const push = (column: string, value: unknown): void => {
      sets.push(`${column} = ?`)
      params.push(value)
    }

    if (patch.name !== undefined) push('name', patch.name)
    if (patch.type !== undefined) push('type', patch.type)
    if (patch.description !== undefined) push('description', patch.description)
    if (patch.tags !== undefined) push('tags_json', JSON.stringify(patch.tags))
    if (patch.folder !== undefined) push('folder', patch.folder)
    if (patch.draft !== undefined) push('draft_json', JSON.stringify(patch.draft))
    if (patch.targetUrl !== undefined) push('target_url', patch.targetUrl)
    if (patch.loginMode !== undefined) push('login_mode', patch.loginMode)
    if (patch.credentialId !== undefined) push('credential_id', patch.credentialId)
    if (patch.environment !== undefined) push('env_json', JSON.stringify(patch.environment))
    if (patch.popupPolicy !== undefined) push('popup_json', JSON.stringify(patch.popupPolicy))
    let syncedAt: string | undefined
    if (patch.card !== undefined) {
      push('card_json', patch.card ? JSON.stringify(patch.card) : null)
      // 卡片同步语义：AI 回填修正步骤时，把工作流 updatedAt 定格为卡片声明的 syncedAt
      // （同步动作本身也是一次 update，否则 syncedAt 恒小于 updatedAt，卡片永远显示「待同步」）。
      // 手动编辑卡片文本时 spec 保留原 syncedAt，updatedAt 同样不动 —— 卡片文本修改不触碰实现。
      syncedAt = patch.card?.syncedAt
    }
    if (patch.archived !== undefined) push('archived', patch.archived ? 1 : 0)

    if (!sets.length) return this.get(id)
    push('updated_at', syncedAt ?? nowIso())
    params.push(id)

    getDb()
      .prepare(`UPDATE workflow SET ${sets.join(', ')} WHERE id = ?`)
      .run(...params)
    return this.get(id)
  },

  remove(id: string): void {
    const db = getDb()
    db.transaction(() => {
      db.prepare('DELETE FROM workflow_version WHERE workflow_id = ?').run(id)
      db.prepare('DELETE FROM workflow WHERE id = ?').run(id)
    })()
  },

  /** 项目引用检查：被引用的工作流禁止直接删除 */
  referencingProjects(id: string): string[] {
    const rows = getDb()
      .prepare<[string], { name: string }>(
        `SELECT DISTINCT p.name AS name
           FROM project_workflow_ref r
           JOIN project p ON p.id = r.project_id
          WHERE r.workflow_id = ?`
      )
      .all(id)
    return rows.map((r) => r.name)
  },

  publish(id: string): WorkflowVersion {
    const workflow = this.get(id)
    if (!workflow) throw new Error('工作流不存在')
    return this.insertVersion(id, workflow.draft)
  },

  /**
   * 登记一条版本快照（version 号顺延）。publish 是它的特例（快照 = 当前草稿）；
   * 项目复制场景用它把源工作流的锁定快照原样带到副本工作流下，
   * 这样副本项目的 versionId 才有快照可指，正式运行行为与原项目一致。
   */
  insertVersion(id: string, snapshot: WorkflowGraph, publishedAt?: string): WorkflowVersion {
    const db = getDb()
    const last = db
      .prepare<[string], { version: number | null }>(
        'SELECT MAX(version) AS version FROM workflow_version WHERE workflow_id = ?'
      )
      .get(id)
    const nextVersion = (last?.version ?? 0) + 1
    const versionId = newId('ver')
    const ts = publishedAt ?? nowIso()
    db.prepare(
      `INSERT INTO workflow_version (id, workflow_id, version, snapshot_json, published_at)
       VALUES (?, ?, ?, ?, ?)`
    ).run(versionId, id, nextVersion, JSON.stringify(snapshot), ts)
    return {
      id: versionId,
      workflowId: id,
      version: nextVersion,
      snapshot,
      publishedAt: ts
    }
  },

  versions(id: string): WorkflowVersion[] {
    return getDb()
      .prepare<[string], VersionRow>(
        'SELECT * FROM workflow_version WHERE workflow_id = ? ORDER BY version DESC'
      )
      .all(id)
      .map(mapVersion)
  },

  statsMap(): Map<string, WorkflowStat> {
    const rows = getDb()
      .prepare<
        [],
        {
          workflow_id: string
          run_count: number
          success_count: number
          failure_count: number
          avg_duration: number | null
          peak_memory: number | null
        }
      >(
        `SELECT workflow_id,
                COUNT(*) AS run_count,
                SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS success_count,
                SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failure_count,
                AVG(CASE WHEN duration_ms IS NOT NULL THEN duration_ms END) AS avg_duration,
                MAX(peak_memory_mb) AS peak_memory
           FROM run_record
          WHERE workflow_id IS NOT NULL AND is_test = 0
          GROUP BY workflow_id`
      )
      .all()

    const map = new Map<string, WorkflowStat>()
    for (const row of rows) {
      const runCount = row.run_count ?? 0
      map.set(row.workflow_id, {
        runCount,
        successCount: row.success_count ?? 0,
        failureCount: row.failure_count ?? 0,
        successRate: runCount ? (row.success_count ?? 0) / runCount : 0,
        avgDurationMs: Math.round(row.avg_duration ?? 0),
        peakMemoryMb: row.peak_memory ?? 0
      })
    }
    return map
  },

  summaries(includeArchived = false, type?: WorkflowType | 'all'): WorkflowSummary[] {
    const stats = this.statsMap()
    const lastRuns = getDb()
      .prepare<[], { workflow_id: string; id: string }>(
        `SELECT workflow_id, id FROM run_record
          WHERE workflow_id IS NOT NULL AND is_test = 0
          ORDER BY started_at DESC`
      )
      .all()

    const lastRunIds = new Map<string, string>()
    for (const row of lastRuns) {
      if (!lastRunIds.has(row.workflow_id)) lastRunIds.set(row.workflow_id, row.id)
    }

    return this.all(includeArchived, type).map((row) => {
      const workflow = mapWorkflow(row)
      return {
        id: workflow.id,
        name: workflow.name,
        type: workflow.type,
        targetUrl: workflow.targetUrl,
        loginMode: workflow.loginMode,
        tags: workflow.tags,
        folder: workflow.folder,
        archived: workflow.archived,
        nodeCount: workflow.draft.nodes.length,
        card: workflow.card,
        createdAt: workflow.createdAt,
        updatedAt: workflow.updatedAt,
        stat: stats.get(workflow.id) ?? emptyStat(),
        lastRun: null
      } satisfies WorkflowSummary
    })
  }
}
