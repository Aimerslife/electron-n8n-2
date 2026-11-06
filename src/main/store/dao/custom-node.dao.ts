import type { CustomNodeDef } from '@shared/node-spec'
import { getDb } from '../db'

interface CustomNodeRow {
  id: string
  def_json: string
  created_at: string
  updated_at: string
}

function safeParse(raw: string | null | undefined): CustomNodeDef | null {
  if (!raw) return null
  try {
    return JSON.parse(raw) as CustomNodeDef
  } catch {
    return null
  }
}

function mapRow(row: CustomNodeRow): CustomNodeDef {
  // def_json 里冗余存了 id 与时间戳；以列值为准回填，避免手改 JSON 造成漂移
  const def = safeParse(row.def_json)
  return {
    ...(def ?? { name: '（损坏的定义）', description: '', icon: 'code', script: '', timeoutMs: 10000, memoryMb: 512, supportedIn: ['page', 'http', 'script'], fields: [] }),
    id: row.id,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

/** 自定义节点定义（P2 开放）：脚本 + 参数表单，整体 JSON 落盘 */
export const customNodeDao = {
  list(): CustomNodeDef[] {
    const rows = getDb().prepare('SELECT * FROM custom_node ORDER BY updated_at DESC').all() as CustomNodeRow[]
    return rows.map(mapRow)
  },

  get(id: string): CustomNodeDef | null {
    const row = getDb().prepare('SELECT * FROM custom_node WHERE id = ?').get(id) as CustomNodeRow | undefined
    return row ? mapRow(row) : null
  },

  save(def: CustomNodeDef): CustomNodeDef {
    getDb()
      .prepare(
        `INSERT INTO custom_node (id, def_json, created_at, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET def_json = excluded.def_json, updated_at = excluded.updated_at`
      )
      .run(def.id, JSON.stringify(def), def.createdAt, def.updatedAt)
    return def
  },

  remove(id: string): void {
    getDb().prepare('DELETE FROM custom_node WHERE id = ?').run(id)
  }
}
