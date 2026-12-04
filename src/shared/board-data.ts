/**
 * M8 看板取数的纯逻辑层：过滤 → 聚合 → 截断。
 *
 * 放 shared 而不是 main：不含任何 Node/Electron 依赖，主进程 runQuery 与
 * 渲染层（inline 静态数据的前端预览）都能用；单测直测纯函数。
 */
import type { WidgetBind } from './types'

type Row = Record<string, unknown>

export interface BoardResultSet {
  columns: string[]
  rows: Row[]
  total: number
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

/** 简单包含匹配过滤（多条件 AND）；key 缺失的行视为不匹配 */
export function filterRows(rows: Row[], filters: WidgetBind['filters']): Row[] {
  if (!filters?.length) return rows
  return rows.filter((row) =>
    filters.every(({ key, value }) => String(row[key] ?? '').includes(value))
  )
}

const AGGS = new Set(['sum', 'avg', 'max', 'min', 'count'])

/**
 * 按 bind 聚合行集：
 *  - 有 category：按维度分组，每个 value 字段应用 agg；
 *  - 无 category：整表聚合成单行（KPI 场景）；
 *  - agg='none'：不聚合，只投影选择列（明细表格直出）。
 * topN 按第一个 value 字段降序截断（0 = 不截断）。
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
      const nums = group
        .map((row) => toNumber(row[field]))
        .filter((n): n is number => n !== null)
      if (!nums.length) {
        out[field] = 0
      } else if (agg === 'sum') {
        out[field] = nums.reduce((a, b) => a + b, 0)
      } else if (agg === 'avg') {
        out[field] = nums.reduce((a, b) => a + b, 0) / nums.length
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
    // topN 按第一个「指标@首个系列值」降序截断
    const topN = bind.topN ?? 0
    if (topN > 0 && values.length && seriesValues.length) {
      const sortField = `${values[0]}@${seriesValues[0]}`
      outRows.sort((a, b) => (toNumber(b[sortField]) ?? 0) - (toNumber(a[sortField]) ?? 0)).slice(0, topN)
      return { columns, rows: outRows.slice(0, topN), total: Math.min(outRows.length, topN) }
    }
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

  // topN：按第一个指标降序取前 N
  const topN = bind.topN ?? 0
  if (topN > 0 && values.length) {
    const sortField = values[0]
    outRows = outRows
      .sort((a, b) => (toNumber(b[sortField]) ?? 0) - (toNumber(a[sortField]) ?? 0))
      .slice(0, topN)
  }

  return { columns, rows: outRows, total: outRows.length }
}
