/**
 * M8 看板取数的纯逻辑层：过滤 → 聚合 → 截断。
 *
 * 放 shared 而不是 main：不含任何 Node/Electron 依赖，主进程 runQuery 与
 * 渲染层（inline 静态数据的前端预览）都能用；单测直测纯函数。
 */
import type { JoinDiag, WidgetBind } from './types'

type Row = Record<string, unknown>

export interface BoardResultSet {
  columns: string[]
  rows: Row[]
  total: number
  /** join 步骤诊断（无 join 步骤时缺省） */
  joinDiags?: JoinDiag[]
}

/** 宽松转数值：去千分位、货币符号；不可解析返回 null */
export function toNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value !== 'string') return null
  const cleaned = value.replace(/[,\s￥$€£%]/g, '')
  if (!cleaned) return null
  const parsed = Number(cleaned)
  return Number.isFinite(parsed) ? parsed : null
}

/** 列名探测的采样行数：大表只扫前若干行，避免逐行取键 */
const SCHEMA_SAMPLE_ROWS = 50

function sampleColumns(rows: Row[]): Set<string> {
  const columns = new Set<string>()
  const limit = Math.min(rows.length, SCHEMA_SAMPLE_ROWS)
  for (let i = 0; i < limit; i++) {
    const row = rows[i]
    if (!row) continue
    for (const key of Object.keys(row)) columns.add(key)
  }
  return columns
}

/**
 * 简单包含匹配过滤（多条件 AND）。
 *
 * 缺列语义：默认忽略「行集里根本没有这一列」的筛选条件 —— 板级筛选器与图表交叉筛选
 * 是整块看板共享的，某张卡只绑了别的字段时，不能因为该列不存在就把它的数据整卡清空。
 * strict=true 走旧口径（缺列即不匹配），给调用方显式指定字段的场景（数据工具脚本）。
 */
export function filterRows(
  rows: Row[],
  filters: WidgetBind['filters'],
  options?: { strict?: boolean }
): Row[] {
  if (!filters?.length || !rows.length) return rows
  let active = filters
  if (!options?.strict) {
    const columns = sampleColumns(rows)
    active = filters.filter(({ key }) => columns.has(key))
  }
  if (!active.length) return rows
  return rows.filter((row) =>
    active.every(({ key, value }) => String(row[key] ?? '').includes(value))
  )
}

const AGGS = new Set(['sum', 'avg', 'max', 'min', 'count', 'distinctCount', 'median'])

/**
 * 按 bind 聚合行集：
 *  - 有 category：按维度分组，每个 value 字段应用 agg；
 *  - 无 category：整表聚合成单行（KPI 场景）；
 *  - agg='none'：不聚合，只投影选择列（明细表格直出）。
 * topN 按第一个 value 字段按 categorySort 方向截断（0 = 不截断；默认降序）。
 * categorySort='raw' 保持行集原序（时间轴等本身有序的维度）。
 */
export function applyBind(rows: Row[], bind: WidgetBind): BoardResultSet {
  const values = (bind.value ?? []).filter(Boolean)
  const agg = bind.agg ?? (values.length ? 'sum' : 'count')
  const category = bind.category?.trim()
  const seriesBy = bind.seriesBy?.trim()

  // 明细模式：不聚合，直接投影
  if (!AGGS.has(agg)) {
    const columns = category ? [category, ...values] : [...values]
    const out = rows.map((row) => {
      const projected: Row = {}
      for (const key of columns) projected[key] = row[key] ?? null
      return projected
    })
    return { columns, rows: out, total: out.length }
  }

  const aggregateGroup = (group: Row[]): Row => {
    const out: Row = {}
    for (const field of values) {
      if (agg === 'count') {
        out[field] = group.length
        continue
      }
      if (agg === 'distinctCount') {
        // 去重计数：组内该字段去重后的取值个数（null/undefined 记一处）
        out[field] = new Set(group.map((row) => String(row[field] ?? ''))).size
        continue
      }
      const nums = group
        .map((row) => toNumber(row[field]))
        .filter((n): n is number => n !== null)
      if (!nums.length) {
        out[field] = 0
      } else if (agg === 'sum') {
        out[field] = nums.reduce((a, b) => a + b, 0)
      } else if (agg === 'avg') {
        out[field] = nums.reduce((a, b) => a + b, 0) / nums.length
      } else if (agg === 'median') {
        // 中位数：排序后取中间（偶数个取中间两数均值），抗异常值口径
        const sorted = [...nums].sort((a, b) => a - b)
        const mid = sorted.length >> 1
        out[field] = sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
      } else if (agg === 'max') {
        out[field] = Math.max(...nums)
      } else {
        out[field] = Math.min(...nums)
      }
    }
    return out
  }

  // 维度拆分系列（Tableau Color 语义）：category × seriesBy 双维聚合 → 透视展开，
  // 每个 seriesBy 值生成一行/系列，列名「指标@系列值」（echartsAdapter 按该约定拆系列）
  if (category && seriesBy) {
    const seriesValues = [...new Set(rows.map((row) => String(row[seriesBy] ?? '')))].filter((v) => v !== '').sort()
    const cells = new Map<string, Row[]>()
    for (const row of rows) {
      const cat = String(row[category] ?? '')
      const key = `${cat}\u0000${String(row[seriesBy] ?? '')}`
      const cell = cells.get(key)
      if (cell) cell.push(row)
      else cells.set(key, [row])
    }
    const columns = [category, ...seriesValues.flatMap((sv) => values.map((v) => `${v}@${sv}`))]
    const catKeys = [...new Set([...cells.keys()].map((k) => k.split('\u0000')[0]!))]
    const outRows = catKeys.map((cat) => {
      const out: Row = { [category]: cat }
      for (const sv of seriesValues) {
        const group = cells.get(`${cat}\u0000${sv}`)
        const aggRow = group ? aggregateGroup(group) : {}
        for (const v of values) out[`${v}@${sv}`] = aggRow[v] ?? 0
      }
      return out
    })
    // topN 按第一个「指标@首个系列值」按 categorySort 方向截断（raw = 保持分组出现序）
    const topN = bind.topN ?? 0
    if (topN > 0 && values.length && seriesValues.length && bind.categorySort !== 'raw') {
      const sortField = `${values[0]}@${seriesValues[0]}`
      const dir = bind.categorySort === 'asc' ? 1 : -1
      outRows.sort((a, b) => dir * ((toNumber(a[sortField]) ?? 0) - (toNumber(b[sortField]) ?? 0)))
      return { columns, rows: outRows.slice(0, topN), total: Math.min(outRows.length, topN) }
    }
    if (topN > 0) return { columns, rows: outRows.slice(0, topN), total: Math.min(outRows.length, topN) }
    return { columns, rows: outRows, total: outRows.length }
  }

  let outRows: Row[]
  let columns: string[]
  if (category) {
    columns = [category, ...values]
    const groups = new Map<string, Row[]>()
    for (const row of rows) {
      const key = String(row[category] ?? '')
      const group = groups.get(key)
      if (group) group.push(row)
      else groups.set(key, [row])
    }
    outRows = [...groups.entries()].map(([key, group]) => ({
      [category]: key,
      ...aggregateGroup(group)
    }))
  } else {
    columns = [...values]
    outRows = rows.length ? [aggregateGroup(rows)] : []
  }

  // topN：按第一个指标按 categorySort 方向取前 N（raw = 保持分组出现序，不重排）
  const topN = bind.topN ?? 0
  if (topN > 0 && values.length && bind.categorySort !== 'raw') {
    const sortField = values[0]
    const dir = bind.categorySort === 'asc' ? 1 : -1
    outRows = outRows
      .sort((a, b) => dir * ((toNumber(a[sortField]) ?? 0) - (toNumber(b[sortField]) ?? 0)))
      .slice(0, topN)
  } else if (topN > 0) {
    outRows = outRows.slice(0, topN)
  }

  return { columns, rows: outRows, total: outRows.length }
}

/** 行集单值提取（告警/KPI 共用语义）：首行首个非 __index 列，宽松转数值；无行/不可解析返回 null */
export function kpiValueOf(resultSet: BoardResultSet): number | null {
  const row = resultSet.rows[0]
  if (!row) return null
  const key = Object.keys(row).find((k) => k !== '__index') ?? ''
  return toNumber(row[key])
}

/* ------------------------------------------------------------------ */
/* KPI 时间对比（环比 prev / 同比 yoy）                                 */
/*                                                                     */
/* 语义基于「结果行 = 按时间维度聚合后的行序」（applyBind 保持数据原序）： */
/*  - prev：最后一行 vs 倒数第二行（相邻两期）；                        */
/*  - yoy：最后一行 vs 最早的同月行（按维度值解析 YYYY-MM-DD/YY-MM 等）；*/
/* 无时间维度（无 category）或行数不足时返回 null（卡片不显示对比）。    */
/* ------------------------------------------------------------------ */

export type CompareMode = 'prev' | 'yoy'

/** 从维度值里解析「月份身份」（用于同比配对）：支持 YYYY-MM-DD、YYYY/MM/DD、YYYY-MM、YYYYMM */
function monthKeyOf(value: string): string | null {
  const text = value.trim()
  let m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[T ]?/.exec(text)
  if (m) return `${m[1]}-${m[2]!.padStart(2, '0')}`
  m = /^(\d{4})[-/](\d{1,2})$/.exec(text)
  if (m) return `${m[1]}-${m[2]!.padStart(2, '0')}`
  m = /^(\d{4})(\d{2})(\d{2})$/.exec(text)
  if (m) return `${m[1]}-${m[3]}`
  return null
}

/** 对比结果：基准期数值 + 变化率（(cur-base)/base，基准 0/缺失 = null） */
export interface CompareResult {
  baseValue: number
  /** 变化率（0.25 = +25%）；基准为 0 或不可比时 null */
  ratio: number | null
  /** 基准期标签（展示用：环比 = 维度值原样，同比 = 同比（YYYY-MM）） */
  baseLabel: string
}

/** 从聚合结果行里取「第一个指标列」的数值（与 kpiValueOf 同列语义，但按行取） */
function metricValueOf(row: Row, category: string): number | null {
  const key = Object.keys(row).find((k) => k !== '__index' && k !== category)
  return key === undefined ? null : toNumber(row[key])
}

/**
 * 按对比模式从结果集算基准期：
 *  - prev：末行 vs 前一行；
 *  - yoy：末行 vs 最早的同月行（月份身份相同、位置不同；找不到 = null）。
 */
export function compareKpi(resultSet: BoardResultSet, mode: CompareMode): CompareResult | null {
  const rows = resultSet.rows
  if (rows.length < 2) return null
  const category = resultSet.columns.find((c) => rows[0] && c in rows[0]) ?? resultSet.columns[0]
  if (!category) return null
  const cur = rows[rows.length - 1]!
  const curValue = metricValueOf(cur, category)
  if (curValue === null) return null

  let baseRow: Row | undefined
  let baseLabel = ''
  if (mode === 'prev') {
    baseRow = rows[rows.length - 2]
    baseLabel = String(baseRow?.[category] ?? '')
  } else {
    const curMonth = monthKeyOf(String(cur[category] ?? ''))
    if (!curMonth) return null
    for (const row of rows) {
      if (monthKeyOf(String(row[category] ?? '')) === curMonth) {
        baseRow = row
        baseLabel = `${curMonth} 同比`
        break
      }
    }
    if (!baseRow || baseRow === cur) return null
  }
  const baseValue = baseRow ? metricValueOf(baseRow, category) : null
  if (baseValue === null) return null
  const ratio = baseValue !== 0 ? (curValue - baseValue) / Math.abs(baseValue) : null
  return { baseValue, ratio, baseLabel }
}
