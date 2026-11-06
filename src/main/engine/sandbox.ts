/**
 * JS 沙盒。
 *
 * 安全声明（与开发文档 R5 一致）：Node 原生 `vm` **不是安全边界**，
 * 只能防「误用」而非防「恶意逃逸」。因此本沙盒只做三件事：
 *  1. 不注入任何宿主对象（require / process / fs 一律不存在）；
 *     唯一例外是**白名单纯计算库**（lodash / dayjs / nanoid）：运行时读取它们的
 *     UMD 产物源码（asar 内文件由主进程 fs 支持，读一次后缓存），在沙箱子进程的
 *     主 realm 初始化后注入，不经 require、不给脚本任何宿主能力；
 *  2. 数据进出全部走 JSON 序列化，避免宿主对象引用跨界；
 *  3. 提供超时与内存保护 —— 内存上限靠子进程 `--max-old-space-size` 硬限堆，
 *     超限由 V8 直接终止子进程（文档 M8 的 memoryMb 落地）。
 *
 * 默认走子进程执行（ELECTRON_RUN_AS_NODE 手法，与浏览器下载服务同款）；
 * 子进程拉不起来时回退进程内 vm（只剩超时保护，不带内存上限）。
 */
import { spawn } from 'node:child_process'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import {
  HARD_TIMEOUT_MS,
  clampBackground,
  clampScale,
  clampViewportWidth,
  renderToPngFile
} from './html2png-core'

/**
 * 沙箱内置库白名单：设置页「脚本环境」展示与实际注入共用这一份。
 * version 由 info.service 用 packageVersion 补齐。
 */
export const SANDBOX_LIBS: Array<{ name: string; globalName: string }> = [
  { name: 'lodash', globalName: '_' },
  { name: 'dayjs', globalName: 'dayjs' },
  { name: 'nanoid', globalName: 'nanoid' }
]

export interface SandboxOptions {
  code: string
  input: unknown
  /** 内置数据源读取结果：未配置数据源时为 null（脚本里通过 source 访问） */
  source?: unknown
  /** 节点配置参数（自定义节点）：config 平铺键值，脚本里通过 params 访问 */
  params?: unknown
  /**
   * 循环体上下文：当前迭代项（含引擎注入的 __index），脚本里通过 $item 访问。
   * 存在的意义：循环体里非首节点的 input 是上游输出，拿不到迭代数据 ——
   * 「提取页面行文本 → 脚本按 $item.orderNo 找行号」这类联动依赖它。
   */
  item?: unknown
  timeoutMs: number
  /** 堆内存上限（MB）；0 / 未填 = 不限制（node-spec 的提示语义） */
  memoryMb?: number
  onLog: (level: 'log' | 'warn' | 'error', message: string) => void
  /**
   * 提供时给脚本注入 `html2png(html, opts)` 内建 API：HTML 在主进程离屏窗口
   * 渲染成 PNG，落盘到该目录；返回 { image, path, width, height }。
   * 子进程模式经 stdin/stdout RPC 桥回主进程执行（数据全程 JSON 序列化）。
   */
  downloadDir?: string
  /** 运行中止信号：传导给进行中的 html2png 渲染（销毁离屏窗口） */
  signal?: AbortSignal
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
 * 白名单库初始化脚本：在同一 realm 求值，返回 { _, dayjs, nanoid }。
 * lodash / dayjs 以传参 module、exports 的方式命中各自 UMD 的 CJS 分支；
 * nanoid 用同算法的内联实现（默认字母表、21 位）。
 * 子进程经任务载荷（stdin）拿到它 —— 库源码约 80KB，放 -e 命令行会撞上
 * Windows 命令行长度上限；进程内回退路径直接引用模块常量。
 * （用数组拼接而非模板字符串书写，避免嵌入的库源码干扰外层模板。）
 */
let libsInitCache: string | null = null

function loadSandboxLibsInit(): string {
  if (libsInitCache) return libsInitCache
  const req = createRequire(import.meta.url)
  const lodashSrc = readFileSync(req.resolve('lodash/lodash.min.js'), 'utf8')
  const dayjsSrc = readFileSync(req.resolve('dayjs/dayjs.min.js'), 'utf8')
  libsInitCache = [
  '(function () {',
  '  var out = {}',
  '  var mod1 = { exports: {} }',
  '  ;(function (module, exports) {' + lodashSrc + '})(mod1, mod1.exports)',
  '  out._ = mod1.exports',
  '  var mod2 = { exports: {} }',
  '  ;(function (module, exports) {' + dayjsSrc + '})(mod2, mod2.exports)',
  '  out.dayjs = mod2.exports',
  "  var alphabet = '57X6y3wQZNzYjJB2L_10pxbackgroundhimselfUTF-8DEMOGRAPHICSVqvt4KW9'",
  '  out.nanoid = function () {',
  '    var c = globalThis.crypto',
  "    if (!c || !c.getRandomValues) throw new Error('crypto unavailable')",
  '    var bytes = c.getRandomValues(new Uint8Array(21))',
  "    var id = ''",
  '    for (var i = 0; i < 21; i++) id += alphabet[bytes[i] & 63]',
  '    return id',
  '  }',
  '  return out',
  '})()'
  ].join('\n')
  return libsInitCache
}

/**
 * 子进程里跑的执行体（-e 代码，保持极简、不依赖任何项目模块）：
 * stdin 收任务 JSON → 受限 vm 里执行 → stdout 按 NDJSON 回传日志与结果。
 * 同步死循环由 vm timeout 兜底；异步挂死由父进程超时 kill；堆超限由 V8 fatal。
 */
const CHILD_CODE = `
// stdin 行协议：第 1 行 = 任务 JSON；后续行 = html2png RPC 回包 { id, ok, value | error }。
// 行缓冲解析：JSON.stringify 不产生裸换行，按换行符切行安全。
let buf = ''
let taskStarted = false
const pendingCalls = new Map()
let callSeq = 0
// node 在 event loop 空时会带着 pending promise 直接退出（code 0），
// 常驻定时器把进程钉住（异步挂起时由父进程总闸 kill），结果发出后再显式退出
const keep = setInterval(() => {}, 2147483647)
const writeLine = (obj) => {
  try { process.stdout.write(JSON.stringify(obj) + '\\n') } catch {}
}
const fmt = (v) => { if (typeof v === 'string') return v; try { return JSON.stringify(v) } catch { return String(v) } }
const onLog = (level) => (...args) => {
  writeLine({ t: 'log', level, message: args.map(fmt).join(' ') })
}
// 主进程渲染桥：html2png(html, { width, scale, background }) → { image, path, width, height }。
// 实现是子进程本地的普通函数（非宿主对象），渲染经 RPC 在主进程离屏窗口完成
const html2png = (html, opts) => new Promise((resolve, reject) => {
  if (typeof html !== 'string' || !html.trim()) { reject(new Error('html2png：html 必须是非空字符串')); return }
  const id = ++callSeq
  pendingCalls.set(id, { resolve, reject })
  writeLine({ t: 'call', id, html, width: opts && opts.width, scale: opts && opts.scale, background: opts && opts.background })
})
const done = (obj) => {
  clearInterval(keep)
  writeLine(obj)
  // 给管道 flush 留一点时间（Windows 管道 write 是异步的）
  setTimeout(() => process.exit(0), 50)
}
const runTask = (raw) => {
  let task
  try { task = JSON.parse(raw) } catch { done({ t: 'result', ok: false, error: '任务载荷解析失败' }); return }
  const vm = require('node:vm')
  // 白名单内置库：任务载荷里的初始化脚本在主 realm 求值，产物作为 context 全局注入
  let LIBS = {}
  try { LIBS = (new Function('return (' + task.libs + ')'))() } catch { LIBS = {} }
  try {
    // input / source 以 JSON 字符串注入：vm 里 JSON.parse 得到本 realm 的对象，
    // 避免「跨 context 数组」让用户脚本里的 instanceof / 方法调用出现怪异行为
    const context = vm.createContext({
      __INPUT__: JSON.stringify(task.input ?? null),
      __SOURCE__: JSON.stringify(task.source ?? null),
      __PARAMS__: JSON.stringify(task.params ?? null),
      __ITEM__: JSON.stringify(task.item ?? null),
      _: LIBS._,
      dayjs: LIBS.dayjs,
      nanoid: LIBS.nanoid,
      html2png,
      console: { log: onLog('log'), info: onLog('log'), warn: onLog('warn'), error: onLog('error') }
    })
    const wrapped = '(async () => {\\n"use strict";\\nconst input = JSON.parse(__INPUT__);\\nconst source = JSON.parse(__SOURCE__);\\nconst params = JSON.parse(__PARAMS__);\\nconst $item = JSON.parse(__ITEM__);\\n' + task.code + '\\n})()'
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
}
const feed = (chunk) => {
  buf += chunk
  let index = buf.indexOf('\\n')
  while (index >= 0) {
    const line = buf.slice(0, index).trim()
    buf = buf.slice(index + 1)
    if (line) {
      if (!taskStarted) { taskStarted = true; runTask(line) }
      else {
        try {
          const msg = JSON.parse(line)
          const pending = pendingCalls.get(msg.id)
          if (pending) {
            pendingCalls.delete(msg.id)
            if (msg.ok) pending.resolve(msg.value)
            else pending.reject(new Error(String(msg.error || 'html2png 执行失败')))
          }
        } catch {}
      }
    }
    index = buf.indexOf('\\n')
  }
}
process.stdin.setEncoding('utf8')
process.stdin.on('data', feed)
// 兼容旧父进程（写入任务后立即 end）：stdin 关闭时若任务还没跑就用残余缓冲执行
process.stdin.on('end', () => {
  if (!taskStarted && buf.trim()) { taskStarted = true; runTask(buf.trim()); buf = '' }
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

/** 子进程发起的 html2png 调用：渲染回主进程执行，结果经 stdin 回包 */
interface SandboxCall {
  t: 'call'
  id: number
  html: string
  width?: unknown
  scale?: unknown
  background?: unknown
}

function runInSandboxChild(options: SandboxOptions, timeoutMs: number, libsInit: string): Promise<SandboxResult> {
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

    // 渲染中止链：运行被中止 / 沙盒结束时销毁进行中的离屏窗口
    const localAbort = new AbortController()
    const onOuterAbort = () => localAbort.abort()
    options.signal?.addEventListener('abort', onOuterAbort, { once: true })

    const writeCall = (obj: unknown): void => {
      try {
        child.stdin.write(JSON.stringify(obj) + '\n')
      } catch {
        // 管道已关（子进程已退出）：丢弃
      }
    }

    const finish = (result: SandboxResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      localAbort.abort()
      options.signal?.removeEventListener('abort', onOuterAbort)
      child.stdin.destroy()
      resolve(result)
    }

    // 总闸：vm timeout 管同步段；异步挂死或子进程卡住由这里 kill
    // （let：html2png 渲染期间会整体替换为放宽的超时，渲染结束再换回脚本闸）
    let timer = setTimeout(() => {
      child.kill()
      finish({ ok: false, value: null, error: `脚本执行超过 ${timeoutMs}ms 被中止` })
    }, timeoutMs + SPAWN_BUFFER_MS)

    /** 主进程侧执行 html2png：渲染 + 落盘 + 回包；渲染期间放宽总闸（渲染有自己的 90s 硬超时） */
    const handleCall = async (msg: SandboxCall): Promise<void> => {
      if (!options.downloadDir) {
        writeCall({ id: msg.id, ok: false, error: 'html2png 在当前环境不可用（缺少落盘目录）' })
        return
      }
      clearTimeout(timer)
      timer = setTimeout(() => {
        child.kill()
        finish({ ok: false, value: null, error: `脚本执行超过 ${HARD_TIMEOUT_MS + SPAWN_BUFFER_MS}ms 被中止` })
      }, HARD_TIMEOUT_MS + SPAWN_BUFFER_MS)
      try {
        const out = await renderToPngFile({
          html: String(msg.html ?? ''),
          viewportWidth: clampViewportWidth(msg.width),
          scale: clampScale(msg.scale),
          background: clampBackground(msg.background),
          downloadDir: options.downloadDir,
          signal: localAbort.signal,
          onLog: (message) => options.onLog('log', message)
        })
        writeCall({ id: msg.id, ok: true, value: out })
      } catch (error) {
        writeCall({ id: msg.id, ok: false, error: error instanceof Error ? error.message : String(error) })
      } finally {
        // 渲染结束恢复脚本总闸倒计时
        clearTimeout(timer)
        timer = setTimeout(() => {
          child.kill()
          finish({ ok: false, value: null, error: `脚本执行超过 ${timeoutMs}ms 被中止` })
        }, timeoutMs + SPAWN_BUFFER_MS)
      }
    }

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk
      let index = buffer.indexOf('\n')
      while (index >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (line) {
          try {
            const msg = JSON.parse(line) as ChildLog | ChildResult | SandboxCall
            if (msg.t === 'log') options.onLog(msg.level, msg.message)
            else if (msg.t === 'result') finish({ ok: msg.ok, value: normalizeOut(msg.value), error: msg.error, stack: msg.stack })
            else if (msg.t === 'call') void handleCall(msg)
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

    // 任务载荷只序列化一层；子进程内再以 JSON 字符串注入 vm，保证跨 realm 数据隔离。
    // 只写一行不 end：stdin 继续开着，用于回传 html2png 的 RPC 结果
    child.stdin.write(
      serialize({ code: options.code, input: options.input, source: options.source ?? null, params: options.params ?? null, item: options.item ?? null, timeoutMs, libs: libsInit }) + '\n'
    )
  })
}

/** 进程内回退路径：只有超时保护（原实现） */
async function runInSandboxInProcess(options: SandboxOptions, timeoutMs: number, libsInit: string): Promise<SandboxResult> {
  const inputJson = serialize(options.input)

  const sandboxConsole = {
    log: (...args: unknown[]) => options.onLog('log', args.map(formatArg).join(' ')),
    info: (...args: unknown[]) => options.onLog('log', args.map(formatArg).join(' ')),
    warn: (...args: unknown[]) => options.onLog('warn', args.map(formatArg).join(' ')),
    error: (...args: unknown[]) => options.onLog('error', args.map(formatArg).join(' '))
  }

  // 进程内回退意味着主进程直接具备 Electron 能力：提供 downloadDir 时注入真 html2png（免 RPC 桥）
  const sandboxGlobals: Record<string, unknown> = {
    __INPUT__: inputJson,
    __PARAMS__: serialize(options.params),
    __ITEM__: serialize(options.item ?? null),
    console: sandboxConsole
  }
  if (options.downloadDir) {
    sandboxGlobals.html2png = (html: unknown, opts?: { width?: unknown; scale?: unknown; background?: unknown }) =>
      renderToPngFile({
        html: String(html ?? ''),
        viewportWidth: clampViewportWidth(opts?.width),
        scale: clampScale(opts?.scale),
        background: clampBackground(opts?.background),
        downloadDir: options.downloadDir ?? '',
        signal: options.signal ?? new AbortController().signal,
        onLog: (message) => options.onLog('log', message)
      })
  }

  const context = vm.createContext(sandboxGlobals)

  // 与子进程路径同一份内置库：在沙箱 realm 里初始化后挂为全局
  try {
    vm.runInContext(
      `var __SANDBOX_LIBS__ = (${libsInit})();\nvar _ = __SANDBOX_LIBS__._;\nvar dayjs = __SANDBOX_LIBS__.dayjs;\nvar nanoid = __SANDBOX_LIBS__.nanoid;`,
      context,
      { filename: 'sandbox-libs.js' }
    )
  } catch {
    // 库初始化失败不阻断脚本执行：脚本仍可用原生能力
  }

  // 用 async 包装：允许用户在脚本里直接使用 await；最后 return 的值即节点输出
  const wrapped = `(async () => {\n"use strict";\nconst input = JSON.parse(__INPUT__);\nconst params = JSON.parse(__PARAMS__);\nconst $item = JSON.parse(__ITEM__);\n${options.code}\n})()`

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

  const childResult = await runInSandboxChild(childOptions, timeoutMs, loadSandboxLibsInit())
  if (childResult.error !== 'SANDBOX_SPAWN_FAILED') {
    for (const item of logs) options.onLog(item.level, item.message)
    return childResult
  }

  // 子进程拉不起来（罕见环境）：回退进程内 vm，只剩超时保护
  return runInSandboxInProcess(options, timeoutMs, loadSandboxLibsInit())
}
