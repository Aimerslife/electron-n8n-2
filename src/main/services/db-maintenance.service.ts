/**
 * 启动期数据库维护调度：把 VACUUM 放到独立 worker 线程，
 * 主进程只负责发任务与收结果，不再因为几百 MB 的库阻塞事件循环。
 */
import { Worker } from 'node:worker_threads'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getDatabasePath } from '../store/db'
import { mainLog } from '../utils/logger'

/** worker bundle 路径：与主入口同目录，由 electron.vite.config.ts 的独立 input 产出 */
function workerPath(): string {
  return join(dirname(fileURLToPath(import.meta.url)), 'db-maintenance.worker.js')
}

/**
 * 异步回收空闲页。返回 Promise，调用方不 await 也能安全 fire-and-forget。
 * worker 产物缺失（dev 模式）或启动失败时降级为「跳过回收」，不影响主流程 —— 空间回收是纯优化。
 */
export function reclaimSpaceAsync(): Promise<void> {
  return new Promise((resolve) => {
    const script = workerPath()
    if (!existsSync(script)) {
      mainLog.info('空间回收 worker 产物不存在（开发模式），跳过本次维护')
      resolve()
      return
    }
    let worker: Worker
    try {
      // worker 产物是 ESM（项目 type:module），运行时必须带 type:'module'；
      // @types/node 22 的 WorkerOptions 未声明该字段，用结构兼容的联合类型绕过。
      // resourceLimits 必须设置：Electron 下 worker isolate 堆耗尽会把整个主进程
      // FATAL abort（exit 134），设上限后降级为 error 事件 → done(false) 跳过本次回收。
      worker = new Worker(script, {
        type: 'module',
        resourceLimits: { maxOldGenerationSizeMb: 2048, maxYoungGenerationSizeMb: 64 },
        workerData: { dbPath: getDatabasePath() }
      } as ConstructorParameters<typeof Worker>[1] & { type: 'module' })
    } catch (error) {
      mainLog.warn('空间回收 worker 启动失败，跳过本次维护', error)
      resolve()
      return
    }
    let settled = false
    const done = (ok: boolean, error?: string): void => {
      if (settled) return
      settled = true
      void worker.terminate()
      if (ok) mainLog.info('数据库空间回收完成')
      else mainLog.warn('数据库空间回收未完成', error)
      resolve()
    }
    worker.once('message', (result: { ok: boolean; error?: string }) => {
      done(result.ok, result.error)
    })
    worker.once('error', (error) => done(false, error.message))
    worker.once('exit', () => done(true))
  })
}
