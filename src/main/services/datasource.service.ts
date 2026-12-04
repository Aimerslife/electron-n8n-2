/**
 * M7 数据连接器服务：本地文件（CSV/JSON/Excel）/ API / SQLite / MySQL / PostgreSQL / WebDAV。
 *
 * 安全策略（对应开发文档 7.2）：
 *  - SQL 类与 WebDAV 数据源密码只存 safeStorage 密文（data_source.secret 列），绝不明文落盘；
 *    系统钥匙串不可用时拒绝保存带密码的数据源，而不是静默降级明文。
 *  - SQL 类数据源只允许 SELECT / WITH 开头的只读语句；SQLite 附加 readonly 打开双保险。
 *  - 文件路径不限制目录（用户本机单机应用，工作空间可任意切换），但只读打开。
 */
import { existsSync, readFileSync } from 'node:fs'
import { extname } from 'node:path'
import { safeStorage } from 'electron'
import { JSONPath } from 'jsonpath-plus'
import { request as undiciRequest } from 'undici'
// xlsx 是 CJS 包：ESM 主进程里只能走默认导入，命名导入在运行时拿不到
import XLSX from 'xlsx'
import type Database from 'better-sqlite3'
import type { DataSource, DataSourceType } from '@shared/types'
import type { DataSourcePreviewResult, DataSourceTestResult } from '@shared/api'
import { dataSourceDao, type DataSourceRow } from '../store/dao/datasource.dao'
import { workflowDao } from '../store/dao/workflow.dao'
import { newId, nowIso } from '../utils/id'
import { parseCsv } from './csv'
import { parseTabularViaWorker } from './tabular-client'
import { mainLog } from '../utils/logger'

/* ------------------------------------------------------------------ */
/* 密码密文                                                            */
/* ------------------------------------------------------------------ */

function encryptSecret(plain: string): string {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('系统钥匙串不可用，无法安全保存密码（可改用无密码账号或文件类数据源）')
  }
  return safeStorage.encryptString(plain).toString('base64')
}

function decryptSecret(cipher: string | null): string {
  if (!cipher) return ''
  try {
    return safeStorage.decryptString(Buffer.from(cipher, 'base64'))
  } catch {
    throw new Error('密码解密失败：可能是系统钥匙串变更，请重新录入密码')
  }
}

/* ------------------------------------------------------------------ */
/* 行记录工具                                                          */
/* ------------------------------------------------------------------ */

type Row = Record<string, unknown>

/** 从任意读取结果推导预览列：并集键，保持首现顺序 */
function deriveColumns(rows: Row[]): string[] {
  const columns: string[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (!seen.has(key)) {
        seen.add(key)
        columns.push(key)
      }
    }
  }
  return columns
}

function limitRows<T>(rows: T[], maxRows: number): { value: T[]; truncated: boolean } {
  if (maxRows <= 0 || rows.length <= maxRows) return { value: rows, truncated: false }
  return { value: rows.slice(0, maxRows), truncated: true }
}

/** SELECT/WITH 之外一律拒绝（SQLite 另有 readonly 双保险，MySQL/PostgreSQL 靠这道门） */
function assertReadOnlyQuery(sql: string): void {
  const stripped = sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .trim()
  if (!/^(select|with)\b/i.test(stripped)) {
    throw new Error('数据源只允许 SELECT / WITH 查询（防止误写）')
  }
}

/** 密码走 safeStorage secret 通道的数据源类型（SQL 类 + WebDAV + API 的 Token/密码） */
function isPasswordType(type: string): boolean {
  return type === 'mysql' || type === 'postgres' || type === 'webdav' || type === 'api'
}

/* ------------------------------------------------------------------ */
/* CSV 解析（实现在 ./csv，纯逻辑独立成模块便于单测）                    */
/* ------------------------------------------------------------------ */

export { parseCsv } from './csv'

/* ------------------------------------------------------------------ */
/* 各类型读取                                                          */
/* ------------------------------------------------------------------ */

export interface ReadPayloadOptions {
  type: DataSourceType
  config: Record<string, unknown>
  /** SQL 类数据源密码（明文，来自 secret 解密或表单直传） */
  password?: string
  maxRows?: number
}

export interface ReadPayloadResult {
  value: unknown
  total: number
}

function str(config: Record<string, unknown>, key: string): string {
  const value = config[key]
  return typeof value === 'string' ? value : ''
}

function num(config: Record<string, unknown>, key: string, fallback: number): number {
  const value = Number(config[key])
  return Number.isFinite(value) && value > 0 ? value : fallback
}

/** 按扩展名把内容解析成行集：本地文件与 WebDAV 拉取共用（xlsx 走 buffer，其余走文本） */
function parseTabularContent(
  ext: string,
  content: { text?: string; buffer?: Buffer },
  config: Record<string, unknown>,
  maxRows: number
): ReadPayloadResult {
  if (ext === '.json') {
    const parsed = JSON.parse(content.text ?? '') as unknown
    if (Array.isArray(parsed)) {
      const limited = limitRows(parsed, maxRows)
      return { value: limited.value, total: parsed.length }
    }
    return { value: parsed, total: 1 }
  }

  if (ext === '.csv' || ext === '.txt' || ext === '.tsv') {
    const delimiter = str(config, 'delimiter') || 'auto'
    const header = config.header !== false
    const parsed = parseCsv(content.text ?? '', {
      delimiter: delimiter === 'auto' ? undefined : delimiter,
      header
    })
    const limited = limitRows(parsed.rows, maxRows)
    return { value: limited.value, total: parsed.rows.length }
  }

  if (ext === '.xlsx' || ext === '.xls') {
    const workbook = XLSX.read(content.buffer, { type: 'buffer' })
    const sheetName = str(config, 'sheet') || workbook.SheetNames[0]
    if (!sheetName || !workbook.Sheets[sheetName]) {
      throw new Error(`工作表不存在：${sheetName || '(空)'}，可用：${workbook.SheetNames.join('、')}`)
    }
    const rows = XLSX.utils.sheet_to_json<Row>(workbook.Sheets[sheetName], {
      defval: null,
      raw: false
    })
    const limited = limitRows(rows, maxRows)
    return { value: limited.value, total: rows.length }
  }

  throw new Error(`不支持的文件类型：${ext || '(无扩展名)'}，支持 csv / tsv / txt / json / xlsx / xls`)
}

function readFilePayload(config: Record<string, unknown>, maxRows: number): ReadPayloadResult {
  const path = str(config, 'path')
  if (!path) throw new Error('未配置文件路径')
  if (!existsSync(path)) throw new Error(`文件不存在：${path}`)

  const ext = extname(path).toLowerCase()
  const isSheet = ext === '.xlsx' || ext === '.xls'
  return parseTabularContent(
    ext,
    isSheet ? { buffer: readFileSync(path) } : { text: readFileSync(path, 'utf8') },
    config,
    maxRows
  )
}

async function readApiPayload(
  config: Record<string, unknown>,
  password: string,
  maxRows: number
): Promise<ReadPayloadResult> {
  const url = str(config, 'url')
  if (!/^https?:\/\//i.test(url)) throw new Error('URL 必须以 http:// 或 https:// 开头')

  const method = (str(config, 'method') || 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET'
  const timeoutMs = num(config, 'timeoutMs', 30000)
  const headers: Record<string, string> = {}
  for (const item of (config.headers as Array<{ key?: unknown; value?: unknown }> | undefined) ?? []) {
    const key = typeof item?.key === 'string' ? item.key.trim() : ''
    if (key) headers[key] = typeof item?.value === 'string' ? item.value : ''
  }

  // 认证：bearer/basic 的凭据来自 secret 通道（Token / 密码）。
  // 调用方在 headers 里显式给了 Authorization 时以显式头为准（高级用法覆盖默认认证）。
  const auth = str(config, 'auth')
  if (!headers.Authorization) {
    if (auth === 'bearer' && password) {
      headers.Authorization = `Bearer ${password}`
    } else if (auth === 'basic' && (str(config, 'user') || password)) {
      headers.Authorization = `Basic ${Buffer.from(`${str(config, 'user')}:${password}`).toString('base64')}`
    }
  }

  const response = await undiciRequest(url, { method, headers, headersTimeout: timeoutMs, bodyTimeout: timeoutMs })
  const text = await response.body.text()
  if (response.statusCode >= 400) {
    throw new Error(`HTTP ${response.statusCode}：${text.slice(0, 200)}`)
  }

  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    throw new Error('响应不是合法 JSON（文本响应请用「下载文件 + 文件数据源」组合）')
  }

  const dataPath = str(config, 'dataPath').trim()
  const extracted = dataPath
    ? (JSONPath({ path: dataPath, json: json as object, wrap: true }) as unknown[])
    : json

  if (Array.isArray(extracted)) {
    const limited = limitRows(extracted, maxRows)
    return { value: limited.value, total: extracted.length }
  }
  return { value: extracted, total: 1 }
}

async function readWebdavPayload(
  config: Record<string, unknown>,
  password: string,
  maxRows: number
): Promise<ReadPayloadResult> {
  const url = str(config, 'url')
  if (!/^https?:\/\//i.test(url)) throw new Error('WebDAV 地址必须以 http:// 或 https:// 开头')
  let pathname: string
  try {
    pathname = new URL(url).pathname
  } catch {
    throw new Error('WebDAV 地址格式不正确')
  }
  const ext = extname(pathname).toLowerCase()
  if (!['.csv', '.tsv', '.txt', '.json', '.xlsx', '.xls'].includes(ext)) {
    throw new Error(`不支持的文件类型：${ext || '(无扩展名)'}，支持 csv / tsv / txt / json / xlsx / xls`)
  }

  const timeoutMs = num(config, 'timeoutMs', 30000)
  const headers: Record<string, string> = {}
  const user = str(config, 'user')
  if (user) {
    // Basic Auth：密码来自 safeStorage 解密（匿名账号省略该头）
    headers.Authorization = `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`
  }

  const response = await undiciRequest(url, { headers, headersTimeout: timeoutMs, bodyTimeout: timeoutMs })
  if (response.statusCode >= 400) {
    throw new Error(`WebDAV HTTP ${response.statusCode}：请检查地址与账号凭据`)
  }
  const buffer = Buffer.from(await response.body.arrayBuffer())
  const isSheet = ext === '.xlsx' || ext === '.xls'
  return parseTabularContent(
    ext,
    isSheet ? { buffer } : { text: buffer.toString('utf8') },
    config,
    maxRows
  )
}

async function readSqlitePayload(config: Record<string, unknown>, maxRows: number): Promise<ReadPayloadResult> {
  const file = str(config, 'file')
  const query = str(config, 'query')
  if (!file) throw new Error('未配置数据库文件路径')
  if (!query.trim()) throw new Error('未配置查询语句')
  if (!existsSync(file)) throw new Error(`数据库文件不存在：${file}`)
  assertReadOnlyQuery(query)

  // 延迟 import：让打包器把 better-sqlite3 视为主数据库同款外部依赖
  const { default: Database } = await import('better-sqlite3')
  let db: Database.Database | null = null
  try {
    db = new Database(file, { readonly: true, fileMustExist: true })
    const rows = db.prepare(query).all() as Row[]
    const limited = limitRows(rows, maxRows)
    return { value: limited.value, total: rows.length }
  } finally {
    db?.close()
  }
}

/** SQL 语句级超时：慢查询不中止会占死连接，轮询场景还会逐轮叠积 */
const QUERY_TIMEOUT_MS = 20_000

/** mysql2 无语句级超时参数：race 兜底，超时回调负责让底层 promise reject（如 destroy 连接） */
function withQueryTimeout<T>(promise: Promise<T>, onTimeout: () => void): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const gate = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onTimeout()
      reject(new Error(`SQL 查询超过 ${Math.round(QUERY_TIMEOUT_MS / 1000)}s 未返回，已中止`))
    }, QUERY_TIMEOUT_MS)
  })
  return Promise.race([promise, gate]).finally(() => clearTimeout(timer))
}

async function readMysqlPayload(
  config: Record<string, unknown>,
  password: string,
  maxRows: number
): Promise<ReadPayloadResult> {
  const host = str(config, 'host') || '127.0.0.1'
  const port = num(config, 'port', 3306)
  const user = str(config, 'user')
  const database = str(config, 'database')
  const query = str(config, 'query')
  if (!user) throw new Error('未配置用户名')
  if (!database) throw new Error('未配置数据库名')
  if (!query.trim()) throw new Error('未配置查询语句')
  assertReadOnlyQuery(query)

  let mysql: typeof import('mysql2/promise')
  try {
    mysql = await import('mysql2/promise')
  } catch {
    throw new Error('MySQL 驱动未安装（mysql2），请重新安装应用依赖')
  }

  const connection = await mysql.createConnection({
    host,
    port,
    user,
    password,
    database,
    connectTimeout: 8000
  })
  try {
    // mysql2 无语句级超时参数：race 一层兜底，超时 destroy 连接让 query promise reject
    const [result] = await withQueryTimeout(connection.query(query), () => connection.destroy())
    const rows = (Array.isArray(result) ? result : [result]) as Row[]
    const limited = limitRows(rows, maxRows)
    return { value: limited.value, total: rows.length }
  } finally {
    await connection.end().catch(() => {
      /* destroy() 之后再 end() 会报错，连接已死无需清理 */
    })
  }
}

async function readPostgresPayload(
  config: Record<string, unknown>,
  password: string,
  maxRows: number
): Promise<ReadPayloadResult> {
  const host = str(config, 'host') || '127.0.0.1'
  const port = num(config, 'port', 5432)
  const user = str(config, 'user')
  const database = str(config, 'database')
  const query = str(config, 'query')
  if (!user) throw new Error('未配置用户名')
  if (!database) throw new Error('未配置数据库名')
  if (!query.trim()) throw new Error('未配置查询语句')
  assertReadOnlyQuery(query)

  // 延迟 import：与 mysql2 同款——不连库时不加载驱动
  let pg: typeof import('pg')
  try {
    pg = await import('pg')
  } catch {
    throw new Error('PostgreSQL 驱动未安装（pg），请重新安装应用依赖')
  }

  const client = new pg.Client({
    host,
    port,
    user,
    password,
    database,
    connectionTimeoutMillis: 8000,
    // 语句级超时：慢查询由 PostgreSQL 服务端中止（connectTimeout 只管建连）
    statement_timeout: QUERY_TIMEOUT_MS
  })
  await client.connect()
  try {
    const result = await client.query(query)
    const rows = (result.rows ?? []) as Row[]
    const limited = limitRows(rows, maxRows)
    return { value: limited.value, total: rows.length }
  } finally {
    await client.end()
  }
}

export async function readPayload(options: ReadPayloadOptions): Promise<ReadPayloadResult> {
  const maxRows = Math.max(0, options.maxRows ?? 0)
  switch (options.type) {
    case 'file':
      return readFilePayload(options.config, maxRows)
    case 'api':
      return readApiPayload(options.config, options.password ?? '', maxRows)
    case 'sqlite':
      return readSqlitePayload(options.config, maxRows)
    case 'mysql':
      return readMysqlPayload(options.config, options.password ?? '', maxRows)
    case 'postgres':
      return readPostgresPayload(options.config, options.password ?? '', maxRows)
    case 'webdav':
      return readWebdavPayload(options.config, options.password ?? '', maxRows)
    default:
      throw new Error(`未知数据源类型：${options.type as string}`)
  }
}

/* ------------------------------------------------------------------ */
/* API 数据源轮询（M7）：定时拉取 → 内存缓存，运行时直接吃缓存零延迟      */
/* ------------------------------------------------------------------ */

interface PollCacheEntry {
  value: unknown
  /** 0 表示从未成功拉到过数据 */
  fetchedAt: number
  /** 最近一次刷新失败原因；已有旧值时失败不覆盖数据（运行不被单次抖动打断） */
  error: string | null
}

const pollTimers = new Map<string, NodeJS.Timeout>()
const pollCache = new Map<string, PollCacheEntry>()
/** 上一轮还没回来的数据源 id：轮询重入保护（慢对端时 setInterval 逐轮叠积并发连接） */
const pollInflight = new Set<string>()

/** 轮询间隔下限：防止误配 1 秒把对端 API 打爆 */
const POLL_INTERVAL_MIN_SEC = 30

function pollConfigOf(config: Record<string, unknown>): { enabled: boolean; intervalMs: number } {
  const sec = Number(config.pollIntervalSec)
  const intervalMs = Number.isFinite(sec) && sec >= POLL_INTERVAL_MIN_SEC ? sec * 1000 : 0
  return { enabled: config.poll === true && intervalMs > 0, intervalMs }
}

async function refreshPollCache(id: string): Promise<void> {
  // 重入保护：上一轮还没回来就跳过本轮（慢对端/慢查询时避免逐轮叠积并发连接与查询）
  if (pollInflight.has(id)) return
  const row = dataSourceDao.get(id)
  if (!row) return
  let config: Record<string, unknown>
  try {
    config = JSON.parse(row.configJson) as Record<string, unknown>
  } catch {
    return
  }
  const password = isPasswordType(row.type) ? decryptSecret(row.secret) : ''
  pollInflight.add(id)
  try {
    const result = await readPayload({ type: row.type as DataSourceType, config, password, maxRows: 0 })
    pollCache.set(id, { value: result.value, fetchedAt: Date.now(), error: null })
  } catch (error) {
    const prev = pollCache.get(id)
    const message = error instanceof Error ? error.message : String(error)
    pollCache.set(id, { value: prev?.value ?? null, fetchedAt: prev?.fetchedAt ?? 0, error: message })
    mainLog.warn(`数据源轮询失败：${row.name}`, message)
  } finally {
    pollInflight.delete(id)
  }
}

export function stopPolling(id: string): void {
  const timer = pollTimers.get(id)
  if (timer) {
    clearInterval(timer)
    pollTimers.delete(id)
  }
  pollCache.delete(id)
}

function startPolling(id: string, config: Record<string, unknown>): void {
  stopPolling(id)
  const { enabled, intervalMs } = pollConfigOf(config)
  if (!enabled) return
  void refreshPollCache(id) // 先立即拉一次，不等第一个间隔
  const timer = setInterval(() => void refreshPollCache(id), intervalMs)
  timer.unref?.()
  pollTimers.set(id, timer)
}

/** 应用启动时挂载所有开了轮询的 API 数据源 */
export function startDataSourcePolling(): void {
  for (const row of dataSourceDao.list()) {
    if (row.type !== 'api') continue
    let config: Record<string, unknown>
    try {
      config = JSON.parse(row.configJson) as Record<string, unknown>
    } catch {
      continue
    }
    if (pollConfigOf(config).enabled) startPolling(row.id, config)
  }
}

/* ------------------------------------------------------------------ */
/* CRUD / 测试 / 预览                                                  */
/* ------------------------------------------------------------------ */

function toDataSource(row: DataSourceRow): DataSource {
  let config: Record<string, unknown>
  try {
    config = JSON.parse(row.configJson) as Record<string, unknown>
  } catch {
    config = {}
  }
  // SQL 类 config 里不回传密码字段（hasPassword 表达有无）
  if (isPasswordType(row.type) && typeof config.password === 'string') delete config.password
  return {
    id: row.id,
    name: row.name,
    type: row.type as DataSourceType,
    config,
    hasPassword: Boolean(row.secret),
    lastTestAt: row.lastTestAt,
    lastTestOk: row.lastTestOk === null || row.lastTestOk === undefined ? null : row.lastTestOk === 1,
    lastTestMessage: row.lastTestMessage,
    lastTestLatencyMs: row.lastTestLatencyMs,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  }
}

export function listDataSources(): DataSource[] {
  return dataSourceDao.list().map(toDataSource)
}

export function getDataSource(id: string): DataSource | null {
  const row = dataSourceDao.get(id)
  return row ? toDataSource(row) : null
}

/** 供引擎执行器调用：读数据 + 解密密码；开了轮询的数据源直接吃缓存（零网络延迟） */
export async function readDataSourceById(id: string, maxRows = 0): Promise<unknown> {
  const cached = pollCache.get(id)
  if (cached && cached.fetchedAt > 0) {
    if (cached.value === null && cached.error) {
      throw new Error(`轮询数据源暂无可用数据：${cached.error}`)
    }
    return cached.value
  }
  const row = dataSourceDao.get(id)
  if (!row) throw new Error(`数据源不存在：${id}`)
  const config = JSON.parse(row.configJson) as Record<string, unknown>
  const password = isPasswordType(row.type) ? decryptSecret(row.secret) : ''

  // 表格类数据源走 worker 解析 + mtime 缓存：xlsx 引擎取数与看板共享同一次解析，
  // 且主进程事件循环不再被 4~6 秒的同步解析阻塞（worker 不可用时回退同步读取）
  if (row.type === 'file' || row.type === 'webdav') {
    const viaWorker = await parseTabularViaWorker({ type: row.type, config, password, maxRows })
    if (viaWorker) return viaWorker.value
  }

  const result = await readPayload({ type: row.type as DataSourceType, config, password, maxRows })
  return result.value
}

export function createDataSource(input: {
  name: string
  type: DataSourceType
  config: Record<string, unknown>
  password?: string
}): DataSource {
  const now = nowIso()
  const config = { ...input.config }
  let secret: string | null = null
  if (isPasswordType(input.type) && input.password) {
    secret = encryptSecret(input.password)
  }
  const row: DataSourceRow = {
    id: newId(),
    name: input.name.trim(),
    type: input.type,
    configJson: JSON.stringify(config),
    secret,
    lastTestAt: null,
    lastTestOk: null,
    lastTestMessage: null,
    lastTestLatencyMs: null,
    createdAt: now,
    updatedAt: now
  }
  dataSourceDao.create(row)
  if (input.type === 'api') startPolling(row.id, config)
  return toDataSource(row)
}

export function updateDataSource(input: {
  id: string
  name?: string
  config?: Record<string, unknown>
  /** undefined = 不改；null = 清除 */
  password?: string | null
}): DataSource {
  const existing = dataSourceDao.get(input.id)
  if (!existing) throw new Error(`数据源不存在：${input.id}`)

  const patch: { name?: string; configJson?: string; secret?: string | null; updatedAt: string } = {
    updatedAt: nowIso()
  }
  if (input.name !== undefined) patch.name = input.name.trim()
  if (input.config !== undefined) {
    const config = { ...input.config }
    patch.configJson = JSON.stringify(config)
  }
  if (isPasswordType(existing.type)) {
    if (input.password === null) patch.secret = null
    else if (typeof input.password === 'string' && input.password) patch.secret = encryptSecret(input.password)
  }
  dataSourceDao.update(input.id, patch)
  // 轮询配置可能变了：无论开关/间隔如何都重挂一次（startPolling 内部先停旧的）
  if (existing.type === 'api') {
    const next = dataSourceDao.get(input.id)!
    const config = JSON.parse(next.configJson) as Record<string, unknown>
    startPolling(input.id, config)
  }
  return toDataSource(dataSourceDao.get(input.id)!)
}

export function removeDataSource(id: string): void {
  const existing = dataSourceDao.get(id)
  if (!existing) throw new Error(`数据源不存在：${id}`)
  stopPolling(id)
  dataSourceDao.remove(id)
}

/** 回写连接测试结果：列表卡片健康徽标的数据来源。updatedAt 不动——配置没变，不参与排序扰动 */
export function reportDataSourceTest(input: {
  id: string
  ok: boolean
  message: string
  latencyMs: number
}): DataSource {
  const existing = dataSourceDao.get(input.id)
  if (!existing) throw new Error(`数据源不存在：${input.id}`)
  dataSourceDao.update(input.id, {
    lastTestAt: nowIso(),
    lastTestOk: input.ok,
    lastTestMessage: input.message.slice(0, 500),
    lastTestLatencyMs: Math.max(0, Math.round(input.latencyMs)),
    updatedAt: existing.updatedAt
  })
  return toDataSource(dataSourceDao.get(input.id)!)
}

/* ------------------------------------------------------------------ */
/* 引用检查：删除前找出哪些工作流的节点在用这个数据源                    */
/* ------------------------------------------------------------------ */

/** 深度遍历节点对象，找值恰好等于数据源 id 的字符串。
 *  datasource.read / script 执行器都从节点 config.dataSourceId 取引用，
 *  这里不做 schema 假设、整节点深搜——节点 id 是另一种 id，不会误报。 */
function mentionsDataSourceId(value: unknown, id: string, depth = 0): boolean {
  if (depth > 8) return false
  if (typeof value === 'string') return value === id
  if (Array.isArray(value)) return value.some((item) => mentionsDataSourceId(item, id, depth + 1))
  if (value && typeof value === 'object') {
    return Object.values(value).some((item) => mentionsDataSourceId(item, id, depth + 1))
  }
  return false
}

/** 引用检查只看草稿图（运行前必经的编辑态）；draft_json 解析失败按无引用处理 */
export function findDataSourceReferences(id: string): Array<{ workflowId: string; workflowName: string }> {
  const references = new Map<string, string>()
  for (const row of workflowDao.all(true)) {
    let draft: unknown
    try {
      draft = JSON.parse(row.draft_json)
    } catch {
      continue
    }
    const nodes = (draft as { nodes?: unknown[] }).nodes ?? []
    if (nodes.some((node) => mentionsDataSourceId(node, id))) {
      references.set(row.id, row.name)
    }
  }
  return [...references].map(([workflowId, workflowName]) => ({ workflowId, workflowName }))
}

export async function testDataSource(input: {
  id?: string
  type?: DataSourceType
  config?: Record<string, unknown>
  password?: string | null
}): Promise<DataSourceTestResult> {
  const startedAt = Date.now()
  let type: DataSourceType
  let config: Record<string, unknown>
  let password = input.password ?? ''

  if (input.id) {
    const row = dataSourceDao.get(input.id)
    if (!row) throw new Error(`数据源不存在：${input.id}`)
    type = row.type as DataSourceType
    config = JSON.parse(row.configJson) as Record<string, unknown>
    if (input.password === undefined) password = isPasswordType(row.type) ? decryptSecret(row.secret) : ''
  } else {
    if (!input.type) throw new Error('测试草稿数据源必须提供 type')
    type = input.type
    config = input.config ?? {}
  }

  try {
    const result = await readPayload({ type, config, password, maxRows: 5 })
    const rows = Array.isArray(result.value) ? result.value.length : 1
    return {
      ok: true,
      message: `连接成功，数据量 ${result.total} 条（抽样 ${rows} 条）`,
      latencyMs: Date.now() - startedAt,
      rowCount: result.total
    }
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
      latencyMs: Date.now() - startedAt
    }
  }
}

export async function previewDataSource(id: string, limit = 50): Promise<DataSourcePreviewResult> {
  const row = dataSourceDao.get(id)
  if (!row) throw new Error(`数据源不存在：${id}`)
  const config = JSON.parse(row.configJson) as Record<string, unknown>
  const password = isPasswordType(row.type) ? decryptSecret(row.secret) : ''
  const result = await readPayload({ type: row.type as DataSourceType, config, password, maxRows: limit })

  let rows: Row[]
  let truncated = false
  if (Array.isArray(result.value)) {
    rows = result.value as Row[]
    truncated = rows.length >= limit && result.total > rows.length
    if (rows.length && typeof rows[0] !== 'object') {
      rows = rows.map((item, index) => ({ [`值${index + 1}`]: item as unknown }))
    }
  } else if (result.value && typeof result.value === 'object') {
    rows = [result.value as Row]
  } else {
    rows = [{ 值: result.value }]
  }

  return {
    columns: deriveColumns(rows),
    rows: rows.map((row) => stringifyRow(row)),
    total: result.total,
    truncated
  }
}

/** 预览单元格转字符串，避免 DataTable 渲染 [object Object] */
function stringifyRow(row: Row): Row {
  const out: Row = {}
  for (const [key, value] of Object.entries(row)) {
    if (value === null || value === undefined) out[key] = ''
    else if (typeof value === 'object') out[key] = JSON.stringify(value)
    else out[key] = value
  }
  return out
}
