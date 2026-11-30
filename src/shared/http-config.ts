/**
 * HTTP 请求节点（http.request）的配置契约 —— 主进程执行器与渲染层编辑器共用。
 *
 * 为什么单独成文件：这份配置有 5 种 body 形态、3 类键值对集合、以及一套 JSONPath 输出映射，
 * 如果执行器和编辑器各自「按约定」解析 Record<string, unknown>，两边一定会漂移。
 * 因此这里提供唯一的归一化入口 readHttpConfig()，两边都只认它的输出。
 */
import type { WorkflowNode } from './types'

/** 键值对行：Query / Header 共用（enabled 用于临时停用某一行而不删除） */
export interface KvRow {
  key: string
  value: string
  enabled?: boolean
}

/** 输出映射：把响应里的字段用 JSONPath 提取为工作流输出变量 */
export interface OutputMapping {
  key: string
  path: string
  label?: string
  /**
   * 暴露为本次运行实例的全局变量名（空 = 不暴露）。
   * 暴露后同一次运行内的其他工作流可用 `$Global.名字`（模板/表达式）免连线引用。
   */
  expose?: string
}

/** 暴露变量名规则：与全局变量（env）键名一致，合法 JS 标识符形态 */
export const EXPOSE_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

export type HttpBodyType = 'none' | 'json' | 'form' | 'raw' | 'binary'

export interface HttpRequestConfig {
  method: string
  url: string
  headers: KvRow[]
  query: KvRow[]
  bodyType: HttpBodyType
  /** json / form / raw 为文本；binary 为本地文件绝对路径 */
  body: string
  timeoutMs: number
  followRedirect: boolean
  /** 形如 http://127.0.0.1:7890 的代理地址，留空即直连 */
  proxy: string
  /** 非 2xx 是否判为节点失败 */
  failOnError: boolean
  outputMappings: OutputMapping[]
  /**
   * 请求前脚本（M5 P1）：在发请求前运行，return 的对象可覆盖 url / method / headers / body。
   * 典型用途：签名、时间戳、动态 token。
   */
  preRequestScript: string
  /** 响应后脚本（M5 P1）：return 的对象合并进节点输出，可用于重塑响应结构 */
  postResponseScript: string
  /**
   * 响应缓存：开启后，若存在未过期的缓存就直接沿用上次响应，不再发送请求。
   * 典型用途：token、字典表这类「短时间内重复取同一份数据会被限流」的接口。
   */
  cacheEnabled: boolean
  /** 缓存有效期（秒）：0 = 永不过期（token/字典表长效缓存）；上限 HTTP_CACHE_TTL_MAX_SEC */
  cacheTtlSec: number
  /**
   * 自定义缓存键（留空 = 方法 + URL + 请求体 自动生成）。
   * 需要强制刷新时改一个键即可，不必等过期。
   */
  cacheKey: string
  /**
   * 缓存变量（留空 = 缓存全部输出）。
   * 填输出顶层键名（如映射键 / body）则只缓存该变量的值——
   * 大响应只想复用某一个小字段时不必把整个响应体存进库。
   */
  cacheVar: string
  /**
   * 保存响应到文件（M7「请求流直接落盘」）：响应体经流式管道写入下载目录，
   * 不整体读进内存（R7）。开启后 body/raw 输出为空，改由 file 输出携带保存信息。
   */
  saveToFile: boolean
  /**
   * 保存文件名：支持模板（如 report-{{ runId }}.zip）；留空时依次尝试
   * Content-Disposition 文件名 → URL 末段 → 时间戳兜底。重名自动加序号。
   */
  saveFileName: string
}

/** 缓存有效期上限兜底：执行器侧会把超大 TTL 归一到 30 天 */
export const HTTP_CACHE_TTL_MAX_SEC = 60 * 60 * 24 * 30

export const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const

/** 常用请求头键名：编辑器键输入的下拉候选（按子串过滤，也支持手输任意键名） */
export const COMMON_HEADER_KEYS = [
  'Accept',
  'Accept-Encoding',
  'Accept-Language',
  'Authorization',
  'Cache-Control',
  'Connection',
  'Content-Encoding',
  'Content-Type',
  'Cookie',
  'Host',
  'If-None-Match',
  'Origin',
  'Proxy-Authorization',
  'Range',
  'Referer',
  'User-Agent',
  'X-API-Key',
  'X-Auth-Token',
  'X-CSRF-Token',
  'X-Forwarded-For',
  'X-Request-Id',
  'X-Requested-With'
] as const

export const HTTP_BODY_TYPE_LABEL: Record<HttpBodyType, string> = {
  none: '无',
  json: 'JSON',
  form: '表单',
  raw: '原文',
  binary: '二进制文件'
}

export const DEFAULT_HTTP_CONFIG: HttpRequestConfig = {
  method: 'GET',
  url: 'https://',
  headers: [],
  query: [],
  bodyType: 'json',
  body: '',
  timeoutMs: 30000,
  followRedirect: true,
  proxy: '',
  failOnError: true,
  outputMappings: [],
  preRequestScript: '',
  postResponseScript: '',
  // 响应缓存默认关闭：token / 字典表这类接口才需要显式打开
  cacheEnabled: false,
  cacheTtlSec: 300,
  cacheKey: '',
  cacheVar: '',
  // 落盘默认关闭：普通接口请求仍然走 body 输出
  saveToFile: false,
  saveFileName: ''
}

const BODY_TYPES: HttpBodyType[] = ['none', 'json', 'form', 'raw', 'binary']

function readKvRows(value: unknown): KvRow[] {
  if (!Array.isArray(value)) return []
  const rows: KvRow[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    const key = typeof row.key === 'string' ? row.key : ''
    const val = row.value
    rows.push({
      key,
      value: val === undefined || val === null ? '' : String(val),
      enabled: row.enabled === undefined ? true : Boolean(row.enabled)
    })
  }
  return rows
}

function readMappings(value: unknown): OutputMapping[] {
  if (!Array.isArray(value)) return []
  const out: OutputMapping[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    const key = typeof row.key === 'string' ? row.key.trim() : ''
    const path = typeof row.path === 'string' ? row.path.trim() : ''
    if (!key && !path) continue
    const expose = typeof row.expose === 'string' ? row.expose.trim() : ''
    out.push({
      key,
      path,
      label: typeof row.label === 'string' ? row.label : undefined,
      expose: expose || undefined
    })
  }
  return out
}

/**
 * body 字段归一：AI 生成的工作流会把 JSON body 输出成嵌套对象（落库后仍是对象），
 * 直接 String() 会隐式 toString 成 "[object Object]"；对象统一序列化为 JSON 文本。
 */
function stringifyBodyField(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return ''
  try {
    return JSON.stringify(value)
  } catch {
    return ''
  }
}

/**
 * 把节点上的原始 config 归一化成 HttpRequestConfig。
 * 老工作流缺少新字段时全部落到默认值，因此执行器不需要到处写 `?? 默认值`。
 */
export function readHttpConfig(config: Record<string, unknown>): HttpRequestConfig {
  const bodyType = BODY_TYPES.includes(config.bodyType as HttpBodyType)
    ? (config.bodyType as HttpBodyType)
    : DEFAULT_HTTP_CONFIG.bodyType

  return {
    method: String(config.method ?? DEFAULT_HTTP_CONFIG.method).toUpperCase(),
    url: String(config.url ?? DEFAULT_HTTP_CONFIG.url),
    headers: readKvRows(config.headers),
    query: readKvRows(config.query),
    bodyType,
    body: stringifyBodyField(config.body),
    timeoutMs: Number(config.timeoutMs ?? 0) || DEFAULT_HTTP_CONFIG.timeoutMs,
    followRedirect:
      config.followRedirect === undefined
        ? DEFAULT_HTTP_CONFIG.followRedirect
        : Boolean(config.followRedirect),
    proxy: String(config.proxy ?? ''),
    failOnError:
      config.failOnError === undefined ? DEFAULT_HTTP_CONFIG.failOnError : Boolean(config.failOnError),
    outputMappings: readMappings(config.outputMappings),
    preRequestScript: String(config.preRequestScript ?? ''),
    postResponseScript: String(config.postResponseScript ?? ''),
    cacheEnabled: config.cacheEnabled === undefined ? false : Boolean(config.cacheEnabled),
    // 0 = 永不过期（缓存表 expires_at=0 语义）；负数/非法值按误填回退默认，
    // 避免用户想填「5」手滑成「-5」导致缓存永久化；上限兜底 30 天
    cacheTtlSec: Math.min(
      HTTP_CACHE_TTL_MAX_SEC,
      (() => {
        const raw = Number(config.cacheTtlSec)
        if (!Number.isFinite(raw) || raw < 0) return DEFAULT_HTTP_CONFIG.cacheTtlSec
        return Math.floor(raw)
      })()
    ),
    cacheKey: String(config.cacheKey ?? ''),
    cacheVar: String(config.cacheVar ?? '').trim(),
    saveToFile: Boolean(config.saveToFile),
    saveFileName: String(config.saveFileName ?? '')
  }
}

/** 便捷重载：直接从节点取配置 */
export function readHttpConfigOf(node: WorkflowNode): HttpRequestConfig {
  return readHttpConfig(node.config ?? {})
}

/** 只保留「启用且 key 非空」的行，供真正发请求时使用 */
export function effectiveRows(rows: KvRow[]): KvRow[] {
  return rows.filter((row) => (row.enabled ?? true) && row.key.trim() !== '')
}

/**
 * 把 Query 行拼到 URL 上。已有同名参数保留原值（用户显式写死的不覆盖），
 * 这样「接口默认参数」与「本次覆盖」不会互相吞掉。
 */
export function applyQuery(url: string, rows: KvRow[]): string {
  const query = effectiveRows(rows)
  if (!query.length) return url
  const hashIndex = url.indexOf('#')
  const hash = hashIndex >= 0 ? url.slice(hashIndex) : ''
  const base = hashIndex >= 0 ? url.slice(0, hashIndex) : url
  const separator = base.includes('?') ? '&' : '?'
  const encoded = query
    .map((row) => `${encodeURIComponent(row.key)}=${encodeURIComponent(row.value)}`)
    .join('&')
  return `${base}${separator}${encoded}${hash}`
}

/** 请求体的 Content-Type：用户已在 Header 里指定时不覆盖 */
export function defaultContentType(bodyType: HttpBodyType): string | null {
  switch (bodyType) {
    case 'json':
      return 'application/json'
    case 'form':
      return 'application/x-www-form-urlencoded'
    default:
      return null
  }
}

/**
 * 缓存落库前的脱敏：响应 headers / cookies 常带 Set-Cookie、Authorization 等凭据，
 * 缓存命中时下游要的是业务数据，不需要这些元信息。
 * 只剥这两个字段（浅拷贝，不动入参），body / 输出映射字段原样保留。
 */
export function redactCacheOutput(output: unknown): unknown {
  if (!output || typeof output !== 'object' || Array.isArray(output)) return output
  const copy: Record<string, unknown> = { ...(output as Record<string, unknown>) }
  if ('headers' in copy) copy.headers = { _redacted: '响应头已脱敏' }
  if ('cookies' in copy) copy.cookies = []
  return copy
}

/**
 * 外链协议白名单：`shell.openExternal` 会把 URL 交给系统默认程序，
 * 放任 `file:` / `smb:` 等协议等于给渲染层一个「打开任意本地文件/处理器」的原语。
 * 主进程所有外链出口（IPC handler + 两个窗口的 setWindowOpenHandler）共用这一份判定。
 */
export function isSafeExternalUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * HTTP 失败信息：必须能直接拿去排障。
 *
 * 旧文案只有「HTTP 405（空响应体）」——既看不出请求打到哪个地址、用的什么方法，
 * 也没有下一步线索；AI 诊断同样缺证据，容易继续编造接口路径。
 * 这里带上方法、完整 URL、压成单行的响应体摘要，并提示与库内同类成功工作流逐项比对。
 */
export function httpFailureMessage(input: {
  status: number
  method: string
  url: string
  responseText: string
  savedFilePath?: string
}): string {
  const { status, method, url, responseText, savedFilePath } = input
  let detail: string
  if (savedFilePath) {
    detail = `（响应已保存到 ${savedFilePath}）`
  } else {
    const normalized = responseText.replace(/\s+/g, ' ').trim()
    if (normalized) {
      const preview = normalized.length > 500 ? normalized.slice(0, 500) + '…' : normalized
      detail = `：${preview}`
    } else {
      detail = '（空响应体）'
    }
  }
  return `HTTP ${status} ${method} ${url}${detail}（排查提示：请核对请求方法、接口地址与版本路径、鉴权头是否和库内同类成功工作流一致）`
}
