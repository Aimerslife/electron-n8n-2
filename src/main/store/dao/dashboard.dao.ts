import { getDb } from '../db'

/**
 * M8 数据看板 DAO。
 * layout_json 存 DashboardLayout（卡片数组）；看板是单用户单文件配置，不拆表。
 */

export interface DashboardRow {
  id: string
  name: string
  layoutJson: string
  refreshSec: number
  createdAt: string
  updatedAt: string
}

interface RawRow {
  id: string
  name: string | null
  layout_json: string | null
  refresh_sec: number | null
  created_at: string | null
  updated_at: string | null
}

function toRow(raw: RawRow): DashboardRow {
  return {
    id: raw.id,
    name: raw.name ?? '',
    layoutJson: raw.layout_json ?? '{"widgets":[]}',
    refreshSec: raw.refresh_sec ?? 0,
    createdAt: raw.created_at ?? new Date().toISOString(),
    updatedAt: raw.updated_at ?? raw.created_at ?? new Date().toISOString()
  }
}

export const dashboardDao = {
  list(): DashboardRow[] {
    return getDb()
      .prepare(`SELECT * FROM dashboard ORDER BY updated_at DESC`)
      .all()
      .map((row) => toRow(row as RawRow))
  },

  get(id: string): DashboardRow | undefined {
    const row = getDb()
      .prepare(`SELECT * FROM dashboard WHERE id = ?`)
      .get(id) as RawRow | undefined
    return row ? toRow(row) : undefined
  },

  create(row: DashboardRow): void {
    getDb()
      .prepare(
        `INSERT INTO dashboard (id, name, layout_json, refresh_sec, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(row.id, row.name, row.layoutJson, row.refreshSec, row.createdAt, row.updatedAt)
  },

  update(
    id: string,
    patch: {
      name?: string
      layoutJson?: string
      refreshSec?: number
      updatedAt: string
    }
  ): void {
    const existing = dashboardDao.get(id)
    if (!existing) throw new Error(`看板不存在：${id}`)
    getDb()
      .prepare(
        `UPDATE dashboard
         SET name = ?, layout_json = ?, refresh_sec = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.name ?? existing.name,
        patch.layoutJson ?? existing.layoutJson,
        patch.refreshSec ?? existing.refreshSec,
        patch.updatedAt,
        id
      )
  },

  remove(id: string): void {
    getDb().prepare(`DELETE FROM dashboard WHERE id = ?`).run(id)
  }
}
