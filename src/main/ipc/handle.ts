import { ipcMain } from 'electron'
import type { ZodType } from 'zod'
import type { ApiMap } from '@shared/api'
import type { IpcResult } from '@shared/types'
import { mainLog } from '../utils/logger'

/** 已注册的通道，用于把「重复注册」拦在这里而不是等 Electron 抛模糊错误 */
const registered = new Set<string>()

/**
 * 统一的 IPC 注册器：
 *  1. 集中做 zod 入参校验（渲染层的类型在运行时不存在）；
 *  2. 统一把异常折叠成 `{ ok: false, error }`，避免 Electron 的错误序列化把堆栈糊成一坨；
 *  3. 统一记录失败日志，便于 M10 之外的主进程排障。
 *
 * 通道断言（必须有）：`CH` 是 `as const` 对象，引用了不存在的键在**运行时**是 `undefined`，
 * 而 esbuild 只转译不做类型检查 —— 一次漏改 channels.ts 就会变成
 * `Attempted to register a second handler for 'undefined'`，堆栈里完全看不出是哪个通道。
 * 这里前置断言，把「静默 undefined」变成一句能直接定位的错误。
 */
export function handle<K extends keyof ApiMap>(
  channel: K,
  handler: (payload: ApiMap[K]['req']) => Promise<ApiMap[K]['res']> | ApiMap[K]['res'],
  schema?: ZodType
): void {
  if (typeof channel !== 'string' || !channel) {
    throw new Error(
      `IPC 通道常量缺失（解析为 ${String(channel)}）：CH 里没有这个键或拼写不一致，请核对 src/shared/channels.ts`
    )
  }
  if (registered.has(channel)) {
    throw new Error(`IPC 通道重复注册：${channel}（同一通道只能 handle 一次）`)
  }
  registered.add(channel)

  ipcMain.handle(channel as string, async (_event, raw): Promise<IpcResult<ApiMap[K]['res']>> => {
    try {
      const payload = (schema ? schema.parse(raw ?? {}) : raw) as ApiMap[K]['req']
      const data = await handler(payload)
      return { ok: true, data }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      mainLog.error(`IPC 调用失败：${String(channel)}`, message)
      return { ok: false, error: message }
    }
  })
}
