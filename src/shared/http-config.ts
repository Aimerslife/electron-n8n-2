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
}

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
  /** 缓存有效期（秒），最小 1 秒 */
  cacheTtlSec: number
  /**
   * 自定义缓存键（留空 = 方法 + URL + 请求体 自动生成）。
   * 需要强制刷新时改一个键即可，不必等过期。
   */
  cacheKey: string
}

export const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const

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
  cacheEnabled: false,
  cacheTtlSec: 300,
  cacheKey: ''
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
    out.push({ key, path, label: typeof row.label === 'string' ? row.label : undefined })
  }
  return out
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
    body: String(config.body ?? ''),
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
    cacheTtlSec: Math.max(1, Math.floor(Number(config.cacheTtlSec ?? DEFAULT_HTTP_CONFIG.cacheTtlSec) || 1)),
    cacheKey: String(config.cacheKey ?? '')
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
