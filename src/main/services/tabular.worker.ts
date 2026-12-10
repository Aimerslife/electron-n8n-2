/**
 * 表格数据解析 worker（常驻）：xlsx 全量解析是 4~6 秒的同步 CPU 操作，
 * 放主进程会冻结事件循环 —— 看板 7 卡逐卡取数期间整个应用无响应。
 *
 * 职责：
 *  1. file / webdav 的表格内容解析（xlsx 用 dense 模式，to_json 快 10 倍）；
 *  2. 按「文件路径 + mtime + size + sheet」缓存解析行集 —— 同一 xlsx 的 7 张卡
 *     只解析一次，第 2 张卡起命中缓存零延迟；
 *  3. 看板单卡取数（readRows → extractRows → filterRows → applySteps → applyBind），
 *     24854 行 × 7 卡的过滤/聚合也在这里跑，只把小结果集传回主进程。
 *
 * worker 不加载 electron；密码密文解密留在主进程，worker 只拿明文。
 * 同一会话内只保留一个缓存条目（最近使用），平衡内存与重复解析。
 */
import { statSync } from 'node:fs'
import { parentPort } from 'node:worker_threads'
import { request as undiciRequest } from 'undici'
import * as XLSX from 'xlsx'
import type { BoardQueryRequest, WidgetBind } from '@shared/types'
import { applyBind, filterRows, type BoardResultSet } from '@shared/board-data'
import { applySteps } from '@shared/board-preprocess'
import { BOARD_QUERY_ROW_LIMIT } from './board-rows'
import { parseCsv } from './csv'
import { extractRows, stringifyRows, type TabularRow } from './board-rows'

type Row = Record<string, unknown>

interface ParseRequest {
  kind: 'parse'
  reqId: number
  type: 'file' | 'webdav'
  config: Record<string, unknown>
  password: string
  maxRows: number
}

interface QueryRequest {
  kind: 'query'
  reqId: number
  source: { type: 'file' | 'webdav'; config: Record<string, unknown>; password: string }
  request: { widgetId: string; query: BoardQueryRequest['query']; bind: WidgetBind }
  /** join 预处理步骤右侧行集：主进程预读后随请求下发（dataSourceId → 行集） */
  joins?: Record<string, Row[]>
}

type WorkerRequest = ParseRequest | QueryRequest

interface WorkerResponse {
  reqId: number
  ok: boolean
  /** query 请求返回 BoardResultSet；parse 请求返回行集 */
  value?: unknown
  total?: number
  error?: string
}

interface CacheEntry {
  key: string
  rows: Row[]
}

let cache: CacheEntry | null = null

/** 缓存键：内容指纹（路径+mtime+size+sheet），文件一变自动失效 */
async function cacheKeyOf(type: 'file' | 'webdav', config: Record<string, unknown>): Promise<string> {
  // sheet 必须进键：同一工作簿的不同工作表是两份数据，漏掉会串表
  const sheet = String(config.sheet ?? '')
  if (type === 'file') {
    const path = String(config.path ?? '')
    try {
      const st = statSync(path)
      return `${type}:${path}:${st.mtimeMs}:${st.size}:${sheet}`
    } catch {
      return `${type}:${path}:missing:${sheet}`
    }
  }
  return `${type}:${String(config.url ?? '')}:${sheet}`
}

async function fetchBuffer(type: 'file' | 'webdav', config: Record<string, unknown>, password: string): Promise<Buffer> {
  if (type === 'file') {
    const { readFileSync } = await import('node:fs')
    return readFileSync(String(config.path ?? ''))
  }
  const url = String(config.url ?? '')
  if (!/^https?:\/\//i.test(url)) throw new Error('WebDAV 地址必须以 http:// 或 https:// 开头')
  const timeoutMs = Number(config.timeoutMs) > 0 ? Number(config.timeoutMs) : 30000
  const headers: Record<string, string> = {}
  const user = String(config.user ?? '')
  if (user) headers.Authorization = `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`
  const response = await undiciRequest(url, { headers, headersTimeout: timeoutMs, bodyTimeout: timeoutMs })
  if (response.statusCode >= 400) throw new Error(`WebDAV HTTP ${response.statusCode}：请检查地址与账号凭据`)
  return Buffer.from(await response.body.arrayBuffer())
}

/** 表格内容 → 行数组（xlsx 走 dense 解析，与主进程 parseTabularContent 同参） */
function parseTabular(
  ext: string,
  content: { text?: string; buffer?: Buffer },
  config: Record<string, unknown>,
  maxRows: number
): { value: TabularRow[]; total: number } {
  if (ext === '.json') {
    const parsed = JSON.parse(content.text ?? '') as unknown
    const arr = Array.isArray(parsed) ? parsed : [parsed]
    const limited = maxRows > 0 ? arr.slice(0, maxRows) : arr
    return { value: limited as TabularRow[], total: arr.length }
  }
  if (ext === '.csv' || ext === '.tsv' || ext === '.txt') {
    const delimiter = typeof config.delimiter === 'string' ? config.delimiter : 'auto'
    const header = config.header !== false
    const parsed = parseCsv(content.text ?? '', {
      delimiter: delimiter === 'auto' ? undefined : delimiter,
      header
    })
    const limited = maxRows > 0 ? parsed.rows.slice(0, maxRows) : parsed.rows
    return { value: limited, total: parsed.rows.length }
  }
  if (ext === '.xlsx' || ext === '.xls') {
    const workbook = XLSX.read(content.buffer, { type: 'buffer', dense: true })
    const sheetName =
      typeof config.sheet === 'string' && config.sheet ? config.sheet : workbook.SheetNames[0]
    if (!sheetName || !workbook.Sheets[sheetName]) {
      throw new Error(`工作表不存在：${sheetName || '(空)'}，可用：${workbook.SheetNames.join('、')}`)
    }
    const rows = XLSX.utils.sheet_to_json<Row>(workbook.Sheets[sheetName], {
      defval: null,
      raw: false
    })
    const limited = maxRows > 0 ? rows.slice(0, maxRows) : rows
    return { value: limited, total: rows.length }
  }
  throw new Error(`不支持的文件类型：${ext || '(无扩展名)'}，支持 csv / tsv / txt / json / xlsx / xls`)
}

/** 带缓存的行集解析：命中缓存直接返回；未命中解析后写入。total 恒为全量行数（与主进程 limitRows 语义一致） */
async function readRowsCached(req: ParseRequest): Promise<{ value: TabularRow[]; total: number }> {
  const ext = req.type === 'file' ? extnameOf(String(req.config.path ?? '')) : extnameOf(String(req.config.url ?? ''))
  // 仅缓存可缓存类型（xlsx 有真实解析成本；csv/json 解析廉价且 total 语义不同，直读）
  const cacheable = ext === '.xlsx' || ext === '.xls'
  const key = cacheable ? await cacheKeyOf(req.type, req.config) : ''
  let rows: TabularRow[]
  let total: number
  if (cacheable && cache && cache.key === key) {
    rows = cache.rows
    total = cache.rows.length
  } else {
    const buffer = await fetchBuffer(req.type, req.config, req.password)
    // 非 xlsx 类型（csv/tsv/txt/json）按文本解析：只给 buffer 会让 parseTabular 读到空字符串、
    // 静默返回 0 行（xlsx 才需要二进制 buffer）
    const isSheet = ext === '.xlsx' || ext === '.xls'
    const parsed = parseTabular(
      ext,
      isSheet ? { buffer } : { text: buffer.toString('utf8'), buffer },
      req.config,
      0
    )
    rows = parsed.value
    total = parsed.total
    if (cacheable) cache = { key, rows }
  }
  return { value: req.maxRows > 0 ? rows.slice(0, req.maxRows) : rows, total }
}

function extnameOf(p: string): string {
  const base = p.split(/[\\/]/).pop() ?? ''
  const dot = base.lastIndexOf('.')
  return dot <= 0 ? '' : base.slice(dot).toLowerCase()
}

/** 看板单卡取数：解析（带缓存）→ 行集提取 → 过滤聚合 → 字符串化 */
async function runQuery(req: QueryRequest): Promise<BoardResultSet> {
  let rawRows: Row[]
  if (req.request.query.kind === 'inline') {
    rawRows = (req.request.query.rows ?? []) as Row[]
  } else {
    const result = await readRowsCached({
      kind: 'parse',
      reqId: req.reqId,
      type: req.source.type,
      config: req.source.config,
      password: req.source.password,
      maxRows: 0
    })
    const maxRows =
      req.request.query.maxRows && req.request.query.maxRows > 0
        ? req.request.query.maxRows
        : BOARD_QUERY_ROW_LIMIT
    rawRows = extractRows(result.value.slice(0, maxRows), req.request.query.dataPath)
  }
  // 与主进程 runBoardQuery 同一管道口径：过滤 → 预处理步骤链（join 右表由主进程注入）→ 聚合
  const filtered = filterRows(rawRows, req.request.bind.filters)
  const joinSources = req.joins ? new Map(Object.entries(req.joins)) : undefined
  const stepsResult = applySteps(filtered, req.request.bind.steps, joinSources)
  const preprocessed = Array.isArray(stepsResult) ? stepsResult : stepsResult.rows
  const joinDiags = Array.isArray(stepsResult) ? undefined : stepsResult.joinDiags
  const resultSet = applyBind(preprocessed, req.request.bind)
  return {
    ...resultSet,
    rows: stringifyRows(resultSet.rows),
    ...(joinDiags?.length ? { joinDiags } : {})
  }
}

// 常驻 worker：启动完成即发 ready 信号，主线程客户端收到后才发首个请求（握手防死等）
const port = parentPort
if (!port) throw new Error('tabular.worker 只能作为 worker 线程启动')

// 启动完成即发 ready 握手：客户端 spawnWorker 收到首条消息才视为可用（防双向死等）
port.postMessage({ ready: true })

port.on('message', (req: WorkerRequest) => {
  void (async () => {
    try {
      if (req.kind === 'query') {
        const result = await runQuery(req)
        port.postMessage({ reqId: req.reqId, ok: true, value: result } satisfies WorkerResponse)
      } else {
        const result = await readRowsCached(req)
        port.postMessage({ reqId: req.reqId, ok: true, value: result.value, total: result.total } satisfies WorkerResponse)
      }
    } catch (error) {
      port.postMessage({
        reqId: req.reqId,
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      } satisfies WorkerResponse)
    }
  })()
})
