/**
 * M5 数据请求流：http.request 执行器。
 *
 * 用 undici 而不是 Node 内置 fetch，只为一件事：**每个请求可以带自己的 dispatcher**。
 * 内置 fetch 不接受 dispatcher，也就无法按节点挂代理；undici 的 request + ProxyAgent
 * 可以做到「这条请求走代理、下一条直连」，这正是请求流最需要的粒度。
 *
 * 输出契约（与 shared/node-spec.ts 的 ports 一一对应）：
 *   status   number   状态码
 *   body     any      响应体（JSON 自动解析，否则为字符串；saveToFile 时为 null）
 *   headers  object   响应头
 *   cookies  array    Set-Cookie 解析结果
 *   raw      string   原始响应文本（仅用于展示，超过上限会截断；saveToFile 时为空）
 *   file     object   saveToFile 时输出：{ path, fileName, sizeBytes }
 *   其余键为 outputMappings 用 JSONPath 提取出的自定义输出
 */
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, statSync } from 'node:fs'
import { mkdir, open, rm, type FileHandle } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { Transform, type Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { Agent, ProxyAgent, interceptors, request, type Dispatcher } from 'undici'
import { JSONPath } from 'jsonpath-plus'
import type { NodeExecutor, NodeOutput, RunContext } from '../registry'
import { runInSandbox } from '../sandbox'
import { scriptRoots } from '../data-roots'
import { hasTemplate, lookup, resolveTemplate, unresolvedTemplates } from '../template'
import { httpCacheDao } from '../../store/dao/http-cache.dao'
import { nowIso } from '../../utils/id'
import { getSettings } from '../../services/config.service'
import {
  applyQuery,
  defaultContentType,
  effectiveRows,
  EXPOSE_NAME_PATTERN,
  httpFailureMessage,
  readHttpConfigOf,
  redactCacheOutput,
  type HttpRequestConfig,
  type OutputMapping
} from '@shared/http-config'

/** raw 只服务于界面展示，没必要把几 MB 的 HTML 写进 SQLite */
const RAW_LIMIT = 256_000
/** 请求前后脚本的执行上限：这类脚本只该做轻量改写，不该跑重活 */
const SCRIPT_TIMEOUT_MS = 5_000
const SCRIPT_MAX_LENGTH = 20_000

/**
 * R7 下载大小闸门：设置 maxDownloadSizeMb（0 = 不限制）。
 * 以 Transform 插进落盘管道按字节计数，超限立刻让 pipeline 报错——
 * 外层 catch 会删掉半截文件，节点按失败收场，错误信息指明去哪里调大。
 */
function downloadSizeLimiter(): Transform {
  const limitMb = getSettings().maxDownloadSizeMb
  let total = 0
  return new Transform({
    transform(chunk, _enc, cb) {
      if (limitMb > 0) {
        total += chunk.length
        if (total > limitMb * 1024 * 1024) {
          cb(
            new Error(
              `下载超过单文件大小上限（${limitMb}MB），可在「设置 → 资源限额」调整，设为 0 表示不限制`
            )
          )
          return
        }
      }
      cb(null, chunk)
    }
  })
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function isHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url.trim())
}

/**
 * 响应缓存键：显式存储 key 优先；
 * 否则按「方法 + URL + 请求体 + 输出映射/响应后脚本」自动生成——
 * 同一请求改了映射或脚本相当于换了数据形态，不该复用旧缓存。
 *
 * mappings 传「模板已解析」的那一份：路径里可以引用上游数据（{{input.index}}），
 * 不同上游值解析出的路径不同，输出自然也不同，必须体现在 key 里。
 */
function cacheKeyOf(
  config: HttpRequestConfig,
  method: string,
  url: string,
  body: string | null,
  mappings: OutputMapping[] = config.outputMappings
): string {
  const custom = config.cacheKey.trim()
  if (custom) return `key:${custom}`
  const shape = JSON.stringify({
    mappings: mappings.map((m) => `${m.key}:${m.path}`),
    postScript: config.postResponseScript,
    cacheVar: config.cacheVar
  })
  return createHash('sha1').update(`${method}\n${url}\n${body ?? ''}\n${shape}`).digest('hex')
}

function looksLikeJson(text: string): boolean {
  const head = text.trimStart()[0]
  return head === '{' || head === '['
}

function parseBody(text: string, contentType: string): unknown {
  const isJsonType = /json/i.test(contentType)
  if (!isJsonType && !looksLikeJson(text)) return text
  try {
    return JSON.parse(text)
  } catch {
    // 声明是 JSON 但解析失败：原样返回字符串，让下游能看到真实内容而不是抛错
    return text
  }
}

/** Set-Cookie → [{ name, value, ...attributes }] */
function parseCookies(header: string[] | string | undefined): Array<Record<string, string>> {
  const list = header === undefined ? [] : Array.isArray(header) ? header : [header]
  return list.map((item) => {
    const [pair, ...attrs] = item.split(';')
    const eq = pair.indexOf('=')
    const cookie: Record<string, string> = {
      name: eq >= 0 ? pair.slice(0, eq).trim() : pair.trim(),
      value: eq >= 0 ? pair.slice(eq + 1).trim() : ''
    }
    for (const attr of attrs) {
      const index = attr.indexOf('=')
      const key = (index >= 0 ? attr.slice(0, index) : attr).trim().toLowerCase()
      if (key) cookie[key] = index >= 0 ? attr.slice(index + 1).trim() : 'true'
    }
    return cookie
  })
}

/* ---------------- 落盘（M7「请求流直接落盘」）辅助 ---------------- */

/** 只保留 basename 并清掉文件系统非法字符，防止 saveFileName 携带路径片段 */
function sanitizeFileName(name: string): string {
  const base = basename(name.trim())
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_') // eslint-disable-line no-control-regex -- 剔除控制字符正是本函数职责
    .replace(/\s+/g, ' ')
    .trim()
  return base || ''
}

/** RFC 6266 Content-Disposition 文件名（filename*=UTF-8'' 优先） */
function fileNameFromDisposition(header: string | string[] | undefined): string {
  const value = Array.isArray(header) ? header[0] : header
  if (!value) return ''
  const star = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(value)
  if (star) {
    try {
      return sanitizeFileName(decodeURIComponent(star[1]))
    } catch {
      return ''
    }
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/.exec(value)
  return plain ? sanitizeFileName(plain[1]) : ''
}

/** URL 末段兜底（去 query / hash / 尾斜杠） */
function fileNameFromUrl(url: string): string {
  const withoutHash = url.split('#')[0]
  const withoutQuery = withoutHash.split('?')[0]
  const last = withoutQuery.split('/').filter(Boolean).pop() ?? ''
  if (!last) return ''
  try {
    return sanitizeFileName(decodeURIComponent(last))
  } catch {
    return sanitizeFileName(last)
  }
}

/**
 * 重名自动加序号并原子占位：report.zip → report(1).zip → report(2).zip。
 * 用 `wx` 独占创建而不是 existsSync 试探——检查与写文件之间有 TOCTOU 窗口，
 * 同一运行中两个下载节点（或并发运行）用同名文件时会互相覆盖。
 * 返回的 FileHandle 直接交给写入流，避免「释放占位 → 再打开写」第二次竞态。
 */
async function reserveUniquePath(
  dir: string,
  fileName: string
): Promise<{ path: string; handle: FileHandle }> {
  await mkdir(dir, { recursive: true })
  const ext = extname(fileName)
  const stem = ext ? fileName.slice(0, -ext.length) : fileName
  for (let index = 0; index <= 999; index += 1) {
    const candidate = index === 0 ? fileName : `${stem}(${index})${ext}`
    const path = join(dir, candidate)
    try {
      return { path, handle: await open(path, 'wx') }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
  throw new Error(`下载目录同名文件过多：${fileName}`)
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

/**
 * 瞬时网络错误判定：只重试网络层故障（DNS 抖动、连接被重置、握手/读写超时）。
 * HTTP 4xx/5xx 是服务端的明确应答，重试同样的请求没有意义，不在此列。
 */
const TRANSIENT_NET_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ECONNABORTED',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT'
])

function isTransientNetworkError(error: unknown): boolean {
  const err = error as { code?: string; message?: string }
  if (err?.code && TRANSIENT_NET_CODES.has(err.code)) return true
  return /socket hang up|other side closed/i.test(err?.message ?? '')
}

/** 可被运行中止信号打断的 sleep：停止运行时立即退出重试等待 */
function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error('请求被中止'))
    }
    // 整次运行级 signal 上每次重试都挂一个监听：正常 resolve 时必须摘掉，
    // 否则长流程里闭包一直累积到运行结束才回收
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function extractMappings(
  mappings: Array<OutputMapping & { passthrough?: string }>,
  json: unknown,
  ctx: RunContext
): { mapped: Record<string, unknown>; errors: string[] } {
  const mapped: Record<string, unknown> = {}
  const errors: string[] = []
  for (const mapping of mappings) {
    if (!mapping.key.trim() || !mapping.path.trim()) continue
    // 路径里的上游引用（{{input.index}}）要先解析成真实路径：留占位符时 JSONPath
    // 只会报「语法非法」，那句告警对用户毫无指向性，这里直接说清是哪个引用没值
    const left = unresolvedTemplates(mapping.path)
    if (left.length) {
      errors.push(
        `${mapping.key}：上游引用 ${[...new Set(left)].map((name) => `{{${name}}}`).join('、')} 未解析，已跳过`
      )
      continue
    }
    // 纯透传映射：解析出的原值直接作为输出（对象/数组保留类型，不走 JSONPath 提取）
    if (mapping.passthrough) {
      const value = lookup(mapping.passthrough, ctx)
      if (value === undefined || value === null) {
        errors.push(`${mapping.key}：{{${mapping.passthrough}}} 没有解析到值，已跳过`)
      } else {
        mapped[mapping.key] = value
      }
      continue
    }
    try {
      const matches = JSONPath({ path: mapping.path, json: json as object, wrap: true }) as unknown[]
      if (!matches.length) {
        errors.push(`${mapping.key}：${mapping.path} 没有匹配到任何值`)
        continue
      }
      mapped[mapping.key] = matches.length === 1 ? matches[0] : matches
    } catch (error) {
      errors.push(`${mapping.key}：JSONPath 非法（${(error as Error).message}）`)
    }
  }
  return { mapped, errors }
}

/**
 * 输出映射「暴露为全局变量」：把勾选暴露的映射值写入运行实例级共享存储。
 *
 * 时机：在输出最终组装完（含响应后脚本 patch）之后调用，保证暴露出去的值
 * 与节点实际输出一致（缓存命中路径用缓存里的 output 同样补写）。
 * 同名后写覆盖；值未解析到就跳过并提示，不拦截整趟运行。
 */
function applyExposures(
  mappings: OutputMapping[],
  output: NodeOutput,
  ctx: RunContext
): void {
  for (const mapping of mappings) {
    const name = (mapping.expose ?? '').trim()
    if (!name) continue
    const value = (output as Record<string, unknown>)[mapping.key]
    if (value === undefined) {
      ctx.logger(`映射 ${mapping.key} 没有解析到值，跳过暴露 $Global.${name}`)
      continue
    }
    ctx.globals[name] = value
    ctx.logger(`已暴露全局变量 $Global.${name}（来源映射 ${mapping.key}），本次运行内其他工作流可用 $Global.${name} 引用`)
  }
}

function buildBody(
  config: HttpRequestConfig
): { body: string | Readable | undefined; error?: string } {
  if (config.bodyType === 'none') return { body: undefined }

  if (config.bodyType === 'binary') {
    const path = config.body.trim()
    if (!path) return { body: undefined, error: '二进制 body 需要填写本地文件路径' }
    if (!existsSync(path)) return { body: undefined, error: `找不到文件：${path}` }
    if (statSync(path).isDirectory()) return { body: undefined, error: `这是一个目录，不是文件：${path}` }
    return { body: createReadStream(path) }
  }

  const text = config.body
  if (!text) return { body: undefined }
  if (config.bodyType === 'json') {
    try {
      // 归一化：去掉注释式写法带来的空白差异，同时把非法 JSON 在发请求前就拦下来
      return { body: JSON.stringify(JSON.parse(text)) }
    } catch (error) {
      return { body: undefined, error: `Body 不是合法 JSON：${(error as Error).message}` }
    }
  }
  return { body: text }
}

export const httpExecutor: NodeExecutor = {
  type: 'http.request',

  validate(node) {
    const config = readHttpConfigOf(node)
    const issues: string[] = []
    // 带 {{run.x}} 占位的值要等运行时替换，这里不做格式检查（替换后由 run 再校验）
    if (!hasTemplate(config.url) && !isHttpUrl(config.url)) {
      issues.push('URL 必须是以 http:// 或 https:// 开头的完整地址')
    }
    if (config.proxy && !hasTemplate(config.proxy) && !isHttpUrl(config.proxy)) {
      issues.push('代理地址必须以 http:// 或 https:// 开头')
    }
    if (config.bodyType === 'json' && config.body.trim() && !hasTemplate(config.body)) {
      try {
        JSON.parse(config.body)
      } catch (error) {
        issues.push(`Body 不是合法 JSON：${(error as Error).message}`)
      }
    }
    if (config.bodyType === 'binary' && !config.body.trim()) issues.push('二进制 body 需要填写本地文件路径')
    for (const mapping of config.outputMappings) {
      if (!mapping.key.trim()) issues.push('输出映射缺少输出名')
      if (!mapping.path.trim()) issues.push(`输出映射 ${mapping.key || '(未命名)'} 缺少 JSONPath`)
    }
    if (config.preRequestScript.length > SCRIPT_MAX_LENGTH) {
      issues.push(`请求前脚本过长（上限 ${SCRIPT_MAX_LENGTH} 字符）`)
    }
    if (config.postResponseScript.length > SCRIPT_MAX_LENGTH) {
      issues.push(`响应后脚本过长（上限 ${SCRIPT_MAX_LENGTH} 字符）`)
    }
    return issues
  },

  async run(ctx, node) {
    const config = readHttpConfigOf(node)

    // 文本配置先做模板替换（{{run.x}} / {{vars.x}}）：编排上游数据从这里进入请求
    const resolvedQuery = effectiveRows(config.query).map((row) => ({
      ...row,
      value: resolveTemplate(row.value, ctx)
    }))
    const resolvedHeaders = effectiveRows(config.headers).map((row) => ({
      ...row,
      value: resolveTemplate(row.value, ctx)
    }))
    let url = applyQuery(resolveTemplate(config.url, ctx), resolvedQuery)
    let method = config.method as Dispatcher.HttpMethod
    const proxy = config.proxy ? resolveTemplate(config.proxy, ctx) : ''

    if (!isHttpUrl(url)) throw new Error(`模板替换后的 URL 不是合法地址：${url}`)
    if (proxy && !isHttpUrl(proxy)) {
      throw new Error(`模板替换后的代理地址不是合法地址：${proxy}`)
    }

    const resolvedBody = resolveTemplate(config.body, ctx)
    const resolvedSaveName = config.saveToFile
      ? resolveTemplate(config.saveFileName, ctx).trim()
      : ''
    /**
     * 输出映射的 JSONPath 同样支持模板：上游数据可以参与拼路径，例如
     * `$.items[{{input.index}}].id`、`$.users[?(@.id=={{run.userId}})]`。
     *
     * 整条路径就是一个引用（如 `{{run.access_token}}`）是透传语义：解析出的
     * 原值直接作为输出端口值，不再做 JSONPath 提取 —— 引用值不是路径，拿它
     * 去 body 里匹配必然「没有匹配到任何值」。
     *
     * 这里刻意「只解析、不拦错」：引用没值时按原样留着，由 extractMappings
     * 逐条给告警并跳过该映射 —— 请求本身仍然有效，不该因为一条映射配置
     * 让整趟运行失败（与「变量未解析就拒绝发送」的请求字段语义不同）。
     */
    // 暴露变量名在发请求前就校验：等请求完成才发现名字非法，用户的调用配额就白花了
    for (const mapping of config.outputMappings) {
      const name = (mapping.expose ?? '').trim()
      if (name && !EXPOSE_NAME_PATTERN.test(name)) {
        throw new Error(
          `映射 ${mapping.key || '(未命名)'} 的暴露变量名「${name}」不合法：只能包含字母、数字、下划线，以字母或下划线开头，最长 64 字符`
        )
      }
    }

    const resolvedMappings = config.outputMappings.map((mapping) => {
      const pure = mapping.path.trim().match(/^\{\{\s*([a-zA-Z0-9_.$]+)\s*\}\}$/)
      return {
        ...mapping,
        path: resolveTemplate(mapping.path, ctx),
        passthrough: pure ? pure[1] : undefined
      }
    })
    const unresolved = [
      ...unresolvedTemplates(url),
      ...resolvedQuery.flatMap((row) => unresolvedTemplates(row.value)),
      ...resolvedHeaders.flatMap((row) => unresolvedTemplates(row.value)),
      ...unresolvedTemplates(resolvedBody),
      ...unresolvedTemplates(proxy),
      ...(config.saveToFile ? unresolvedTemplates(resolvedSaveName) : [])
    ]
    if (unresolved.length) {
      throw new Error(`请求变量未解析：${[...new Set(unresolved)].map((name) => `{{${name}}}`).join('、')}`)
    }

    const built = buildBody({ ...config, body: resolvedBody })
    if (built.error) throw new Error(built.error)

    const headers: Record<string, string> = {}
    for (const row of resolvedHeaders) headers[row.key] = row.value

    const lowerKeys = Object.keys(headers).map((key) => key.toLowerCase())
    if (!lowerKeys.includes('accept')) headers['Accept'] = 'application/json, text/plain, */*'
    const contentType = defaultContentType(config.bodyType)
    if (contentType && !lowerKeys.includes('content-type')) headers['Content-Type'] = contentType

    // 关键：undici 的 request 不会自动解压，所以显式声明 identity。
    // 这样 raw 拿到的就是能直接展示的文本，也免掉一个解压依赖；用户想压缩可自行覆盖这个头。
    if (!lowerKeys.includes('accept-encoding')) headers['Accept-Encoding'] = 'identity'

    /**
     * 请求前脚本（M5 P1）。
     * 放在默认 Header 之后执行：脚本既能补签名，也能覆盖 Content-Type / Accept-Encoding。
     * 契约：input.request 是当前请求的快照，return 的对象按键覆盖（headers 为合并）。
     */
    if (config.preRequestScript.trim()) {
      // 请求快照统一落在 run（本节点最近的数据）上，见 data-roots.ts
      const roots = scriptRoots(ctx, {
        request: {
          method,
          url,
          headers,
          body: typeof built.body === 'string' ? built.body : null
        }
      })
      const pre = await runInSandbox({
        code: config.preRequestScript,
        input: roots.input,
        run: roots.run,
        global: ctx.globals,
        timeoutMs: SCRIPT_TIMEOUT_MS,
        signal: ctx.signal,
        onLog: (level, message) => ctx.logger(`[请求前脚本] ${message}`, { level })
      })
      if (!pre.ok) throw new Error(`请求前脚本执行失败：${pre.error ?? '未知错误'}`)

      const patch = asRecord(pre.value)
      if (patch) {
        if (typeof patch.url === 'string' && patch.url.trim()) {
          url = patch.url.trim()
          if (!isHttpUrl(url)) throw new Error(`请求前脚本把 URL 改成了非法地址：${url}`)
        }
        if (typeof patch.method === 'string' && patch.method.trim()) {
          method = patch.method.trim().toUpperCase() as Dispatcher.HttpMethod
        }
        const patchedHeaders = asRecord(patch.headers)
        if (patchedHeaders) {
          for (const [key, value] of Object.entries(patchedHeaders)) {
            if (value === undefined || value === null) delete headers[key]
            else headers[key] = String(value)
          }
        }
        if (typeof patch.body === 'string') built.body = patch.body
      }
    }

    /**
     * 响应缓存（存储 key + 超时）：请求发出前查一次。
     * 命中且未过期（或压根没设超时）→ 不发请求，直接输出上次的数据。
     */
    let cacheKey = ''
    if (config.cacheEnabled && config.saveToFile) {
      // 缓存里存的是「上次保存的文件路径」，回放会产生指向旧文件的输出；
      // 落盘场景每次都该拿到新鲜文件，两个特性互斥，显式说明而不是静默忽略。
      ctx.logger('「保存到文件」与响应缓存互斥，本次直连不查/不写缓存')
    }
    if (config.cacheEnabled && !config.saveToFile) {
      cacheKey = cacheKeyOf(config, method, url, typeof built.body === 'string' ? built.body : null, resolvedMappings)
      const cached = httpCacheDao.getValid(cacheKey)
      if (cached) {
        ctx.logger(`← 命中响应缓存（存储 key：${cacheKey}），直接输出缓存数据`)
        // 缓存命中同样要补写暴露：暴露语义跟随配置而非请求形态，缓存里存的值就是输出值
        applyExposures(config.outputMappings, cached.output as NodeOutput, ctx)
        return cached.output as NodeOutput
      }
    }

    const timeout = config.timeoutMs
    const agent = proxy
      ? new ProxyAgent({
          uri: proxy,
          connect: { timeout },
          headersTimeout: timeout,
          bodyTimeout: timeout
        })
      : new Agent({ connect: { timeout }, headersTimeout: timeout, bodyTimeout: timeout })

    // undici 8 把重定向从 request 选项移到了拦截器：跟随就用 redirect 拦截器包一层。
    // 不跟随时保留原始 3xx，界面才能看到 Location —— fetch 的 redirect:'manual' 会变成
    // opaque 响应（status 0），反而看不到重定向目标。
    const dispatcher = config.followRedirect
      ? agent.compose(interceptors.redirect({ maxRedirections: 5 }))
      : agent

    const startedAt = Date.now()
    ctx.logger(`→ ${method} ${url}`, {
      headers,
      bodyType: config.bodyType,
      proxy: proxy || undefined
    })

    let status: number
    let responseHeaders: Record<string, string | string[]>
    let text: string
    let savedFile: { path: string; fileName: string; sizeBytes: number } | null = null
    try {
      // 网络层瞬时错误自动重试：定时任务无人值守，DNS/连接抖动应当自愈而不是整趟失败
      const MAX_RETRIES = 2
      const RETRY_BASE_MS = 1_000
      let attempt = 0
      for (;;) {
        let response: Awaited<ReturnType<typeof request>>
        try {
          response = await request(url, {
            method,
            headers,
            body: built.body,
            headersTimeout: timeout,
            bodyTimeout: timeout,
            signal: ctx.signal,
            dispatcher
          })
        } catch (error) {
          if (ctx.signal.aborted) throw error
          attempt += 1
          if (attempt > MAX_RETRIES || !isTransientNetworkError(error)) throw error
          const delay = RETRY_BASE_MS * attempt
          ctx.logger(
            `网络错误（${(error as Error).message}），${delay / 1000}s 后重试（第 ${attempt}/${MAX_RETRIES} 次）`
          )
          await abortableSleep(delay, ctx.signal)
          // binary body 是一次性文件流，重试前必须重新打开；文本 body 天然可重放
          if (typeof built.body !== 'string' && built.body !== undefined) {
            const rebuilt = buildBody({ ...config, body: resolvedBody })
            if (rebuilt.error) throw new Error(rebuilt.error, { cause: error })
            built.body = rebuilt.body
          }
          continue
        }
        status = response.statusCode
        responseHeaders = response.headers as Record<string, string | string[]>

      if (config.saveToFile) {
        // R7：响应体经流式管道直接写盘，不整体读进内存——大文件下载不会顶爆进程
        const dir = ctx.downloadDir
        const name =
          sanitizeFileName(resolvedSaveName) ||
          fileNameFromDisposition(responseHeaders['content-disposition']) ||
          fileNameFromUrl(url) ||
          `response-${Date.now()}`
        const { path: target, handle } = await reserveUniquePath(dir, name)
        try {
          await pipeline(
            response.body,
            downloadSizeLimiter(),
            handle.createWriteStream(),
            { signal: ctx.signal }
          )
        } catch (pipeError) {
          // 中止/写失败不留半截文件（createWriteStream 结束会自动关闭 handle）
          await handle.close().catch(() => undefined)
          await rm(target, { force: true }).catch(() => undefined)
          throw pipeError
        }
        savedFile = {
          path: target,
          fileName: name,
          sizeBytes: statSync(target).size
        }
        text = ''
      } else {
        // 与落盘管道同一道闸门：不落盘也得防「接口异常吐回几百 MB」把主进程内存打满。
        // 分块累加字节数，超限立刻中止读取；raw/parseBody 的截断发生在读完以后，救不了现场。
        const limitMb = getSettings().maxDownloadSizeMb
        const chunks: Buffer[] = []
        let bytes = 0
        for await (const chunk of response.body) {
          bytes += (chunk as Buffer).length
          if (limitMb > 0 && bytes > limitMb * 1024 * 1024) {
            throw new Error(
              `响应体超过单文件大小上限（${limitMb}MB），可在「设置 → 资源限额」调整，设为 0 表示不限制`
            )
          }
          chunks.push(chunk as Buffer)
        }
        text = Buffer.concat(chunks).toString('utf8')
      }
      break // 请求与响应读取全部成功，退出重试循环
      }
    } catch (error) {
      const message = ctx.signal.aborted
        ? '请求被中止'
        : `请求失败：${(error as Error).message}`
      ctx.logger(message)
      throw new Error(message, { cause: error })
    } finally {
      // Agent 持有连接池，必须回收，否则每跑一次请求都会多留一组 keep-alive 连接
      await agent.close().catch(() => undefined)
    }

    const durationMs = Date.now() - startedAt
    const headerContentType = Array.isArray(responseHeaders['content-type'])
      ? responseHeaders['content-type'][0]
      : (responseHeaders['content-type'] ?? '')

    const body = savedFile ? null : parseBody(text, headerContentType ?? '')
    const cookies = parseCookies(responseHeaders['set-cookie'])

    if (savedFile && config.outputMappings.length) {
      ctx.logger('「保存到文件」模式下响应体未读入内存，输出映射已跳过')
    }
    const { mapped, errors } = savedFile
      ? { mapped: {}, errors: [] as string[] }
      : extractMappings(resolvedMappings, body, ctx)
    for (const message of errors) ctx.logger(`输出映射告警：${message}`)

    if (savedFile) {
      ctx.logger(
        `← ${status} ${method} ${url}（${durationMs}ms · 已保存 ${formatBytes(savedFile.sizeBytes)} → ${savedFile.path}）`,
        { status }
      )
    } else {
      const responseSize = formatBytes(Buffer.byteLength(text))
      ctx.logger(
        `← ${status} ${method} ${url}（${durationMs}ms · ${responseSize}${
          cookies.length ? ` · ${cookies.length} 个 Cookie` : ''
        }）`,
        { status }
      )
    }

    if (config.failOnError && (status < 200 || status >= 300)) {
      // 错误文本会进运行日志和 AI 诊断上下文，必须自带方法/地址/响应摘要，见 httpFailureMessage
      throw new Error(
        httpFailureMessage({ status, method, url, responseText: text, savedFilePath: savedFile?.path })
      )
    }

    const raw = savedFile
      ? ''
      : text.length > RAW_LIMIT
        ? `${text.slice(0, RAW_LIMIT)}\n\n…（原始文本已截断，完整长度 ${text.length} 字符）`
        : text

    const output: Record<string, unknown> = {
      status,
      body,
      headers: responseHeaders,
      cookies,
      raw,
      ...mapped,
      ...(savedFile ? { file: savedFile } : {})
    }

    /**
     * 响应后脚本（M5 P1）：input.response 是即将输出的完整响应，return 的对象合并进输出。
     * 常见用法：把 `{ code, data }` 拆平成下游直接可用的字段。
     */
    if (config.postResponseScript.trim()) {
      // 响应快照统一落在 run（本节点最近的数据）上，见 data-roots.ts
      const roots = scriptRoots(ctx, { response: output })
      const post = await runInSandbox({
        code: config.postResponseScript,
        input: roots.input,
        run: roots.run,
        global: ctx.globals,
        timeoutMs: SCRIPT_TIMEOUT_MS,
        signal: ctx.signal,
        onLog: (level, message) => ctx.logger(`[响应后脚本] ${message}`, { level })
      })
      if (!post.ok) throw new Error(`响应后脚本执行失败：${post.error ?? '未知错误'}`)
      const patch = asRecord(post.value)
      if (patch) Object.assign(output, patch)
    }

    // 缓存写入：只缓存 2xx/3xx 的成功响应；超时未设置（0）= 永不过期，
    // 之后一直输出这份原始数据，直到用户改存储 key 或关闭缓存。
    // 指定缓存变量时只存该变量的值（{ 变量: 值 }），不把整个响应体写进库。
    if (cacheKey && status >= 200 && status < 400) {
      let stored: NodeOutput | null = output
      if (config.cacheVar) {
        const picked = (output as Record<string, unknown>)[config.cacheVar]
        if (picked === undefined) {
          ctx.logger(`输出中不存在缓存变量 ${config.cacheVar}，本次跳过缓存写入`)
          stored = null
        } else {
          stored = { [config.cacheVar]: picked }
        }
      }
      if (stored) {
        httpCacheDao.prune()
        httpCacheDao.set({
          key: cacheKey,
          method,
          url,
          status,
          output: redactCacheOutput(stored),
          createdAt: nowIso(),
          expiresAt: config.cacheTtlSec > 0 ? Date.now() + config.cacheTtlSec * 1000 : 0
        })
        ctx.logger(
          `${config.cacheVar ? `缓存变量 ${config.cacheVar}，` : ''}响应缓存已写入（存储 key：${cacheKey}，${
            config.cacheTtlSec > 0 ? `${config.cacheTtlSec}s 后过期` : '未设超时，长期有效'
          }）`
        )
      }
    }

    // 暴露写入放在最后：响应后脚本可能改写过输出，暴露的值必须与实际输出一致
    applyExposures(config.outputMappings, output, ctx)

    return output
  }
}
