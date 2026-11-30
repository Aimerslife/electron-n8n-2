/**
 * 数据库空间回收 worker（启动期维护专用）。
 *
 * 为什么单独进程：VACUUM / incremental_vacuum 是同步 SQLite 操作，几百 MB 的库
 * 跑一次要数秒。放在主进程会冻结 IPC 与 UI；放进 worker 用独立连接执行，
 * 主进程事件循环全程不阻塞。
 *
 * 约束：better-sqlite3 是 CJS 原生模块，走 createRequire 加载（与 db.ts 同款）。
 * checkpoint(TRUNCATE) 若被主连接的活动读锁挡住，不抛错 —— VACUUM 已完成，
 * 空间在 WAL 中，下次 checkpoint 会落盘。
 */
import { createRequire } from 'node:module'
import { parentPort, workerData } from 'node:worker_threads'
import type BetterSqlite3 from 'better-sqlite3'

const require = createRequire(import.meta.url)
const SqliteCtor = require('better-sqlite3') as typeof BetterSqlite3

interface WorkerInput {
  dbPath: string
}

function reclaim(dbPath: string): void {
  const db = new SqliteCtor(dbPath, { fileMustExist: true })
  try {
    db.pragma('busy_timeout = 30000')
    const mode = db.pragma('auto_vacuum', { simple: true }) as number
    if (mode === 2) db.pragma('incremental_vacuum')
    else db.exec('VACUUM')
    // 主连接常驻时 TRUNCATE 可能返回 busy；不阻断，VACUUM 的空间回收仍然有效
    try {
      db.pragma('wal_checkpoint(TRUNCATE)')
    } catch {
      // 下次启动或关闭连接时会再 checkpoint，空间已在 WAL 中不会丢失
    }
  } finally {
    db.close()
  }
}

const input = workerData as WorkerInput
try {
  reclaim(input.dbPath)
  parentPort?.postMessage({ ok: true })
} catch (error) {
  parentPort?.postMessage({
    ok: false,
    error: error instanceof Error ? error.message : String(error)
  })
}
