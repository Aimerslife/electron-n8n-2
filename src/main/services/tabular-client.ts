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
/**
 * 启动中的 worker 单飞闸：看板一次打开会并发下发 7 张卡的查询，若只判 `if (worker)`
 * 再各自 await spawnWorker()，7 个调用会同时看到 worker===null 而各起一个 worker
 * （实测：7 个实例、RSS 71MB → 3858MB、7 次重复解析同一 xlsx，CPU 打满数秒）。
 * 用同一个 promise 收敛成「只启动一次，全部复用」。
 */
let workerStarting: Promise<Worker> | null = null
/** worker 世代号：terminate/重建时自增，迟到的 spawn 结果据此自灭，避免复活旧 worker */
let workerGeneration = 0
let workerBroken = false // 崩溃且重建失败后置位：本进程内不再尝试，全走回退
let workerOomBroken = false // worker 曾内存超限：表格大文件的取数只允许报错，禁止主进程回退
let nextReqId = 0
const pending = new Map<number, PendingEntry>()

function terminateWorker(rejectMsg = '解析 worker 已终止'): void {
  workerGeneration++
  if (!worker) return
  const w = worker
  worker = null
  for (const [, entry] of pending) {
    clearTimeout(entry.timer)
    entry.reject(new Error(rejectMsg))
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
      // resourceLimits 必须设置：Electron 下 worker isolate 堆耗尽会把整个主进程
      // FATAL abort（exit 134；NODE_OPTIONS 对 worker isolate 基本无效，4192→仅4480MB）。
      // 设上限后 OOM 降级为 error 事件 + 本请求拒绝 → 调用方走主进程同步回退，应用不退出。
      // 上限刻意低于主进程 isolate（4GB）：大文件先在「可优雅恢复」的位置失败。
      w = new Worker(script, {
        type: 'module',
        resourceLimits: { maxOldGenerationSizeMb: 2048, maxYoungGenerationSizeMb: 64 }
      } as ConstructorParameters<typeof Worker>[1] & { type: 'module' })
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
  // 单飞：并发首请求共享同一次启动，绝不各起一个 worker
  if (!workerStarting) {
    workerStarting = startWorker().finally(() => {
      workerStarting = null
    }) as Promise<Worker>
  }
  return workerStarting
}

/** 实际启动 + 挂监听；只由 ensureWorker 的单飞闸调用一次 */
async function startWorker(): Promise<Worker> {
  try {
    for (;;) {
      const generation = workerGeneration
      const w = await spawnWorker()
      // 启动期间被 terminate（重建/退出）过：迟到的实例不复活，丢弃后重启一次
      if (generation !== workerGeneration) {
        void w.terminate()
        continue
      }
      w.on('message', (msg: { reqId: number; ok: boolean; value?: unknown; total?: number; error?: string }) => {
        const entry = pending.get(msg.reqId)
        if (!entry) return
        pending.delete(msg.reqId)
        clearTimeout(entry.timer)
        if (msg.ok) entry.resolve({ value: msg.value, total: msg.total })
        else entry.reject(new Error(msg.error ?? 'worker 解析失败'))
      })
      w.on('error', (error) => {
        // OOM 专项：Electron 下 worker isolate 堆耗尽会升级成整个主进程 FATAL abort
        // （resourceLimits 已把 worker 侧变成可捕获的 error 事件）。置 OOM 记号后
        // 同类表格查询只允许报错——绝不能回主进程再跑一遍（主 isolate 爆堆 = 134 退出）。
        if (/OUT_OF_MEMORY|heap out of memory/i.test(error.message)) {
          mainLog.warn('表格解析 worker 内存超限，同类大文件取数改为直接报错（不再走主进程回退）', error.message)
          // 进行中请求的拒绝文案必须带 OOM 标记：否则首次爆堆时这些请求会被
          // 当成普通「worker 不可用」而走主进程同步回退，同一大文件在主 isolate
          // 再爆一次堆 = 应用整体退出（首爆洞，2026-12-09 上午崩溃的实锤路径）。
          terminateWorker('TABULAR_WORKER_OOM: 解析 worker 内存超限')
          workerOomBroken = true
          return
        }
        mainLog.warn('表格解析 worker 崩溃，本次走主进程回退', error.message)
        terminateWorker()
      })
      w.on('exit', () => {
        if (worker === w) terminateWorker()
      })
      worker = w
      return w
    }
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
  /** join 步骤右侧行集（主进程预读后随请求下发，worker 内不读数据源） */
  joins?: Record<string, Array<Record<string, unknown>>>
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
        : { kind: 'query', reqId, source: input.source, request: input.request, joins: input.joins }
    )
  })
}

/**
 * 表格数据源单卡看板取数：成功返回结果集；worker 不可用/超时返回 null 由调用方回退。
 * joins：join 预处理步骤的右侧行集（主进程 resolveJoinSources 预读，结构化克隆下发）。
 *
 * OOM 特判：worker 曾内存超限（workerOomBroken 置位）或本请求随首次爆堆被终止
 * （reject 文案带 TABULAR_WORKER_OOM 前缀）时上抛特殊错误，让数据层把该查询
 * 标记为超限源——绝不能再走主进程同步回退（主 isolate 爆堆就是进程级 FATAL，
 * 整个应用 134 退出，这正是本次崩溃要阻断的链路）。
 */
export async function boardQueryViaWorker(
  source: WorkerSource,
  request: BoardQueryRequest,
  joins?: Record<string, Array<Record<string, unknown>>>
): Promise<BoardResultSet | null> {
  try {
    if (workerOomBroken) throw new Error('TABULAR_WORKER_OOM')
    const result = await callWorker({ source, request: request as never, joins })
    if (result.value && typeof result.value === 'object') return result.value as BoardResultSet
    return null
  } catch (error) {
    // OOM 记号在位/本请求被 OOM 终止时把信号上抛：数据层据此直接报错，不走主进程同步回退
    if (error instanceof Error && error.message.includes('TABULAR_WORKER_OOM'))
      throw new Error('TABULAR_WORKER_OOM', { cause: error })
    return null
  }
}

/** 供未来其它调用方使用的通用行集读取（当前主路径在 dashboard.service） */
export async function parseTabularViaWorker(input: TabularParseInput): Promise<{ value: unknown; total: number } | null> {
  try {
    if (workerOomBroken) throw new Error('TABULAR_WORKER_OOM')
    const result = await callWorker({ parse: input })
    return { value: result.value ?? null, total: result.total ?? 0 }
  } catch (error) {
    if (error instanceof Error && error.message.includes('TABULAR_WORKER_OOM'))
      throw new Error('TABULAR_WORKER_OOM', { cause: error })
    return null
  }
}
