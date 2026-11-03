import type { HttpCacheRecord } from '@shared/types'
import { getDb } from '../db'
import { nowIso } from '../../utils/id'

/**
 * 请求流响应缓存（M5）。
 *
 * 设计取舍：
 *  - 存 SQLite 而不是内存 —— 缓存的意义在于「短时间内重复运行不必再打接口」，
 *    进程重启后仍然有效才符合直觉（token、字典表尤其明显）。
 *  - 存**整个节点输出**（status/body/headers/cookies/raw + 输出映射），命中时原样返回，
 *    下游拿到的数据与上一次完全一致，不需要任何额外拼装。
 *  - 过期时间用毫秒时间戳，读取时顺手清理过期项，避免表无限增长。
 *
 * 记录契约在 @shared/types（渲染层「缓存数据」栏与执行器共用），这里仅转发导出。
 */
export type { HttpCacheRecord }

interface HttpCacheRow {
  key: string
  method: string
  url: string
  status: number
  output_json: string
  created_at: string
  expires_at: number
}

function mapRow(row: HttpCacheRow): HttpCacheRecord | null {
  try {
    return {
      key: row.key,
      method: row.method,
      url: row.url,
      status: row.status,
      output: JSON.parse(row.output_json) as unknown,
      createdAt: row.created_at,
      expiresAt: row.expires_at
    }
  } catch {
    // 记录损坏就当没有缓存：宁可多发一次请求，也不要让脏数据流进下游
    return null
  }
}

export const httpCacheDao = {
  /** 读取未过期的缓存（expires_at = 0 永不过期）；已过期顺手删掉 */
  getValid(key: string, now = Date.now()): HttpCacheRecord | null {
    const row = getDb().prepare('select * from http_cache where key = ?').get(key) as
      | HttpCacheRow
      | undefined
    if (!row) return null
    if (row.expires_at > 0 && row.expires_at <= now) {
      httpCacheDao.remove(key)
      return null
    }
    return mapRow(row)
  },

  set(entry: HttpCacheRecord): void {
    getDb()
      .prepare(
        `insert into http_cache (key, method, url, status, output_json, created_at, expires_at)
         values (@key, @method, @url, @status, @outputJson, @createdAt, @expiresAt)
         on conflict(key) do update set
           method = @method, url = @url, status = @status,
           output_json = @outputJson, created_at = @createdAt, expires_at = @expiresAt`
      )
      .run({
        key: entry.key,
        method: entry.method,
        url: entry.url,
        status: entry.status,
        outputJson: JSON.stringify(entry.output ?? null),
        createdAt: entry.createdAt || nowIso(),
        expiresAt: entry.expiresAt
      })
  },

  remove(key: string): void {
    getDb().prepare('delete from http_cache where key = ?').run(key)
  },

  /** 清理所有已过期记录（写入前调用，成本可控）；expires_at = 0 的永久缓存不清理 */
  prune(now = Date.now()): void {
    getDb().prepare('delete from http_cache where expires_at > 0 and expires_at <= ?').run(now)
  },

  /** 全量列表（最新在前，上限 100 条）：供编辑器「缓存数据」栏展示；读取时顺手清理过期项 */
  list(now = Date.now()): HttpCacheRecord[] {
    httpCacheDao.prune(now)
    const rows = getDb()
      .prepare('select * from http_cache order by created_at desc limit 100')
      .all() as HttpCacheRow[]
    return rows.map(mapRow).filter((row): row is HttpCacheRecord => row !== null)
  }
}
