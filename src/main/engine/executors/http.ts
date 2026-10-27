/**
 * M5 数据请求流：http.request 执行器。
 *
 * 用 undici 而不是 Node 内置 fetch，只为一件事：**每个请求可以带自己的 dispatcher**。
 * 内置 fetch 不接受 dispatcher，也就无法按节点挂代理；undici 的 request + ProxyAgent
 * 可以做到「这条请求走代理、下一条直连」，这正是请求流最需要的粒度。
 *
 * 输出契约（与 shared/node-spec.ts 的 ports 一一对应）：
 *   status   number   状态码
 *   body     any      响应体（JSON 自动解析，否则为字符串）
 *   headers  object   响应头
 *   cookies  array    Set-Cookie 解析结果
 *   raw      string   原始响应文本（仅用于展示，超过上限会截断）
 *   其余键为 outputMappings 用 JSONPath 提取出的自定义输出
 */
import { createReadStream, existsSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import type { Readable } from 'node:stream'
import { Agent, ProxyAgent, interceptors, request, type Dispatcher } from 'undici'
import { JSONPath } from 'jsonpath-plus'
import type { NodeExecutor, RunContext } from '../registry'
import { runInSandbox } from '../sandbox'
import { hasTemplate, resolveTemplate, unresolvedTemplates } from '../template'
import {
  applyQuery,
  defaultContentType,
  effectiveRows,
  readHttpConfigOf,
  type HttpRequestConfig
} from '@shared/http-config'
import { httpCacheDao } from '../../store/dao/http-cache.dao'

/** 单条缓存输出的体积上限：再大就不进缓存，避免一条记录把库撑起来 */
const CACHE_MAX_BYTES = 512 * 1024

/** 图片响应内联上限：超过就只报尺寸，不把 base64 塞进运行记录 */
const IMAGE_INLINE_LIMIT = 5 * 1024 * 1024

/**
 * 缓存键：自定义键优先，否则按「方法 + 最终 URL + 请求体」哈希。
 * 用最终请求做键，签名 / 时间戳 / 动态 token 这类请求前脚本的产物才不会互相串缓存。
 */
function cacheKeyOf(custom: string, method: string, url: string, body: string): string {
  const explicit = custom.trim()
  if (explicit) return `custom:${explicit}`
  const digest = createHash('sha1').update(`${method}\n${url}\n${body}`).digest('hex')
  return `auto:${digest}`
}

/**
 * 业务级失败识别：很多接口用「200 + { errorCode, errorMsg }」表达错误（限流、鉴权失败…）。
 * 这种响应一旦进缓存，接下来整个 TTL 都会拿到同一个错误，比不缓存更糟 —— 跳过写入。
 * 只认 errorCode / errorMsg 这对常见字段，`code` 这类通用字段不参与判断，避免误伤正常数据。
 */
function looksLikeBusinessFailure(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false
  const record = body as Record<string, unknown>
  const code = record.errorCode
  const message = record.errorMsg
  const codeText = code === undefined || code === null ? '' : String(code).trim()
  const hasErrorCode = codeText !== '' && !['0', '200'].includes(codeText)
  const hasErrorMessage = typeof message === 'string' && message.trim() !== ''
  return hasErrorCode || hasErrorMessage
}

/**
 * 变量没解析出来时，补一句「上游到底给了什么」。
 *
 * 典型场景：上游 HTTP 返回 200，但 body 是 `{ errorCode, errorMsg }`（限流 / 鉴权失败）。
 * 只报「{{input.body.data}} 未解析」，用户会去怀疑模板和端口，实际上是上游业务报错。
 * 这里优先展示上游的 errorCode / errorMsg，其次给一段数据预览。
 */
function upstreamHint(ctx: RunContext): string {
  const fallback = ctx.inputFallbacks?.input
  const source = fallback !== undefined ? fallback : ctx.inputs.input
  if (source === undefined || source === null) return ''

  const record = typeof source === 'object' ? (source as Record<string, unknown>) : null
  const body =
    record?.body && typeof record.body === 'object'
      ? (record.body as Record<string, unknown>)
      : record
  const code = body?.errorCode ?? body?.code
  const message = body?.errorMsg ?? body?.message
  if (code !== undefined || message !== undefined) {
    const detail = [typeof message === 'string' ? message.trim() : '', code !== undefined ? `[${String(code)}]` : '']
      .filter(Boolean)
      .join(' ')
    if (detail) return `（上游返回：${detail}）`
  }

  try {
    const preview = JSON.stringify(source).slice(0, 160)
    return preview ? `（上游实际数据：${preview}）` : ''
  } catch {
    return ''
  }
}

/** raw 只服务于界面展示，没必要把几 MB 的 HTML 写进 SQLite */
const RAW_LIMIT = 256_000
/** 请求前后脚本的执行上限：这类脚本只该做轻量改写，不该跑重活 */
const SCRIPT_TIMEOUT_MS = 5_000
const SCRIPT_MAX_LENGTH = 20_000

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function isHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url.trim())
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

function extractMappings(
  config: HttpRequestConfig,
  json: unknown
): { mapped: Record<string, unknown>; errors: string[] } {
  const mapped: Record<string, unknown> = {}
  const errors: string[] = []
  for (const mapping of config.outputMappings) {
    if (!mapping.key.trim() || !mapping.path.trim()) continue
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
    // 带 {{input.x}} 占位的值要等运行时替换，这里不做格式检查（替换后由 run 再校验）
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

    // 文本配置先做模板替换（{{input.x}} / {{vars.x}}）：编排上游数据从这里进入请求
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
    const unresolved = [
      ...unresolvedTemplates(url),
      ...resolvedQuery.flatMap((row) => unresolvedTemplates(row.value)),
      ...resolvedHeaders.flatMap((row) => unresolvedTemplates(row.value)),
      ...unresolvedTemplates(resolvedBody),
      ...unresolvedTemplates(proxy)
    ]
    if (unresolved.length) {
      const names = [...new Set(unresolved)].map((name) => `{{${name}}}`).join('、')
      throw new Error(`请求变量未解析：${names}${upstreamHint(ctx)}`)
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
      const pre = await runInSandbox({
        code: config.preRequestScript,
        input: {
          request: {
            method,
            url,
            headers,
            body: typeof built.body === 'string' ? built.body : null
          }
        },
        timeoutMs: SCRIPT_TIMEOUT_MS,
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
     * 响应缓存命中判定：放在请求前脚本之后，用「最终请求」做键。
     * 命中即直接返回上次的节点输出，不再建连接、不再打接口。
     */
    const cacheTtlMs = Math.max(1, Math.floor(config.cacheTtlSec || 1)) * 1000
    const cacheKey = config.cacheEnabled
      ? cacheKeyOf(config.cacheKey, method, url, typeof built.body === 'string' ? built.body : '')
      : ''
    if (cacheKey) {
      const hit = httpCacheDao.getValid(cacheKey)
      if (hit) {
        const left = Math.max(0, Math.round((hit.expiresAt - Date.now()) / 1000))
        ctx.logger(`命中响应缓存（${left}s 后过期），本次跳过请求`, { status: hit.status })
        return (hit.output ?? {}) as Record<string, unknown>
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
    /** 图片响应单独留一份 base64：文本解码会把二进制弄坏，编辑器需要原样渲染 */
    let imageOutput: { mime: string; base64: string } | null = null
    let responseBytes = 0
    try {
      const response = await request(url, {
        method,
        headers,
        body: built.body,
        headersTimeout: timeout,
        bodyTimeout: timeout,
        signal: ctx.signal,
        dispatcher
      })
      status = response.statusCode
      responseHeaders = response.headers as Record<string, string | string[]>
      const declaredType = String(
        (Array.isArray(responseHeaders['content-type'])
          ? responseHeaders['content-type'][0]
          : responseHeaders['content-type']) ?? ''
      )
      if (/^image\//i.test(declaredType)) {
        const buffer = Buffer.from(await response.body.arrayBuffer())
        responseBytes = buffer.byteLength
        const mime = declaredType.split(';')[0].trim()
        if (buffer.byteLength <= IMAGE_INLINE_LIMIT) {
          imageOutput = { mime, base64: buffer.toString('base64') }
          text = `[图片 ${mime} · ${Math.max(1, Math.round(buffer.byteLength / 1024))}KB]`
        } else {
          const mb = (buffer.byteLength / 1024 / 1024).toFixed(1)
          text = `[图片 ${mime} · ${mb}MB：超过 ${IMAGE_INLINE_LIMIT / 1024 / 1024}MB 内联上限，未保存预览]`
        }
      } else {
        text = await response.body.text()
        responseBytes = Buffer.byteLength(text)
      }
    } catch (error) {
      const message = ctx.signal.aborted
        ? '请求被中止'
        : `请求失败：${(error as Error).message}`
      ctx.logger(message)
      throw new Error(message)
    } finally {
      // Agent 持有连接池，必须回收，否则每跑一次请求都会多留一组 keep-alive 连接
      await agent.close().catch(() => undefined)
    }

    const durationMs = Date.now() - startedAt
    const headerContentType = Array.isArray(responseHeaders['content-type'])
      ? responseHeaders['content-type'][0]
      : (responseHeaders['content-type'] ?? '')

    const body = parseBody(text, headerContentType ?? '')
    const cookies = parseCookies(responseHeaders['set-cookie'])

    const { mapped, errors } = extractMappings(config, body)
    for (const message of errors) ctx.logger(`输出映射告警：${message}`)

    const sizeKb = Math.max(1, Math.round(responseBytes / 1024))
    ctx.logger(
      `← ${status} ${method} ${url}（${durationMs}ms · ${sizeKb}KB${
        cookies.length ? ` · ${cookies.length} 个 Cookie` : ''
      }）`,
      { status }
    )

    if (config.failOnError && (status < 200 || status >= 300)) {
      const preview = text.length > 500 ? `${text.slice(0, 500)}…` : text
      throw new Error(`HTTP ${status}：${preview || '(空响应体)'}`)
    }

    const raw =
      text.length > RAW_LIMIT
        ? `${text.slice(0, RAW_LIMIT)}\n\n…（原始文本已截断，完整长度 ${text.length} 字符）`
        : text

    const output: Record<string, unknown> = {
      status,
      body,
      headers: responseHeaders,
      cookies,
      raw,
      ...mapped,
      // 图片响应额外带一份 base64，编辑器据此渲染预览（非图片响应没有这个键）
      ...(imageOutput ? { image: imageOutput } : {})
    }

    /**
     * 响应后脚本（M5 P1）：input.response 是即将输出的完整响应，return 的对象合并进输出。
     * 常见用法：把 `{ code, data }` 拆平成下游直接可用的字段。
     */
    if (config.postResponseScript.trim()) {
      const post = await runInSandbox({
        code: config.postResponseScript,
        input: { response: output },
        timeoutMs: SCRIPT_TIMEOUT_MS,
        onLog: (level, message) => ctx.logger(`[响应后脚本] ${message}`, { level })
      })
      if (!post.ok) throw new Error(`响应后脚本执行失败：${post.error ?? '未知错误'}`)
      const patch = asRecord(post.value)
      if (patch) Object.assign(output, patch)
    }

    // 只缓存成功响应：4xx/5xx 以及「200 + errorCode」的业务错误都不进缓存，
    // 否则重试会在整个 TTL 内一直拿到同一条错误响应。
    const cacheable = cacheKey && status >= 200 && status < 300 && !looksLikeBusinessFailure(body)
    if (cacheKey && status >= 200 && status < 300 && !cacheable) {
      ctx.logger('响应看起来是业务错误（errorCode / errorMsg），本次不写入缓存', { level: 'warn' })
    }
    if (cacheable) {
      try {
        if (JSON.stringify(output).length <= CACHE_MAX_BYTES) {
          httpCacheDao.prune()
          httpCacheDao.set({
            key: cacheKey,
            method,
            url,
            status,
            output,
            createdAt: new Date().toISOString(),
            expiresAt: Date.now() + cacheTtlMs
          })
          ctx.logger(`已缓存响应（${Math.round(cacheTtlMs / 1000)}s 内复用）`)
        } else {
          ctx.logger('响应超过缓存上限（512KB），本次不写入缓存', { level: 'warn' })
        }
      } catch {
        // 输出无法 JSON 序列化时跳过缓存，不影响本次结果
      }
    }

    return output
  }
}
