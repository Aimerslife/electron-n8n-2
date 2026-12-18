/**
 * 数据分析 Agent 的只读数据工具层。
 *
 * 与 ai-tools.ts（工作流库/运行历史）同构，但多两道闸门：
 *  1. 设置授权：dataAgent.allowAll / dataSourceIds（默认拒绝）；
 *  2. 用户引用：只有本轮会话里显式引用的数据源才可访问。
 * 两道闸门都过才允许读数 —— 越权一律返回错误文本给模型，不抛异常。
 *
 * 数据量闸门：工具只把「聚合后 / 采样后」的小结果回给模型，
 * 原始行留在主进程内存（dataset 缓存），模型看不到也带不走全量数据。
 */
import type { ChartKind, DataSource } from '@shared/types'
import type { DataAgentArtifact } from '@shared/api'
import { applyBind, filterRows } from '@shared/board-data'
import type { WidgetBind } from '@shared/types'
import { getSettings } from './config.service'
import { listDataSources, readDataSourceById } from './datasource.service'
import { BOARD_QUERY_ROW_LIMIT, extractRows, stringifyRows } from './board-rows'
import { mainLog } from '../utils/logger'

type Row = Record<string, unknown>

/** 工具循环轮次上限：数据分析常需「看结构 → 试聚合 → 再聚合」，比工作流生成多给两轮 */
export const MAX_DATA_TOOL_ROUNDS = 6

/** 单次读数行数上限：与看板取数同源，避免把百万行读进主进程内存 */
const READ_ROW_LIMIT = BOARD_QUERY_ROW_LIMIT
/** 回给模型的明细行上限：再多的行对模型无意义，只会烧 token */
const MAX_QUERY_ROWS = 50
/** 回给模型的聚合结果行上限 */
const MAX_AGG_ROWS = 200
/** 单个单元格回给模型时的字符上限（长 JSON / 长文本截断） */
const MAX_CELL_CHARS = 200
/** 单次工具结果 JSON 字符上限（超限截断并告知模型） */
const MAX_RESULT_CHARS = 24_000
/** 一次回答最多携带的产物数（表格/图表），多了渲染层也放不下 */
export const MAX_ARTIFACTS = 6

/* ---------------- 权限闸门 ---------------- */

export interface RejectedSource {
  id: string
  name: string
  reason: 'unauthorized' | 'missing'
}

/** 本轮 Agent 的可访问范围：设置授权 ∩ 用户引用 */
export interface DataToolContext {
  /** 可访问的数据源（id → 实体） */
  allowed: Map<string, DataSource>
  /** 被闸门拦下的引用（给模型与用户看的原因） */
  rejected: RejectedSource[]
  /** 已读入的行集缓存（同一轮内多次工具调用共享一次读取） */
  datasets: Map<string, Row[]>
}

/**
 * 组装本轮上下文：先按设置算授权集合，再与用户引用求交。
 * allowAll=true 时授权集合 = 全部数据源；否则只认白名单（白名单里已删除的 id 自然落空）。
 */
export function createDataToolContext(referencedIds: string[]): DataToolContext {
  const config = getSettings().dataAgent
  const all = listDataSources()
  const byId = new Map(all.map((source) => [source.id, source]))
  const whitelist = new Set(config?.dataSourceIds ?? [])

  const allowed = new Map<string, DataSource>()
  const rejected: RejectedSource[] = []
  const seen = new Set<string>()
  for (const rawId of referencedIds) {
    const id = rawId.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    const source = byId.get(id)
    if (!source) {
      rejected.push({ id, name: id, reason: 'missing' })
      continue
    }
    if (config?.allowAll || whitelist.has(id)) allowed.set(id, source)
    else rejected.push({ id, name: source.name, reason: 'unauthorized' })
  }
  return { allowed, rejected, datasets: new Map() }
}

/* ---------------- 值压紧 ---------------- */

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? 'null'
  } catch {
    return String(value)
  }
}

function compact(value: unknown): unknown {
  const json = safeStringify(value)
  if (json.length <= MAX_RESULT_CHARS) return value
  return json.slice(0, MAX_RESULT_CHARS) + '…（已截断，原始 ' + json.length + ' 字符）'
}

/** 单元格压紧：对象转 JSON 串、超长截断，模型看到的是干净标量 */
function cellOf(value: unknown): unknown {
  if (value === null || value === undefined) return null
  if (typeof value === 'object') {
    const text = safeStringify(value)
    return text.length > MAX_CELL_CHARS ? text.slice(0, MAX_CELL_CHARS) + '…' : text
  }
  if (typeof value === 'string' && value.length > MAX_CELL_CHARS) {
    return value.slice(0, MAX_CELL_CHARS) + '…'
  }
  return value
}

function slimRows(rows: Row[], columns: string[]): Row[] {
  return rows.map((row) => {
    const out: Row = {}
    for (const key of columns) out[key] = cellOf(row[key])
    return out
  })
}

/** 列名并集（保持首现顺序） */
function deriveColumns(rows: Row[]): string[] {
  const columns: string[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (seen.has(key)) continue
      seen.add(key)
      columns.push(key)
    }
  }
  return columns
}

/* ---------------- 读取（带缓存） ---------------- */

async function datasetOf(ctx: DataToolContext, id: string): Promise<Row[]> {
  const cached = ctx.datasets.get(id)
  if (cached) return cached
  const value = await readDataSourceById(id, READ_ROW_LIMIT)
  const rows = extractRows(value)
  ctx.datasets.set(id, rows)
  return rows
}

/** 参数宽容读取：模型偶尔把 id / 数字写成字符串 */
function strArg(args: Record<string, unknown>, key: string): string {
  const value = args[key]
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

function numArg(args: Record<string, unknown>, key: string, fallback: number): number {
  const value = Number(args[key])
  return Number.isFinite(value) ? value : fallback
}

function strListArg(args: Record<string, unknown>, key: string): string[] {
  const value = args[key]
  if (Array.isArray(value)) {
    return value.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean)
  }
  if (typeof value === 'string' && value.trim()) return [value.trim()]
  return []
}

/** filters 归一化：[{key,value}]，value 一律转字符串（与看板 filterRows 口径一致） */
function filtersArg(args: Record<string, unknown>): WidgetBind['filters'] {
  const raw = args.filters
  if (!Array.isArray(raw)) return undefined
  const out: Array<{ key: string; value: string }> = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const key = strArg(item as Record<string, unknown>, 'key')
    if (!key) continue
    out.push({ key, value: strArg(item as Record<string, unknown>, 'value') })
  }
  return out.length ? out : undefined
}

const CHART_KINDS = new Set<ChartKind>([
  'line',
  'bar',
  'pie',
  'area',
  'scatter',
  'funnel',
  'gauge',
  'radar',
  'heatmap',
  'waterfall',
  'treemap',
  'combo'
])

/** 图表形态：只接受已实现的白名单，其余回落柱状 */
function chartKindArg(args: Record<string, unknown>): ChartKind {
  const raw = strArg(args, 'chartKind')
  return CHART_KINDS.has(raw as ChartKind) ? (raw as ChartKind) : 'bar'
}

/* ---------------- 工具定义（prompt 清单与执行分发共用同一份） ---------------- */

interface DataToolDef {
  name: string
  signature: string
  description: string
}

export const DATA_TOOL_DEFS: DataToolDef[] = [
  {
    name: 'list_datasources',
    signature: 'list_datasources {}',
    description: '列出本轮可访问的数据源（id / 名称 / 类型）。只有用户引用且已在设置里授权的数据源会出现'
  },
  {
    name: 'describe_datasource',
    signature: 'describe_datasource {"dataSourceId": "…"}',
    description: '查看一个数据源的字段清单、总行数与前几行样例 —— 写聚合前先看结构，不要凭空猜字段名'
  },
  {
    name: 'query_datasource',
    signature:
      'query_datasource {"dataSourceId": "…", "columns": ["可选投影列"], "filters": [{"key":"列","value":"包含词"}], "limit": 20}',
    description: `按条件过滤并取明细行（最多 ${MAX_QUERY_ROWS} 行），用于核对具体数值或查看原始记录`
  },
  {
    name: 'aggregate_datasource',
    signature:
      'aggregate_datasource {"dataSourceId": "…", "category": "分组维度列", "values": ["指标列"], "agg": "sum|avg|max|min|count", "filters": [{"key":"列","value":"包含词"}], "topN": 10, "chartKind": "bar"}',
    description:
      '按维度分组聚合（复用看板同一套聚合口径）。这是回答「多少 / 排名 / 占比」的主力工具：不要用 query_datasource 拉全量行自己心算'
  }
]

const TOOL_NAMES = new Set(DATA_TOOL_DEFS.map((tool) => tool.name))

export const DATA_TOOLS_PROMPT = [
  '## 数据工具（只读）',
  '',
  '你可以调用只读工具查询用户引用的数据源。典型流程：先 describe_datasource 看字段，再 aggregate_datasource 做统计，必要时 query_datasource 核对明细。',
  '',
  '需要调用工具时，每轮输出且只输出一个 JSON 对象：',
  '{"tool": "工具名", "args": {参数}}',
  '系统会执行工具并把结果作为下一条用户消息返回给你，然后你再决策（继续调用下一个工具，或输出最终回答）。',
  '',
  '可用工具：',
  ...DATA_TOOL_DEFS.map((tool) => '- ' + tool.signature + '　' + tool.description),
  '',
  '规则：',
  '- 字段名必须来自 describe_datasource 的结果，禁止凭猜测拼字段名；报「字段不存在」时先看结构再重试',
  '- 统计类问题一律用 aggregate_datasource，不要拉全量行自己算（工具结果会被截断，心算必然出错）',
  '- 每轮只能调用一个工具；信息足够后立即输出最终回答',
  `- 最多连续调用 ${MAX_DATA_TOOL_ROUNDS} 轮`,
  '- 不要调用不存在的工具、不要虚构工具结果；工具报错时先检查参数或放弃工具直接回答',
  '- 只能访问用户本轮引用的数据源；工具报错「未授权」时如实告知用户去设置页开启，不要绕路'
].join('\n')

/* ---------------- 决策解析（纯函数） ---------------- */

export function extractDataToolDecision(
  raw: Record<string, unknown>
): { name: string; args: Record<string, unknown> } | null {
  const name = raw.tool
  if (typeof name !== 'string' || !TOOL_NAMES.has(name.trim())) return null
  const args =
    raw.args && typeof raw.args === 'object' && !Array.isArray(raw.args)
      ? (raw.args as Record<string, unknown>)
      : {}
  return { name: name.trim(), args }
}

/** 最终回答解析：{"reply": "markdown"}；非 JSON 时整段当作回答（模型没走协议也要能用） */
export function extractDataReply(content: string): string | null {
  const trimmed = content.trim()
  if (!trimmed) return null
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/)
  const body = (fenced ? fenced[1] : trimmed).trim()
  const tryParse = (text: string): Record<string, unknown> | undefined => {
    try {
      const parsed = JSON.parse(text) as unknown
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : undefined
    } catch {
      return undefined
    }
  }
  const direct = tryParse(body) ?? (() => {
    const start = body.indexOf('{')
    const end = body.lastIndexOf('}')
    return start >= 0 && end > start ? tryParse(body.slice(start, end + 1)) : undefined
  })()
  if (!direct) return trimmed
  if (typeof direct.reply === 'string' && direct.reply.trim()) return direct.reply.trim()
  // 工具决策形态不是回答：返回 null，让调用方判为「模型没给结论」
  if (typeof direct.tool === 'string') return null
  // 其它 JSON 形态（模型没按 reply 字段走）：整段文本就是回答
  return trimmed
}

/* ---------------- 工具执行 ---------------- */

export interface DataToolOutcome {
  /** false = 工具报错（result 里带错误说明，模型据此调整） */
  ok: boolean
  result: unknown
  /** 给渲染层工具步骤卡的一句话摘要 */
  summary: string
  /** 本次工具产出的可视化产物（表格/图表），主进程已算好 */
  artifact?: Omit<DataAgentArtifact, 'id'>
}

/** 越权/不存在的统一拒绝：返回可读错误，不抛异常（模型能据此向用户解释） */
function deny(ctx: DataToolContext, id: string): DataToolOutcome {
  const rejected = ctx.rejected.find((item) => item.id === id)
  if (rejected?.reason === 'missing') {
    return {
      ok: false,
      result: { error: `数据源 ${id} 不存在（可能已被删除）。可用 list_datasources 查看本轮可访问的数据源。` },
      summary: '数据源不存在'
    }
  }
  return {
    ok: false,
    result: {
      error: `数据源 ${id} 未授权给数据分析 Agent。请告知用户到「设置 → 数据分析 Agent」开启该数据源（或允许全部），不要尝试绕路。`
    },
    summary: '未授权的数据源'
  }
}

function requireAllowed(ctx: DataToolContext, id: string): DataToolOutcome | null {
  if (!id) {
    return {
      ok: false,
      result: { error: '缺少 dataSourceId。先用 list_datasources 拿到可访问的数据源 id。' },
      summary: '缺少 dataSourceId'
    }
  }
  return ctx.allowed.has(id) ? null : deny(ctx, id)
}

export async function executeDataTool(
  ctx: DataToolContext,
  name: string,
  args: Record<string, unknown>
): Promise<DataToolOutcome> {
  try {
    switch (name) {
      case 'list_datasources': {
        const list = [...ctx.allowed.values()].map((source) => ({
          id: source.id,
          name: source.name,
          type: source.type
        }))
        return {
          ok: true,
          result: {
            total: list.length,
            datasources: list,
            ...(ctx.rejected.length
              ? {
                  rejected: ctx.rejected.map((item) => ({
                    id: item.id,
                    name: item.name,
                    reason: item.reason === 'missing' ? '数据源不存在' : '未在设置里授权给 Agent'
                  }))
                }
              : {})
          },
          summary: `列出 ${list.length} 个可访问数据源` + (ctx.rejected.length ? `（${ctx.rejected.length} 个被拦下）` : '')
        }
      }

      case 'describe_datasource': {
        const id = strArg(args, 'dataSourceId')
        const denied = requireAllowed(ctx, id)
        if (denied) return denied
        const source = ctx.allowed.get(id)!
        const rows = await datasetOf(ctx, id)
        const columns = deriveColumns(rows)
        return {
          ok: true,
          result: compact({
            id,
            name: source.name,
            type: source.type,
            rowCount: rows.length,
            columns,
            sample: slimRows(rows.slice(0, 5), columns)
          }),
          summary: `查看「${source.name}」结构：${columns.length} 列 / ${rows.length} 行`
        }
      }

      case 'query_datasource': {
        const id = strArg(args, 'dataSourceId')
        const denied = requireAllowed(ctx, id)
        if (denied) return denied
        const source = ctx.allowed.get(id)!
        const all = await datasetOf(ctx, id)
        // 工具里的 filters 由模型显式拼出：保持旧口径（缺列即不匹配），
        // 不启用看板那套「缺列自动忽略」——否则字段名写错会静默返回全量行。
        const filtered = filterRows(all, filtersArg(args), { strict: true })
        const available = deriveColumns(filtered)
        const wanted = strListArg(args, 'columns').filter((key) => available.includes(key))
        const columns = wanted.length ? wanted : available
        const limit = Math.min(MAX_QUERY_ROWS, Math.max(1, Math.floor(numArg(args, 'limit', 20))))
        const page = filtered.slice(0, limit)
        const rows = slimRows(page, columns)
        const title = `${source.name} · 明细`
        return {
          ok: true,
          result: compact({
            dataSourceId: id,
            matchedRows: filtered.length,
            returnedRows: rows.length,
            columns,
            rows
          }),
          summary: `查询「${source.name}」明细：命中 ${filtered.length} 行，取前 ${rows.length} 行`,
          artifact: {
            kind: 'table',
            title,
            columns,
            rows: stringifyRows(slimRows(page, columns)),
            total: filtered.length
          }
        }
      }

      case 'aggregate_datasource': {
        const id = strArg(args, 'dataSourceId')
        const denied = requireAllowed(ctx, id)
        if (denied) return denied
        const source = ctx.allowed.get(id)!
        const all = await datasetOf(ctx, id)
        // 工具里的 filters 由模型显式拼出：保持旧口径（缺列即不匹配），
        // 不启用看板那套「缺列自动忽略」——否则字段名写错会静默返回全量行。
        const filtered = filterRows(all, filtersArg(args), { strict: true })
        const available = deriveColumns(filtered)
        const category = strArg(args, 'category')
        const values = strListArg(args, 'values').filter((key) => available.includes(key))
        const aggRaw = strArg(args, 'agg')
        const agg = (['sum', 'avg', 'max', 'min', 'count', 'none'].includes(aggRaw)
          ? aggRaw
          : values.length
            ? 'sum'
            : 'count') as WidgetBind['agg']
        const topN = Math.min(MAX_AGG_ROWS, Math.max(0, Math.floor(numArg(args, 'topN', 0))))

        const missing: string[] = []
        if (category && !available.includes(category)) missing.push(category)
        for (const key of strListArg(args, 'values')) if (!available.includes(key)) missing.push(key)
        if (missing.length) {
          return {
            ok: false,
            result: {
              error: `字段不存在：${missing.join('、')}。该数据源的字段为：${available.join('、')}`,
              availableColumns: available
            },
            summary: `字段不存在：${missing.join('、')}`
          }
        }

        const resultSet = applyBind(filtered, {
          ...(category ? { category } : {}),
          ...(values.length ? { value: values } : {}),
          agg,
          ...(topN > 0 ? { topN } : {})
        })
        const columns = resultSet.columns
        const rows = slimRows(resultSet.rows.slice(0, MAX_AGG_ROWS), columns)
        // 有维度 + 有指标才画图；纯 KPI（无 category）用表格更清楚
        const chartable = Boolean(category) && (values.length > 0 || agg === 'count')
        const chartValues = values.length ? values : columns.filter((key) => key !== category)
        return {
          ok: true,
          result: compact({
            dataSourceId: id,
            sourceRows: filtered.length,
            agg,
            ...(category ? { category } : {}),
            columns,
            rows
          }),
          summary:
            `聚合「${source.name}」：` +
            (category ? `按 ${category} 分组 ` : '') +
            `${agg} → ${resultSet.rows.length} 行`,
          artifact: {
            kind: chartable ? 'chart' : 'table',
            title: `${source.name} · ${category ? `按 ${category} ` : ''}${agg}`,
            columns,
            rows: stringifyRows(slimRows(resultSet.rows.slice(0, MAX_AGG_ROWS), columns)),
            total: filtered.length,
            ...(chartable
              ? { chart: { chartKind: chartKindArg(args), category, values: chartValues } }
              : {})
          }
        }
      }

      default:
        return { ok: false, result: { error: '未知工具 ' + name }, summary: '未知工具 ' + name }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    mainLog.info('[data-tools] ' + name + ' 执行失败：' + message)
    return { ok: false, result: { error: message }, summary: name + ' 失败：' + message }
  }
}
