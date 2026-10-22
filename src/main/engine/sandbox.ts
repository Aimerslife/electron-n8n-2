/**
 * JS 沙盒。
 *
 * 安全声明（与开发文档 R5 一致）：Node 原生 `vm` **不是安全边界**，
 * 只能防「误用」而非防「恶意逃逸」。因此本沙盒只做三件事：
 *  1. 不注入任何宿主对象（require / process / fs 一律不存在）；
 *  2. 数据进出全部走 JSON 序列化，避免宿主对象引用跨界；
 *  3. 提供超时保护（同步执行受 vm timeout 约束，异步结果再做一层保险）。
 * 面向不可信脚本的进程级隔离属于 P2（utilityProcess / isolated-vm）。
 */
import vm from 'node:vm'

export interface SandboxOptions {
  code: string
  input: unknown
  timeoutMs: number
  onLog: (level: 'log' | 'warn' | 'error', message: string) => void
}

export interface SandboxResult {
  ok: boolean
  value: unknown
  error?: string
  stack?: string
}

function serialize(value: unknown): string {
  try {
    const json = JSON.stringify(value ?? null)
    return json === undefined ? 'null' : json
  } catch {
    return 'null'
  }
}

function formatArg(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

export async function runInSandbox(options: SandboxOptions): Promise<SandboxResult> {
  const timeoutMs = options.timeoutMs > 0 ? options.timeoutMs : 10_000
  const inputJson = serialize(options.input)

  const sandboxConsole = {
    log: (...args: unknown[]) => options.onLog('log', args.map(formatArg).join(' ')),
    info: (...args: unknown[]) => options.onLog('log', args.map(formatArg).join(' ')),
    warn: (...args: unknown[]) => options.onLog('warn', args.map(formatArg).join(' ')),
    error: (...args: unknown[]) => options.onLog('error', args.map(formatArg).join(' '))
  }

  const context = vm.createContext({ __INPUT__: inputJson, console: sandboxConsole })

  // 用 async 包装：允许用户在脚本里直接使用 await；最后 return 的值即节点输出
  const wrapped = `(async () => {\n"use strict";\nconst input = JSON.parse(__INPUT__);\n${options.code}\n})()`

  let pending: unknown
  try {
    pending = vm.runInContext(wrapped, context, {
      timeout: timeoutMs,
      filename: 'workflow-script.js',
      displayErrors: true
    })
  } catch (error) {
    return {
      ok: false,
      value: null,
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined
    }
  }

  // 异步脚本的兜底超时（vm 的 timeout 只管同步段）
  let timer: NodeJS.Timeout | undefined
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`脚本执行超过 ${timeoutMs}ms 被中止`)), timeoutMs)
  })

  try {
    const resolved = await Promise.race([
      Promise.resolve(pending as Promise<unknown>),
      guard
    ])
    return { ok: true, value: normalizeOut(resolved) }
  } catch (error) {
    return {
      ok: false,
      value: null,
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined
    }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** 把 vm 域对象转换为宿主域的纯数据（JSON 可序列化部分） */
function normalizeOut(value: unknown): unknown {
  if (value === undefined) return null
  if (value === null) return null
  const type = typeof value
  if (type === 'string' || type === 'number' || type === 'boolean') return value
  try {
    const json = JSON.stringify(value)
    return json === undefined ? null : JSON.parse(json)
  } catch {
    return String(value)
  }
}
