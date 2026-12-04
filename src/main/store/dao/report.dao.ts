import { getDb } from '../db'

/**
 * M9 AI 数据分析报告 DAO。
 * report = 定义（配置态，含调度字段）；report_run = 每次生成的留档。
 */

export interface ReportRow {
  id: string
  name: string
  sectionsJson: string
  narration: string
  promptHint: string | null
  channelsJson: string
  cronExpr: string | null
  scheduleArmed: number
  nextRunAt: string | null
  lastRunAt: string | null
  createdAt: string
  updatedAt: string
}

export interface ReportRunRow {
  id: string
  reportId: string
  reportName: string
  triggerKind: string
  startedAt: string
  status: string
  narrationLevel: string
  insightJson: string | null
  sectionsJson: string
  markdown: string
  dataHash: string | null
  pushesJson: string | null
  error: string | null
}

interface RawReport {
  id: string
  name: string | null
  sections_json: string | null
  narration: string | null
  prompt_hint: string | null
  channels_json: string | null
  cron_expr: string | null
  schedule_armed: number | null
  next_run_at: string | null
  last_run_at: string | null
  created_at: string | null
  updated_at: string | null
}

interface RawRun {
  id: string
  report_id: string
  report_name: string | null
  trigger_kind: string | null
  started_at: string | null
  status: string | null
  narration_level: string | null
  insight_json: string | null
  sections_json: string | null
  markdown: string | null
  data_hash: string | null
  pushes_json: string | null
  error: string | null
}

function toReport(raw: RawReport): ReportRow {
  return {
    id: raw.id,
    name: raw.name ?? '',
    sectionsJson: raw.sections_json ?? '[]',
    narration: raw.narration ?? 'insight',
    promptHint: raw.prompt_hint,
    channelsJson: raw.channels_json ?? '{}',
    cronExpr: raw.cron_expr,
    scheduleArmed: raw.schedule_armed ?? 0,
    nextRunAt: raw.next_run_at,
    lastRunAt: raw.last_run_at,
    createdAt: raw.created_at ?? new Date().toISOString(),
    updatedAt: raw.updated_at ?? raw.created_at ?? new Date().toISOString()
  }
}

function toRun(raw: RawRun): ReportRunRow {
  return {
    id: raw.id,
    reportId: raw.report_id,
    reportName: raw.report_name ?? '',
    triggerKind: raw.trigger_kind ?? 'manual',
    startedAt: raw.started_at ?? new Date().toISOString(),
    status: raw.status ?? 'failed',
    narrationLevel: raw.narration_level ?? 'template',
    insightJson: raw.insight_json,
    sectionsJson: raw.sections_json ?? '[]',
    markdown: raw.markdown ?? '',
    dataHash: raw.data_hash,
    pushesJson: raw.pushes_json,
    error: raw.error
  }
}

export const reportDao = {
  list(): ReportRow[] {
    return getDb()
      .prepare(`SELECT * FROM report ORDER BY updated_at DESC`)
      .all()
      .map((row) => toReport(row as RawReport))
  },

  get(id: string): ReportRow | undefined {
    const row = getDb().prepare(`SELECT * FROM report WHERE id = ?`).get(id) as RawReport | undefined
    return row ? toReport(row) : undefined
  },

  create(row: ReportRow): void {
    getDb()
      .prepare(
        `INSERT INTO report (id, name, sections_json, narration, prompt_hint, channels_json,
          cron_expr, schedule_armed, next_run_at, last_run_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        row.id,
        row.name,
        row.sectionsJson,
        row.narration,
        row.promptHint,
        row.channelsJson,
        row.cronExpr,
        row.scheduleArmed,
        row.nextRunAt,
        row.lastRunAt,
        row.createdAt,
        row.updatedAt
      )
  },

  update(id: string, patch: Partial<Omit<ReportRow, 'id' | 'createdAt'>>): void {
    const existing = reportDao.get(id)
    if (!existing) throw new Error(`报告不存在：${id}`)
    getDb()
      .prepare(
        `UPDATE report
         SET name = ?, sections_json = ?, narration = ?, prompt_hint = ?, channels_json = ?,
             cron_expr = ?, schedule_armed = ?, next_run_at = ?, last_run_at = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.name ?? existing.name,
        patch.sectionsJson ?? existing.sectionsJson,
        patch.narration ?? existing.narration,
        patch.promptHint !== undefined ? patch.promptHint : existing.promptHint,
        patch.channelsJson ?? existing.channelsJson,
        patch.cronExpr !== undefined ? patch.cronExpr : existing.cronExpr,
        patch.scheduleArmed ?? existing.scheduleArmed,
        patch.nextRunAt !== undefined ? patch.nextRunAt : existing.nextRunAt,
        patch.lastRunAt !== undefined ? patch.lastRunAt : existing.lastRunAt,
        patch.updatedAt ?? existing.updatedAt,
        id
      )
  },

  remove(id: string): void {
    getDb().prepare(`DELETE FROM report WHERE id = ?`).run(id)
    getDb().prepare(`DELETE FROM report_run WHERE report_id = ?`).run(id)
  },

  /** 到点报告（调度 tick 用）：armed + next_run_at 非空且已过点 */
  listDue(nowIso: string): ReportRow[] {
    return getDb()
      .prepare(
        `SELECT * FROM report WHERE schedule_armed = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?`
      )
      .all(nowIso)
      .map((row) => toReport(row as RawReport))
  },

  /* ---- report_run ---- */

  insertRun(row: ReportRunRow): void {
    getDb()
      .prepare(
        `INSERT INTO report_run (id, report_id, report_name, trigger_kind, started_at, status,
          narration_level, insight_json, sections_json, markdown, data_hash, pushes_json, error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        row.id,
        row.reportId,
        row.reportName,
        row.triggerKind,
        row.startedAt,
        row.status,
        row.narrationLevel,
        row.insightJson,
        row.sectionsJson,
        row.markdown,
        row.dataHash,
        row.pushesJson,
        row.error
      )
  },

  updateRun(id: string, patch: Partial<Omit<ReportRunRow, 'id' | 'reportId'>>): void {
    const existing = reportDao.getRun(id)
    if (!existing) throw new Error(`报告运行不存在：${id}`)
    getDb()
      .prepare(
        `UPDATE report_run
         SET status = ?, narration_level = ?, insight_json = ?, sections_json = ?,
             markdown = ?, data_hash = ?, pushes_json = ?, error = ?
         WHERE id = ?`
      )
      .run(
        patch.status ?? existing.status,
        patch.narrationLevel ?? existing.narrationLevel,
        patch.insightJson !== undefined ? patch.insightJson : existing.insightJson,
        patch.sectionsJson ?? existing.sectionsJson,
        patch.markdown ?? existing.markdown,
        patch.dataHash !== undefined ? patch.dataHash : existing.dataHash,
        patch.pushesJson !== undefined ? patch.pushesJson : existing.pushesJson,
        patch.error !== undefined ? patch.error : existing.error,
        id
      )
  },

  getRun(id: string): ReportRunRow | undefined {
    const row = getDb().prepare(`SELECT * FROM report_run WHERE id = ?`).get(id) as
      | RawRun
      | undefined
    return row ? toRun(row) : undefined
  },

  listRuns(reportId: string, limit = 20): ReportRunRow[] {
    return getDb()
      .prepare(
        `SELECT * FROM report_run WHERE report_id = ? ORDER BY started_at DESC LIMIT ?`
      )
      .all(reportId, limit)
      .map((row) => toRun(row as RawRun))
  }
}
