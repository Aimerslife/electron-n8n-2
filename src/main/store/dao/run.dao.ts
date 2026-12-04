import type {
  DailyRunStats,
  NodeStatus,
  RunNodeEvent,
  RunRecord,
  RunSample,
  RunStatus,
  TriggerType
} from '@shared/types'
import { getDb } from '../db'
import type BetterSqlite3 from 'better-sqlite3'
import { newId, nowIso } from '../../utils/id'
import { LOG_PAYLOAD_LIMIT } from '../../engine/log-truncate'

/**
 * 日志数据预算（字节）：run_record.context_json 与 run_node_event.payload_json 的合计上限。
 * 条数阈值挡不住「条条巨大」的形态（实测 913 条记录撑到 570MB、单条 context 23MB）；
 * 写入侧叶子截断后单条有上限（512KB），但极端形态仍可能在条数阈值内堆出超额体积。
 */
export const RUN_DATA_BUDGET_BYTES = 256 * 1024 * 1024

interface RunRow {
  id: string
  project_id: string | null
  workflow_id: string | null
  trigger: string
  status: string
  started_at: string
  ended_at: string | null
  duration_ms: number | null
  peak_memory_mb: number | null
  is_test: number
  context_json?: string | null
  error_json: string | null
  workflow_name?: string | null
  project_name?: string | null
}

interface NodeEventRow {
  id: number
  run_id: string
  node_key: string
  node_name: string
  event: string
  status: string
  message: string | null
  payload_json: string | null
  ts: string
  duration_ms: number | null
}

function safeParse<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

/**
 * prepared statement 缓存：db 是进程级单例（db.ts），同一条 SQL 反复 prepare 纯浪费。
 * 事件批（200ms 一次）与资源采样（3s 一次）是最高频调用点。
 */
const stmtCache = new Map<string, BetterSqlite3.Statement>()

function cachedPrepare<Bind extends unknown[], Row = unknown>(
  sql: string
): BetterSqlite3.Statement<Bind, Row> {
  let stmt = stmtCache.get(sql) as BetterSqlite3.Statement<Bind, Row> | undefined
  if (!stmt) {
    stmt = getDb().prepare<Bind, Row>(sql)
    stmtCache.set(sql, stmt as BetterSqlite3.Statement)
  }
  return stmt
}

function mapRun(row: RunRow): RunRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    workflowId: row.workflow_id,
    workflowName: row.workflow_name ?? null,
    projectName: row.project_name ?? null,
    trigger: row.trigger as TriggerType,
    status: row.status as RunStatus,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    durationMs: row.duration_ms,
    peakMemoryMb: row.peak_memory_mb,
    isTest: row.is_test === 1,
    context: safeParse<Record<string, unknown> | null>(row.context_json ?? null, null),
    error: safeParse<RunRecord['error']>(row.error_json, null)
  }
}

function mapEvent(row: NodeEventRow): RunNodeEvent {
  return {
    id: row.id,
    runId: row.run_id,
    nodeKey: row.node_key,
    nodeName: row.node_name,
    event: row.event as RunNodeEvent['event'],
    status: (row.status as NodeStatus) ?? 'pending',
    message: row.message,
    payload: safeParse<unknown>(row.payload_json, null),
    ts: row.ts,
    durationMs: row.duration_ms
  }
}

/**
 * 空间回收：`incremental_vacuum` 只在 auto_vacuum 开启时有效，
 * 老库（升级前创建的）默认是 NONE，直接调用等于空操作 —— 文件只增不减。
 * 按实际模式分支：增量模式走 incremental_vacuum，否则做一次完整 VACUUM。
 * VACUUM 的写出可能滞留 WAL（主连接常驻时不强制落盘），补一次 TRUNCATE checkpoint
 * 把空间真正还给文件（实测清空后必须走这步，否则主文件体积不变）。
 */
function reclaimSpace(db: ReturnType<typeof getDb>): void {
  const mode = db.pragma('auto_vacuum', { simple: true }) as number
  if (mode === 2) db.pragma('incremental_vacuum')
  else db.exec('VACUUM')
  db.pragma('wal_checkpoint(TRUNCATE)')
}

// 列表查询的列清单：刻意不含 context_json（单条可达 20MB+，日志中心 50 条一次会拖出
// 上百 MB 的 blob 读取，实测 SELECT * 列表要 2s+，瘦列后 7ms）。需要 context 的详情路径走 RUN_SELECT_FULL。
const RUN_SELECT = `
  SELECT r.id, r.project_id, r.workflow_id, r.trigger, r.status, r.started_at,
         r.ended_at, r.duration_ms, r.peak_memory_mb, r.is_test, r.error_json,
         w.name AS workflow_name,
         p.name AS project_name
    FROM run_record r
    LEFT JOIN workflow w ON w.id = r.workflow_id
    LEFT JOIN project  p ON p.id = r.project_id
`

const RUN_SELECT_FULL = `
  SELECT r.*,
         w.name AS workflow_name,
         p.name AS project_name
    FROM run_record r
    LEFT JOIN workflow w ON w.id = r.workflow_id
    LEFT JOIN project  p ON p.id = r.project_id
`

export interface CreateRunInput {
  projectId: string | null
  workflowId: string | null
  trigger: TriggerType
  isTest: boolean
  status?: RunStatus
}

export const runDao = {
  create(input: CreateRunInput): RunRecord {
    const id = newId('run')
    getDb()
      .prepare(
        `INSERT INTO run_record
           (id, project_id, workflow_id, trigger, status, started_at, ended_at, duration_ms,
            peak_memory_mb, is_test, context_json, error_json)
         VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, NULL, NULL)`
      )
      .run(
        id,
        input.projectId,
        input.workflowId,
        input.trigger,
        input.status ?? 'running',
        nowIso(),
        input.isTest ? 1 : 0
      )
    const created = this.get(id)
    if (!created) throw new Error('运行记录创建失败')
    return created
  },

  get(id: string): RunRecord | null {
    const row = getDb()
      .prepare<[string], RunRow>(`${RUN_SELECT_FULL} WHERE r.id = ?`)
      .get(id)
    return row ? mapRun(row) : null
  },

  finish(
    id: string,
    patch: {
      status: RunStatus
      durationMs: number
      peakMemoryMb?: number
      context?: Record<string, unknown> | null
      error?: RunRecord['error'] | null
    }
  ): void {
    getDb()
      .prepare(
        `UPDATE run_record
            SET status = ?, ended_at = ?, duration_ms = ?, peak_memory_mb = ?,
                context_json = ?, error_json = ?
          WHERE id = ?`
      )
      .run(
        patch.status,
        nowIso(),
        Math.round(patch.durationMs),
        patch.peakMemoryMb ?? null,
        patch.context ? JSON.stringify(patch.context) : null,
        patch.error ? JSON.stringify(patch.error) : null,
        id
      )
  },

  updateStatus(id: string, status: RunStatus): void {
    getDb().prepare('UPDATE run_record SET status = ? WHERE id = ?').run(status, id)
  },

  pendingOnStartup(): RunRecord[] {
    return getDb()
      .prepare<[], RunRow>(
        `${RUN_SELECT} WHERE r.status IN ('running', 'queued', 'paused') ORDER BY r.started_at DESC`
      )
      .all()
      .map(mapRun)
  },

  /** 节点事件批量写入（200ms 合批，避免长流程把 SQLite 打满） */
  insertEvents(
    events: Array<{
      runId: string
      nodeKey: string
      nodeName: string
      event: string
      status: NodeStatus | RunStatus
      message: string | null
      payload: unknown
      ts: string
      durationMs: number | null
    }>
  ): void {
    if (!events.length) return
    const db = getDb()
    const stmt = cachedPrepare<
      [string, string, string | null, string, string, string | null, string | null, string, number | null]
    >(
      `INSERT INTO run_node_event
         (run_id, node_key, node_name, event, status, message, payload_json, ts, duration_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    db.transaction(() => {
      for (const e of events) {
        stmt.run(
          e.runId,
          e.nodeKey,
          e.nodeName,
          e.event,
          e.status,
          e.message,
          e.payload === undefined ? null : JSON.stringify(e.payload),
          e.ts,
          e.durationMs
        )
      }
    })()
  },

  /** 写入一个资源采样点（M2 内存曲线）；同一毫秒重复写入会被主键吞掉 */
  insertSample(sample: {
    runId: string
    ts: string
    cpu: number
    memoryMb: number
    browserCount: number
  }): void {
    cachedPrepare<
      [string, string, number, number, number],
      unknown
    >(
      `INSERT OR REPLACE INTO run_sample (run_id, ts, cpu, memory_mb, browser_count)
       VALUES (?, ?, ?, ?, ?)`
    ).run(sample.runId, sample.ts, sample.cpu, sample.memoryMb, sample.browserCount)
  },

  /** 采样的读取上限：一张图 400 个点足够画曲线，历史超长运行不必全量取回 */
  samples(runId: string, limit = 400): RunSample[] {
    return getDb()
      .prepare<[string, number], { ts: string; cpu: number; memory_mb: number; browser_count: number }>(
        `SELECT ts, cpu, memory_mb, browser_count FROM run_sample
          WHERE run_id = ? ORDER BY ts ASC LIMIT ?`
      )
      .all(runId, limit)
      .map((row) => ({
        ts: row.ts,
        cpu: row.cpu,
        memoryMb: row.memory_mb,
        browserCount: row.browser_count
      }))
  },

  events(runId: string): RunNodeEvent[] {
    return getDb()
      .prepare<[string], NodeEventRow>(
        'SELECT * FROM run_node_event WHERE run_id = ? ORDER BY id ASC'
      )
      .all(runId)
      .map(mapEvent)
  },

  lastRunsByWorkflow(): Map<string, string> {
    // 单工作流每工作流一行：SQLite 对「单个 MAX 聚合 + GROUP BY」保证 bare column
    // 取自命中 max 的那一行（官方文档化行为），且走现有 (workflow_id, started_at)
    // 索引在索引内完成 —— 旧写法把全表全部运行拉回 JS 再取首条，量随运行数线性涨。
    const rows = getDb()
      .prepare<[], { workflow_id: string; id: string }>(
        `SELECT workflow_id, id, MAX(started_at) FROM run_record
          WHERE workflow_id IS NOT NULL AND is_test = 0
          GROUP BY workflow_id`
      )
      .all()
    const map = new Map<string, string>()
    for (const row of rows) if (!map.has(row.workflow_id)) map.set(row.workflow_id, row.id)
    return map
  },

  /**
   * 跨项目取最近一次成功运行的 globals 快照（resolveFallbackGlobals 专用）。
   * 一条 SQL 拉最新的少量候选（started_at DESC），逐条取 context 直到命中非空
   * globals —— 替代旧「每项目 query(limit:1) + 逐条 get 全量行」的 N+1：
   * 项目多时一次工作流级运行要串行 2N 次同步查询，且每条都拖全量 context_json。
   * 候选按时间倒序，首个命中即最新，与旧「跨项目取 startedAt 最大且非空」等价。
   */
  latestGlobalsSnapshot(projectIds: string[], maxScan = 12): Record<string, unknown> | null {
    if (!projectIds.length) return null
    const placeholders = projectIds.map(() => '?').join(',')
    const rows = getDb()
      .prepare<unknown[], { id: string; context_json: string | null }>(
        `SELECT id, context_json FROM run_record
          WHERE project_id IN (${placeholders}) AND status = 'success'
          ORDER BY started_at DESC LIMIT ?`
      )
      .all(...projectIds, maxScan)
    for (const row of rows) {
      const globals = safeParse<Record<string, unknown> | null>(row.context_json, null)?.globals
      if (
        globals &&
        typeof globals === 'object' &&
        !Array.isArray(globals) &&
        Object.keys(globals).length > 0
      ) {
        return globals as Record<string, unknown>
      }
    }
    return null
  },

  query(filters: {
    status?: RunStatus | 'all'
    trigger?: TriggerType | 'all'
    workflowId?: string | null
    projectId?: string | null
    keyword?: string
    from?: string | null
    to?: string | null
    onlyFailures?: boolean
    isTest?: boolean | null
    limit: number
    offset: number
  }): { items: RunRecord[]; total: number } {
    const conditions: string[] = []
    const params: unknown[] = []

    if (filters.status && filters.status !== 'all') {
      conditions.push('r.status = ?')
      params.push(filters.status)
    }
    if (filters.trigger && filters.trigger !== 'all') {
      conditions.push('r.trigger = ?')
      params.push(filters.trigger)
    }
    if (filters.workflowId) {
      conditions.push('r.workflow_id = ?')
      params.push(filters.workflowId)
    }
    if (filters.projectId) {
      conditions.push('r.project_id = ?')
      params.push(filters.projectId)
    }
    if (filters.from) {
      conditions.push('r.started_at >= ?')
      params.push(filters.from)
    }
    if (filters.to) {
      conditions.push('r.started_at <= ?')
      params.push(filters.to)
    }
    if (filters.onlyFailures) {
      conditions.push("r.status IN ('failed', 'stopped')")
    }
    if (filters.isTest === true) conditions.push('r.is_test = 1')
    if (filters.isTest === false) conditions.push('r.is_test = 0')
    if (filters.keyword) {
      conditions.push('(w.name LIKE ? OR p.name LIKE ?)')
      params.push(`%${filters.keyword}%`, `%${filters.keyword}%`)
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    const db = getDb()
    const total = (
      db
        .prepare<unknown[], { count: number }>(
          `SELECT COUNT(*) AS count FROM run_record r
             LEFT JOIN workflow w ON w.id = r.workflow_id
             LEFT JOIN project  p ON p.id = r.project_id
             ${where}`
        )
        .get(...params) ?? { count: 0 }
    ).count

    const items = db
      .prepare<unknown[], RunRow>(
        `${RUN_SELECT} ${where} ORDER BY r.started_at DESC LIMIT ? OFFSET ?`
      )
      .all(...params, filters.limit, filters.offset)
      .map(mapRun)

    return { items, total }
  },

  remove(ids: string[]): void {
    if (!ids.length) return
    const db = getDb()
    const placeholders = ids.map(() => '?').join(',')
    db.transaction(() => {
      db.prepare(`DELETE FROM run_sample WHERE run_id IN (${placeholders})`).run(...ids)
      db.prepare(`DELETE FROM run_node_event WHERE run_id IN (${placeholders})`).run(...ids)
      db.prepare(`DELETE FROM run_record WHERE id IN (${placeholders})`).run(...ids)
    })()
  },

  clear(): number {
    const db = getDb()
    const { count } = db
      .prepare<[], { count: number }>('SELECT COUNT(*) AS count FROM run_record')
      .get() ?? { count: 0 }
    db.transaction(() => {
      db.prepare('DELETE FROM run_sample').run()
      db.prepare('DELETE FROM run_node_event').run()
      db.prepare('DELETE FROM run_record').run()
    })()
    if (count > 0) reclaimSpace(db)
    return count
  },

  /** 日志保留策略：按天数 + 条数双阈值清理，外加超大历史载荷治理 */
  prune(
    retentionDays: number,
    retentionCount: number,
    opts: { skipVacuum?: boolean } = {}
  ): number {
    const db = getDb()
    const before = db
      .prepare<[], { count: number }>('SELECT COUNT(*) AS count FROM run_record')
      .get()?.count ?? 0
    let trimmedCount = 0

    db.transaction(() => {
      if (retentionDays > 0) {
        const cutoff = new Date(Date.now() - retentionDays * 86_400_000).toISOString()
        db.prepare(
          `DELETE FROM run_node_event WHERE run_id IN (
             SELECT id FROM run_record WHERE started_at < ?
           )`
        ).run(cutoff)
        db.prepare('DELETE FROM run_record WHERE started_at < ?').run(cutoff)
      }
      if (retentionCount > 0) {
        db.prepare(
          `DELETE FROM run_node_event WHERE run_id IN (
             SELECT id FROM run_record ORDER BY started_at DESC LIMIT -1 OFFSET ?
           )`
        ).run(retentionCount)
        db.prepare(
          `DELETE FROM run_record WHERE id IN (
             SELECT id FROM run_record ORDER BY started_at DESC LIMIT -1 OFFSET ?
           )`
        ).run(retentionCount)
      }
      // 体积预算：总字节超预算时按平均单条体积从最旧开始补删，回落到预算 80%
      //（留余量防每次启动都触发）。估算不必精确——字节分布不均时一次可能删不到位，
      // 收敛由「每次 prune（启动/手动清理）都重算」保证。
      const totalBytes =
        db
          .prepare<[], { bytes: number }>(
            `SELECT (SELECT COALESCE(SUM(LENGTH(context_json)), 0) FROM run_record) +
                    (SELECT COALESCE(SUM(LENGTH(payload_json)), 0) FROM run_node_event) AS bytes`
          )
          .get()?.bytes ?? 0
      if (totalBytes > RUN_DATA_BUDGET_BYTES) {
        const rowCount =
          db.prepare<[], { count: number }>('SELECT COUNT(*) AS count FROM run_record').get()
            ?.count ?? 0
        if (rowCount > 0) {
          const target = Math.floor(RUN_DATA_BUDGET_BYTES * 0.8)
          const excess = Math.ceil(((totalBytes - target) * rowCount) / totalBytes)
          db.prepare(
            `DELETE FROM run_node_event WHERE run_id IN (
               SELECT id FROM run_record ORDER BY started_at ASC LIMIT ?
             )`
          ).run(excess)
          db.prepare(
            `DELETE FROM run_record WHERE id IN (
               SELECT id FROM run_record ORDER BY started_at ASC LIMIT ?
             )`
          ).run(excess)
        }
      }
      // 采样点没有外键约束（与事件表保持一致），按「记录已不存在」兜底清理
      db.prepare('DELETE FROM run_sample WHERE run_id NOT IN (SELECT id FROM run_record)').run()

      // 超大历史载荷治理：条数/天数阈值挡不住巨型单条（实测 54 条 1MB+ 事件占 192MB）。
      // 只清 payload_json（node:start 的输入快照，纯日志用途）；context_json 不清 ——
      // 它是「上游数据/本节点收取」面板与编辑器试运行的功能数据源，清 NULL 后面板
      // 显示「没有运行数据」、试运行拿不到上游输入（表现为脚本解析不到上游变量）。
      const payloadCutoff = new Date(Date.now() - 86_400_000).toISOString()
      trimmedCount = db
        .prepare(
          `UPDATE run_node_event SET payload_json = NULL
            WHERE length(payload_json) > ? AND ts < ?`
        )
        .run(LOG_PAYLOAD_LIMIT, payloadCutoff).changes
    })()

    const after = db
      .prepare<[], { count: number }>('SELECT COUNT(*) AS count FROM run_record')
      .get()?.count ?? 0
    const removed = before - after
    // 置 NULL 不减 COUNT，但同样释放空间 —— 载荷治理命中时也要回收
    // 启动期传 skipVacuum：DELETE 后由 worker 独立连接做 VACUUM，主进程不阻塞。
    // 手动清空（clearAll）与默认调用保持同步回收，行为不变。
    if (!opts.skipVacuum && (removed > 0 || trimmedCount > 0)) reclaimSpace(db)
    return removed
  },

  stats(): {
    runCountToday: number
    successRateToday: number
    runningCount: number
  } {
    const db = getDb()
    const since = new Date()
    since.setHours(0, 0, 0, 0)
    const row = db
      .prepare<[string], { total: number; success: number }>(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS success
           FROM run_record WHERE started_at >= ? AND is_test = 0`
      )
      .get(since.toISOString()) ?? { total: 0, success: 0 }
    const running = db
      .prepare<[], { count: number }>(
        "SELECT COUNT(*) AS count FROM run_record WHERE status = 'running'"
      )
      .get()?.count ?? 0

    return {
      runCountToday: row.total ?? 0,
      successRateToday: row.total ? (row.success ?? 0) / row.total : 0,
      runningCount: running
    }
  },

  /**
   * 最近 N 天逐日统计（本地时区）。
   * 逐日查而不是 `GROUP BY date(started_at)`：SQLite 的 date() 按 UTC 切日，
   * 东八区会把 08:00 前的运行算到前一天。7 次索引范围查询代价可以忽略。
   */
  daily(days: number): DailyRunStats[] {
    const db = getDb()
    const today = new Date()
    today.setHours(0, 0, 0, 0)

    const out: DailyRunStats[] = []
    for (let offset = days - 1; offset >= 0; offset -= 1) {
      const start = new Date(today)
      start.setDate(start.getDate() - offset)
      const end = new Date(start)
      end.setDate(end.getDate() + 1)

      const row = db
        .prepare<[string, string], { total: number; success: number; failed: number }>(
          `SELECT COUNT(*) AS total,
                  SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS success,
                  SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
             FROM run_record
            WHERE started_at >= ? AND started_at < ? AND is_test = 0`
        )
        .get(start.toISOString(), end.toISOString()) ?? { total: 0, success: 0, failed: 0 }

      const month = String(start.getMonth() + 1).padStart(2, '0')
      const day = String(start.getDate()).padStart(2, '0')
      out.push({
        date: `${start.getFullYear()}-${month}-${day}`,
        total: row.total ?? 0,
        success: row.success ?? 0,
        failed: row.failed ?? 0
      })
    }
    return out
  }
}
