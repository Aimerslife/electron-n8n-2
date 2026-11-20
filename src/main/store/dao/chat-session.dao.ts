import { getDb } from '../db'

/**
 * AI 聊天会话（历史任务）持久化。渲染层是唯一事实源：内存态会话最新，
 * 落库即整会话 upsert；主进程不解析 turns 内容。
 */

/** 列表瘦列行：刻意不含 turns_json（单会话 JSON 可达 MB 级，列表页不需要正文） */
export interface ChatSessionMetaRow {
  id: string
  title: string
  created_at: number
  updated_at: number
}

export interface ChatSessionFullRow extends ChatSessionMetaRow {
  turns_json: string
}

export const chatSessionDao = {
  /** 最近更新倒序；不含 turns_json */
  list(): ChatSessionMetaRow[] {
    return getDb()
      .prepare(
        'SELECT id, title, created_at, updated_at FROM ai_session ORDER BY updated_at DESC, rowid DESC'
      )
      .all() as ChatSessionMetaRow[]
  },

  get(id: string): ChatSessionFullRow | undefined {
    return getDb()
      .prepare('SELECT id, title, created_at, updated_at, turns_json FROM ai_session WHERE id = ?')
      .get(id) as ChatSessionFullRow | undefined
  },

  save(row: {
    id: string
    title: string
    createdAt: number
    updatedAt: number
    turnsJson: string
  }): void {
    getDb()
      .prepare(
        `INSERT OR REPLACE INTO ai_session (id, title, created_at, updated_at, turns_json)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(row.id, row.title, row.createdAt, row.updatedAt, row.turnsJson)
  },

  remove(id: string): void {
    getDb().prepare('DELETE FROM ai_session WHERE id = ?').run(id)
  }
}
