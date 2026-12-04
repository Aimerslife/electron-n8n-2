/**
 * tabular.worker 的主线程客户端：常驻单例 + 请求-响应关联 + 崩溃自愈。
 *
 * 设计：
 *  - worker 常驻（不逐请求新建/terminate）：xlsx 解析缓存活着才有意义；
 *  - 所有请求带自增 reqId，响应按 id 回填 pending；
 *  - 单请求 60s 超时（网络慢于解析）；超时即认为 worker 已不可靠 → 整体重建；
 *  - worker 崩溃/重建失败不抛给业务：调用方捕获后走主进程同步回退路径，
 *    解析慢一点可接受，不能让看板整页报错。
 */
import { Worker } from 'node:worker_threads'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BoardQueryRequest, WidgetBind } from '@shared/types'
import type { BoardResultSet } from '@shared/board-data'
import { mainLog } from '../utils/logger'

const REQUEST_TIMEOUT_MS = 60_000
/** worker 启动握手超时：模块初始化卡死时不无限等待，置 broken 走主进程回退 */
const READY_TIMEOUT_MS = 15_000

function workerPath(): string {
  return join(dirname(fileURLToPath(import.meta.url)), 'tabular.worker.js')
}

export interface TabularParseInput {
  type: 'file' | 'webdav'
  config: Record<string, unknown>
  password: string
  maxRows: number
}

interface PendingEntry {
  resolve: (value: { value?: unknown; total?: number }) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

let worker: Worker | null = null
let workerBroken = false // 崩溃且重建失败后置位：本进程内不再尝试，全走回退
let nextReqId = 0
const pending = new Map<number, PendingEntry>()

function terminateWorker(): void {
  if (!worker) return
  const w = worker
  worker = null
  for (const [, entry] of pending) {
    clearTimeout(entry.timer)
    entry.reject(new Error('解析 worker 已终止'))
  }
  pending.clear()
  void w.terminate()
}

function spawnWorker(): Promise<Worker> {
  const script = workerPath()
  if (!existsSync(script)) return Promise.reject(new Error('worker 产物不存在'))
  return new Promise((resolve, reject) => {
    let w: Worker
    try {
      // worker 产物是 ESM（项目 type:module）；@types/node 22 未声明 type 字段，结构兼容绕过
      w = new Worker(script, { type: 'module' } as ConstructorParameters<typeof Worker>[1] & { type: 'module' })
    } catch (error) {
      reject(error)
      return
    }
    const onFirstMessage = (): void => {
      cleanup()
      resolve(w)
    }
    const onFirstError = (error: Error): void => {
      cleanup()
      reject(error)
    }
    const cleanup = (): void => {
      clearTimeout(readyTimer)
      w.off('message', onFirstMessage)
      w.off('error', onFirstError)
    }
    // 握手：worker 启动即发 { ready:true }；超时视为启动失败（调用方置 broken 走回退）
    const readyTimer = setTimeout(() => onFirstError(new Error('worker 握手超时')), READY_TIMEOUT_MS)
    w.once('message', onFirstMessage)
    w.once('error', onFirstError)
  })
}

async function ensureWorker(): Promise<Worker> {
  if (workerBroken) throw new Error('解析 worker 不可用')
  if (worker) return worker
  try {
    worker = await spawnWorker()
    worker.on('message', (msg: { reqId: number; ok: boolean; value?: unknown; total?: number; error?: string }) => {
      const entry = pending.get(msg.reqId)
      if (!entry) return
      pending.delete(msg.reqId)
      clearTimeout(entry.timer)
      if (msg.ok) entry.resolve({ value: msg.value, total: msg.total })
      else entry.reject(new Error(msg.error ?? 'worker 解析失败'))
    })
    worker.on('error', (error) => {
      mainLog.warn('表格解析 worker 崩溃，本次走主进程回退', error.message)
      terminateWorker()
    })
    worker.on('exit', () => {
      if (worker) terminateWorker()
    })
    return worker
  } catch (error) {
    workerBroken = true
    mainLog.warn('表格解析 worker 启动失败，后续走主进程回退', error instanceof Error ? error.message : String(error))
    throw error instanceof Error ? error : new Error(String(error))
  }
}

interface WorkerSource {
  type: 'file' | 'webdav'
  config: Record<string, unknown>
  password: string
}

async function callWorker(input: {
  source?: WorkerSource
  parse?: TabularParseInput
  request?: { widgetId: string; query: BoardQueryRequest['query']; bind: WidgetBind }
}): Promise<{ value?: unknown; total?: number }> {
  const w = await ensureWorker()
  const reqId = ++nextReqId
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(reqId)
      // 超时说明 worker 卡死（同步解析无法中断）→ 整体重建，新请求走新路
      mainLog.warn('表格解析 worker 请求超时，重建 worker')
      terminateWorker()
      reject(new Error('解析超时'))
    }, REQUEST_TIMEOUT_MS)
    pending.set(reqId, { resolve, reject, timer })
    w.postMessage(
      input.parse
        ? { kind: 'parse', reqId, ...input.parse }
        : { kind: 'query', reqId, source: input.source, request: input.request }
    )
  })
}

/** 表格数据源单卡看板取数：成功返回结果集；worker 不可用/超时返回 null 由调用方回退 */
export async function boardQueryViaWorker(
  source: WorkerSource,
  request: BoardQueryRequest
): Promise<BoardResultSet | null> {
  try {
    const result = await callWorker({ source, request: request as never })
    if (result.value && typeof result.value === 'object') return result.value as BoardResultSet
    return null
  } catch {
    return null
  }
}

/** 供未来其它调用方使用的通用行集读取（当前主路径在 dashboard.service） */
export async function parseTabularViaWorker(input: TabularParseInput): Promise<{ value: unknown; total: number } | null> {
  try {
    const result = await callWorker({ parse: input })
    return { value: result.value ?? null, total: result.total ?? 0 }
  } catch {
    return null
  }
}
