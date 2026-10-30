/**
 * JS 沙盒。
 *
 * 安全声明（与开发文档 R5 一致）：Node 原生 `vm` **不是安全边界**，
 * 只能防「误用」而非防「恶意逃逸」。因此本沙盒只做三件事：
 *  1. 不注入任何宿主对象（require / process / fs 一律不存在）；
 *  2. 数据进出全部走 JSON 序列化，避免宿主对象引用跨界；
 *  3. 提供超时与内存保护 —— 内存上限靠子进程 `--max-old-space-size` 硬限堆，
 *     超限由 V8 直接终止子进程（文档 M8 的 memoryMb 落地）。
 *
 * 默认走子进程执行（ELECTRON_RUN_AS_NODE 手法，与浏览器下载服务同款）；
 * 子进程拉不起来时回退进程内 vm（只剩超时保护，不带内存上限）。
 */
import { spawn } from 'node:child_process'
import vm from 'node:vm'

export interface SandboxOptions {
  code: string
  input: unknown
  /** 内置数据源读取结果：未配置数据源时为 null（脚本里通过 source 访问） */
  source?: unknown
  timeoutMs: number
  /** 堆内存上限（MB）；0 / 未填 = 不限制（node-spec 的提示语义） */
  memoryMb?: number
  onLog: (level: 'log' | 'warn' | 'error', message: string) => void
}

export interface SandboxResult {
  ok: boolean
  value: unknown
  error?: string
  stack?: string
}

/** 子进程模式给启动与通信留的缓冲：总闸 = timeoutMs + BUFFER */
const SPAWN_BUFFER_MS = 2000

/** 子进程脚本上限：超过就强制截断到默认值，防止误填 0 把宿主机拖死 */
const MEMORY_MB_MAX = 4096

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

/**
 * 子进程里跑的执行体（-e 代码，保持极简、不依赖任何项目模块）：
 * stdin 收任务 JSON → 受限 vm 里执行 → stdout 按 NDJSON 回传日志与结果。
 * 同步死循环由 vm timeout 兜底；异步挂死由父进程超时 kill；堆超限由 V8 fatal。
 */
const CHILD_CODE = `
let raw = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (c) => { raw += c })
process.stdin.on('end', () => {
  // node 在 event loop 空时会带着 pending promise 直接退出（code 0），
  // 常驻定时器把进程钉住（异步挂起时由父进程总闸 kill），结果发出后再显式退出
  const keep = setInterval(() => {}, 2147483647)
  const done = (obj) => {
    clearInterval(keep)
    try { process.stdout.write(JSON.stringify(obj) + '\\n') } catch {}
    // 给管道 flush 留一点时间（Windows 管道 write 是异步的）
    setTimeout(() => process.exit(0), 50)
  }
  const fmt = (v) => { if (typeof v === 'string') return v; try { return JSON.stringify(v) } catch { return String(v) } }
  let task
  try { task = JSON.parse(raw) } catch { done({ t: 'result', ok: false, error: '任务载荷解析失败' }); return }
  const vm = require('node:vm')
  const onLog = (level) => (...args) => {
    try { process.stdout.write(JSON.stringify({ t: 'log', level, message: args.map(fmt).join(' ') }) + '\\n') } catch {}
  }
  try {
    // input / source 以 JSON 字符串注入：vm 里 JSON.parse 得到本 realm 的对象，
    // 避免「跨 context 数组」让用户脚本里的 instanceof / 方法调用出现怪异行为
    const context = vm.createContext({
      __INPUT__: JSON.stringify(task.input ?? null),
      __SOURCE__: JSON.stringify(task.source ?? null),
      console: { log: onLog('log'), info: onLog('log'), warn: onLog('warn'), error: onLog('error') }
    })
    const wrapped = '(async () => {\\n"use strict";\\nconst input = JSON.parse(__INPUT__);\\nconst source = JSON.parse(__SOURCE__);\\n' + task.code + '\\n})()'
    vm.runInContext(wrapped, context, { timeout: task.timeoutMs, filename: 'workflow-script.js', displayErrors: true })
      .then(
        (value) => {
          let out = null
          if (value !== undefined && value !== null) {
            const type = typeof value
            if (type === 'string' || type === 'number' || type === 'boolean') out = value
            else { try { out = JSON.parse(JSON.stringify(value)) } catch { out = String(value) } }
          }
          done({ t: 'result', ok: true, value: out })
        },
        (e) => done({ t: 'result', ok: false, error: String((e && e.message) || e), stack: e && e.stack })
      )
  } catch (e) {
    done({ t: 'result', ok: false, error: String((e && e.message) || e), stack: e && e.stack })
  }
})
`

interface ChildLog {
  t: 'log'
  level: 'log' | 'warn' | 'error'
  message: string
}

interface ChildResult {
  t: 'result'
  ok: boolean
  value?: unknown
  error?: string
  stack?: string
}

function runInSandboxChild(options: SandboxOptions, timeoutMs: number): Promise<SandboxResult> {
  const args: string[] = ['-e', CHILD_CODE]
  const memoryMb = Math.round(options.memoryMb ?? 0)
  if (memoryMb > 0) {
    args.unshift(`--max-old-space-size=${Math.min(memoryMb, MEMORY_MB_MAX)}`)
  }

  return new Promise((resolve) => {
    let child
    try {
      child = spawn(process.execPath, args, {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      })
    } catch {
      resolve({ ok: false, value: null, error: 'SANDBOX_SPAWN_FAILED' })
      return
    }

    let buffer = ''
    let stderrTail = ''
    let stderrHasOom = false
    let settled = false

    const finish = (result: SandboxResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }

    // 总闸：vm timeout 管同步段；异步挂死或子进程卡住由这里 kill
    const timer = setTimeout(() => {
      child.kill()
      finish({ ok: false, value: null, error: `脚本执行超过 ${timeoutMs}ms 被中止` })
    }, timeoutMs + SPAWN_BUFFER_MS)

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk
      let index = buffer.indexOf('\n')
      while (index >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (line) {
          try {
            const msg = JSON.parse(line) as ChildLog | ChildResult
            if (msg.t === 'log') options.onLog(msg.level, msg.message)
            else if (msg.t === 'result') finish({ ok: msg.ok, value: normalizeOut(msg.value), error: msg.error, stack: msg.stack })
          } catch {
            // 子进程里的非协议输出（如 node 警告）：丢弃即可
          }
        }
        index = buffer.indexOf('\n')
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      // V8 的 OOM 报告很长，tail 截断会把 FATAL 头挤掉 —— 归因用累积标志而不是 tail 匹配
      if (/heap out of memory|Reached heap limit|out of memory/i.test(chunk)) stderrHasOom = true
      stderrTail = (stderrTail + chunk).slice(-600)
    })
    child.on('error', () => finish({ ok: false, value: null, error: 'SANDBOX_SPAWN_FAILED' }))
    child.on('close', (code) => {
      // 有结果行就按结果算（正常路径）；无结果却异常退出 → 大概率是堆超限 fatal
      if (settled) return
      if (code === 0) {
        finish({ ok: false, value: null, error: '脚本未返回结果' })
        return
      }
      if (stderrHasOom) {
        finish({
          ok: false,
          value: null,
          error: memoryMb > 0 ? `脚本内存超限（>${Math.min(memoryMb, MEMORY_MB_MAX)}MB）被中止` : '脚本内存超限被中止'
        })
        return
      }
      finish({ ok: false, value: null, error: stderrTail.trim().split('\n').pop() || `沙盒子进程异常退出（${code ?? '未知'}）` })
    })

    // 任务载荷只序列化一层；子进程内再以 JSON 字符串注入 vm，保证跨 realm 数据隔离
    child.stdin.write(
      serialize({ code: options.code, input: options.input, source: options.source ?? null, timeoutMs })
    )
    child.stdin.end()
  })
}

/** 进程内回退路径：只有超时保护（原实现） */
async function runInSandboxInProcess(options: SandboxOptions, timeoutMs: number): Promise<SandboxResult> {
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

export async function runInSandbox(options: SandboxOptions): Promise<SandboxResult> {
  const timeoutMs = options.timeoutMs > 0 ? options.timeoutMs : 10_000
  const logs: Array<{ level: 'log' | 'warn' | 'error'; message: string }> = []
  const childOptions: SandboxOptions = { ...options, onLog: (level, message) => logs.push({ level, message }) }

  const childResult = await runInSandboxChild(childOptions, timeoutMs)
  if (childResult.error !== 'SANDBOX_SPAWN_FAILED') {
    for (const item of logs) options.onLog(item.level, item.message)
    return childResult
  }

  // 子进程拉不起来（罕见环境）：回退进程内 vm，只剩超时保护
  return runInSandboxInProcess(options, timeoutMs)
}
