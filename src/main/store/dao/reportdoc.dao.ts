import { getDb } from '../db'

/**
 * 结构化数据叙事报告（ReportDoc）DAO。
 * report_doc = 文档（含推送/调度列，M9 报告能力已并入）；reportdoc_run = 每次生成推送的留档。
 * doc_json 存 ReportDoc（theme + sections/blocks）；与 dashboard 同为单用户单文件配置，不拆表。
 */

export interface ReportDocRow {
  id: string
  name: string
  docJson: string
  channelsJson: string | null
  cronExpr: string | null
  scheduleArmed: number
  nextRunAt: string | null
  lastRunAt: string | null
  createdAt: string
  updatedAt: string
}

export interface ReportDocRunRow {
  id: string
  reportDocId: string
  reportDocName: string
  triggerKind: string
  startedAt: string
  status: string
  narrationLevel: string
  sectionsJson: string
  markdown: string
  dataHash: string | null
  pushesJson: string | null
  error: string | null
}

interface RawRow {
  id: string
  name: string | null
  doc_json: string | null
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
  report_doc_id: string
  report_doc_name: string | null
  trigger_kind: string | null
  started_at: string | null
  status: string | null
  narration_level: string | null
  sections_json: string | null
  markdown: string | null
  data_hash: string | null
  pushes_json: string | null
  error: string | null
}

function toRow(raw: RawRow): ReportDocRow {
  return {
    id: raw.id,
    name: raw.name ?? '',
    docJson: raw.doc_json ?? '{"theme":{},"sections":[]}',
    channelsJson: raw.channels_json,
    cronExpr: raw.cron_expr,
    scheduleArmed: raw.schedule_armed ?? 0,
    nextRunAt: raw.next_run_at,
    lastRunAt: raw.last_run_at,
    createdAt: raw.created_at ?? new Date().toISOString(),
    updatedAt: raw.updated_at ?? raw.created_at ?? new Date().toISOString()
  }
}

function toRun(raw: RawRun): ReportDocRunRow {
  return {
    id: raw.id,
    reportDocId: raw.report_doc_id,
    reportDocName: raw.report_doc_name ?? '',
    triggerKind: raw.trigger_kind ?? 'manual',
    startedAt: raw.started_at ?? new Date().toISOString(),
    status: raw.status ?? 'failed',
    narrationLevel: raw.narration_level ?? 'template',
    sectionsJson: raw.sections_json ?? '[]',
    markdown: raw.markdown ?? '',
    dataHash: raw.data_hash,
    pushesJson: raw.pushes_json,
    error: raw.error
  }
}

export const reportDocDao = {
  list(): ReportDocRow[] {
    return getDb()
      .prepare(`SELECT * FROM report_doc ORDER BY updated_at DESC`)
      .all()
      .map((row) => toRow(row as RawRow))
  },

  get(id: string): ReportDocRow | undefined {
    const row = getDb()
      .prepare(`SELECT * FROM report_doc WHERE id = ?`)
      .get(id) as RawRow | undefined
    return row ? toRow(row) : undefined
  },

  create(row: ReportDocRow): void {
    getDb()
      .prepare(
        `INSERT INTO report_doc (id, name, doc_json, channels_json, cron_expr, schedule_armed, next_run_at, last_run_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        row.id,
        row.name,
        row.docJson,
        row.channelsJson,
        row.cronExpr,
        row.scheduleArmed,
        row.nextRunAt,
        row.lastRunAt,
        row.createdAt,
        row.updatedAt
      )
  },

  update(
    id: string,
    patch: {
      name?: string
      docJson?: string
      channelsJson?: string
      cronExpr?: string | null
      scheduleArmed?: number
      nextRunAt?: string | null
      lastRunAt?: string | null
      updatedAt: string
    }
  ): void {
    const existing = reportDocDao.get(id)
    if (!existing) throw new Error(`报告文档不存在：${id}`)
    getDb()
      .prepare(
        `UPDATE report_doc
         SET name = ?, doc_json = ?, channels_json = ?, cron_expr = ?, schedule_armed = ?,
             next_run_at = ?, last_run_at = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.name ?? existing.name,
        patch.docJson ?? existing.docJson,
        patch.channelsJson !== undefined ? patch.channelsJson : existing.channelsJson,
        patch.cronExpr !== undefined ? patch.cronExpr : existing.cronExpr,
        patch.scheduleArmed ?? existing.scheduleArmed,
        patch.nextRunAt !== undefined ? patch.nextRunAt : existing.nextRunAt,
        patch.lastRunAt !== undefined ? patch.lastRunAt : existing.lastRunAt,
        patch.updatedAt,
        id
      )
  },

  remove(id: string): void {
    getDb().prepare(`DELETE FROM report_doc WHERE id = ?`).run(id)
    getDb().prepare(`DELETE FROM reportdoc_run WHERE report_doc_id = ?`).run(id)
  },

  /** 到点文档（调度 tick 用）：armed + next_run_at 非空且已过点 */
  listDue(nowIso: string): ReportDocRow[] {
    return getDb()
      .prepare(
        `SELECT * FROM report_doc WHERE schedule_armed = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?`
      )
      .all(nowIso)
      .map((row) => toRow(row as RawRow))
  },

  /* ---- reportdoc_run ---- */

  insertRun(row: ReportDocRunRow): void {
    getDb()
      .prepare(
        `INSERT INTO reportdoc_run (id, report_doc_id, report_doc_name, trigger_kind, started_at, status,
          narration_level, sections_json, markdown, data_hash, pushes_json, error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        row.id,
        row.reportDocId,
        row.reportDocName,
        row.triggerKind,
        row.startedAt,
        row.status,
        row.narrationLevel,
        row.sectionsJson,
        row.markdown,
        row.dataHash,
        row.pushesJson,
        row.error
      )
  },

  updateRun(id: string, patch: Partial<Omit<ReportDocRunRow, 'id' | 'reportDocId'>>): void {
    const existing = reportDocDao.getRun(id)
    if (!existing) throw new Error(`推送留档不存在：${id}`)
    getDb()
      .prepare(
        `UPDATE reportdoc_run
         SET status = ?, narration_level = ?, sections_json = ?, markdown = ?, data_hash = ?, pushes_json = ?, error = ?
         WHERE id = ?`
      )
      .run(
        patch.status ?? existing.status,
        patch.narrationLevel ?? existing.narrationLevel,
        patch.sectionsJson ?? existing.sectionsJson,
        patch.markdown ?? existing.markdown,
        patch.dataHash !== undefined ? patch.dataHash : existing.dataHash,
        patch.pushesJson !== undefined ? patch.pushesJson : existing.pushesJson,
        patch.error !== undefined ? patch.error : existing.error,
        id
      )
  },

  getRun(id: string): ReportDocRunRow | undefined {
    const row = getDb().prepare(`SELECT * FROM reportdoc_run WHERE id = ?`).get(id) as RawRun | undefined
    return row ? toRun(row) : undefined
  },

  listRuns(reportDocId: string, limit = 20): ReportDocRunRow[] {
    return getDb()
      .prepare(
        `SELECT * FROM reportdoc_run WHERE report_doc_id = ? ORDER BY started_at DESC LIMIT ?`
      )
      .all(reportDocId, limit)
      .map((row) => toRun(row as RawRun))
  }
}
