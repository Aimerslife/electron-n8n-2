import { getDb } from '../db'

/**
 * M7 数据连接器 DAO。
 * config_json 存类型化配置（不含密码）；mysql 密码存 secret 列（safeStorage 密文）。
 */

export interface DataSourceRow {
  id: string
  name: string
  type: string
  configJson: string
  secret: string | null
  createdAt: string
  updatedAt: string
}

interface RawRow {
  id: string
  name: string | null
  type: string | null
  config_json: string | null
  secret: string | null
  created_at: string | null
  updated_at: string | null
}

function toRow(raw: RawRow): DataSourceRow {
  return {
    id: raw.id,
    name: raw.name ?? '',
    type: raw.type ?? 'file',
    configJson: raw.config_json ?? '{}',
    secret: raw.secret,
    createdAt: raw.created_at ?? new Date().toISOString(),
    updatedAt: raw.updated_at ?? raw.created_at ?? new Date().toISOString()
  }
}

export const dataSourceDao = {
  list(): DataSourceRow[] {
    return getDb()
      .prepare(`SELECT * FROM data_source ORDER BY updated_at DESC`)
      .all()
      .map((row) => toRow(row as RawRow))
  },

  get(id: string): DataSourceRow | undefined {
    const row = getDb()
      .prepare(`SELECT * FROM data_source WHERE id = ?`)
      .get(id) as RawRow | undefined
    return row ? toRow(row) : undefined
  },

  create(row: DataSourceRow): void {
    getDb()
      .prepare(
        `INSERT INTO data_source (id, name, type, config_json, secret, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(row.id, row.name, row.type, row.configJson, row.secret, row.createdAt, row.updatedAt)
  },

  update(
    id: string,
    patch: { name?: string; configJson?: string; secret?: string | null; updatedAt: string }
  ): void {
    const existing = dataSourceDao.get(id)
    if (!existing) throw new Error(`数据源不存在：${id}`)
    getDb()
      .prepare(
        `UPDATE data_source
         SET name = ?, config_json = ?, secret = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.name ?? existing.name,
        patch.configJson ?? existing.configJson,
        patch.secret === undefined ? existing.secret : patch.secret,
        patch.updatedAt,
        id
      )
  },

  remove(id: string): void {
    getDb().prepare(`DELETE FROM data_source WHERE id = ?`).run(id)
  }
}
