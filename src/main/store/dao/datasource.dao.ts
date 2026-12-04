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
  /** 最近一次连接测试（卡片健康徽标）；null = 从未测过 */
  lastTestAt: string | null
  lastTestOk: number | null
  lastTestMessage: string | null
  lastTestLatencyMs: number | null
  createdAt: string
  updatedAt: string
}

interface RawRow {
  id: string
  name: string | null
  type: string | null
  config_json: string | null
  secret: string | null
  last_test_at: string | null
  last_test_ok: number | null
  last_test_message: string | null
  last_test_latency_ms: number | null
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
    lastTestAt: raw.last_test_at,
    lastTestOk: raw.last_test_ok,
    lastTestMessage: raw.last_test_message,
    lastTestLatencyMs: raw.last_test_latency_ms,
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
    patch: {
      name?: string
      configJson?: string
      secret?: string | null
      lastTestAt?: string | null
      lastTestOk?: boolean | null
      lastTestMessage?: string | null
      lastTestLatencyMs?: number | null
      updatedAt: string
    }
  ): void {
    const existing = dataSourceDao.get(id)
    if (!existing) throw new Error(`数据源不存在：${id}`)
    getDb()
      .prepare(
        `UPDATE data_source
         SET name = ?, config_json = ?, secret = ?,
             last_test_at = ?, last_test_ok = ?, last_test_message = ?, last_test_latency_ms = ?,
             updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.name ?? existing.name,
        patch.configJson ?? existing.configJson,
        patch.secret === undefined ? existing.secret : patch.secret,
        patch.lastTestAt === undefined ? existing.lastTestAt : patch.lastTestAt,
        patch.lastTestOk === undefined
          ? existing.lastTestOk
          : patch.lastTestOk === null
            ? null
            : patch.lastTestOk
              ? 1
              : 0,
        patch.lastTestMessage === undefined ? existing.lastTestMessage : patch.lastTestMessage,
        patch.lastTestLatencyMs === undefined ? existing.lastTestLatencyMs : patch.lastTestLatencyMs,
        patch.updatedAt,
        id
      )
  },

  remove(id: string): void {
    getDb().prepare(`DELETE FROM data_source WHERE id = ?`).run(id)
  }
}
