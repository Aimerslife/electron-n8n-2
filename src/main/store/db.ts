/**
 * SQLite 连接管理。
 *
 * 关键约束：better-sqlite3 是 CJS 原生模块，而主进程走 ESM，
 * 必须通过 createRequire 加载，否则 `import Database from 'better-sqlite3'`
 * 会因为 Electron ABI 与原生插件的模块格式冲突而失败。
 */
import { createRequire } from 'node:module'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type BetterSqlite3 from 'better-sqlite3'
import { runMigrations } from './migrations'
import { dbLog } from '../utils/logger'

const require = createRequire(import.meta.url)
const SqliteCtor = require('better-sqlite3') as typeof BetterSqlite3

let connection: BetterSqlite3.Database | null = null
let databasePath = ''

export function initDatabase(workspaceDir: string): BetterSqlite3.Database {
  mkdirSync(workspaceDir, { recursive: true })
  databasePath = join(workspaceDir, 'flowpilot.db')

  const db = new SqliteCtor(databasePath)
  db.pragma('journal_mode = WAL')
  // 必须在建表前设置：auto_vacuum 只在库为空时生效，已有库需要 VACUUM 才会切换
  db.pragma('auto_vacuum = INCREMENTAL')
  db.pragma('foreign_keys = ON')
  db.pragma('synchronous = NORMAL')

  runMigrations(db)

  connection = db
  dbLog.info('数据库就绪', { databasePath })
  return db
}

export function getDb(): BetterSqlite3.Database {
  if (!connection) throw new Error('数据库尚未初始化')
  return connection
}

export function getDatabasePath(): string {
  return databasePath
}

export function closeDatabase(): void {
  if (!connection) return
  connection.close()
  connection = null
}
