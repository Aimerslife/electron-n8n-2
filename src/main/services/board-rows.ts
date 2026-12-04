/**
 * 看板行集提取与单元格字符串化。
 *
 * 独立成模块的原因：dashboard.service 顶层间接依赖 electron（dao → db → electron），
 * tabular.worker 线程里 import electron 会直接失败 —— 这两个纯函数抽出来，
 * 主进程与 worker 共用，保证看板取数两条路径的行集口径完全同构。
 */
import { JSONPath } from 'jsonpath-plus'

export type TabularRow = Record<string, unknown>

/** 看板单卡取数行数上限（maxRows 未设或 ≤0 时的兜底值）；主进程与 worker 共用保持同源 */
export const BOARD_QUERY_ROW_LIMIT = 100_000

/** 从取数结果里提取行数组：数组直用；dataPath 指定 JSONPath；单对象包成单行 */
export function extractRows(value: unknown, dataPath?: string): TabularRow[] {
  let data = value
  const path = dataPath?.trim()
  if (path) {
    const hits = JSONPath({ path, json: value as object, wrap: true }) as unknown[]
    data = hits.length === 1 ? hits[0] : hits
  }
  if (Array.isArray(data)) return data as TabularRow[]
  if (data && typeof data === 'object') return [data as TabularRow]
  if (data === null || data === undefined) return []
  return [{ 值: data }]
}

export function stringifyCell(value: unknown): unknown {
  if (value === null || value === undefined) return ''
  if (typeof value === 'object') return JSON.stringify(value)
  return value
}

/** 渲染层单元格统一字符串化：PrimeVue 表格/ECharts 都不需要嵌套对象 */
export function stringifyRows(rows: TabularRow[]): TabularRow[] {
  return rows.map((row) => {
    const out: TabularRow = {}
    for (const [key, value] of Object.entries(row)) out[key] = stringifyCell(value)
    return out
  })
}
