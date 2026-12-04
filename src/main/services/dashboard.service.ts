/**
 * M8 数据看板服务：CRUD + 卡片取数统一入口。
 *
 * 取数走现有数据连接器 readPayload（只读门禁/密码密文/超时全部继承），
 * 过滤与聚合在 shared/board-data 纯函数里完成；行数硬上限防渲染层误拉全量。
 */
import { JSONPath } from 'jsonpath-plus'
import type { BoardQueryRequest, Dashboard, DashboardLayout } from '@shared/types'
import { applyBind, filterRows, type BoardResultSet } from '@shared/board-data'
import { BOARD_QUERY_ROW_LIMIT, extractRows, stringifyRows } from './board-rows'
import { boardQueryViaWorker } from './tabular-client'
import { dashboardDao, type DashboardRow } from '../store/dao/dashboard.dao'
import { readPayload } from './datasource.service'
import { dataSourceDao } from '../store/dao/datasource.dao'
import { newId, nowIso } from '../utils/id'

type Row = Record<string, unknown>

function toDashboard(row: DashboardRow): Dashboard {
  let layout: DashboardLayout = { widgets: [] }
  try {
    const parsed = JSON.parse(row.layoutJson) as DashboardLayout
    if (parsed && Array.isArray(parsed.widgets)) layout = parsed
  } catch {
    // 坏配置按空看板处理（编辑器打开后可修复），不让整页崩
  }
  return {
    id: row.id,
    name: row.name,
    layout,
    refreshSec: row.refreshSec,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  }
}

export function listDashboards(): Dashboard[] {
  return dashboardDao.list().map(toDashboard)
}

export function getDashboard(id: string): Dashboard | null {
  const row = dashboardDao.get(id)
  return row ? toDashboard(row) : null
}

export function createDashboard(input: {
  name: string
  layout: DashboardLayout
  refreshSec?: number
}): Dashboard {
  const now = nowIso()
  const row = {
    id: newId(),
    name: input.name.trim(),
    layoutJson: JSON.stringify(input.layout),
    refreshSec: input.refreshSec ?? 0,
    createdAt: now,
    updatedAt: now
  }
  dashboardDao.create(row)
  return toDashboard(row)
}

export function updateDashboard(input: {
  id: string
  name?: string
  layout?: DashboardLayout
  refreshSec?: number
}): Dashboard {
  const existing = dashboardDao.get(input.id)
  if (!existing) throw new Error(`看板不存在：${input.id}`)
  dashboardDao.update(input.id, {
    name: input.name?.trim(),
    layoutJson: input.layout === undefined ? undefined : JSON.stringify(input.layout),
    refreshSec: input.refreshSec,
    updatedAt: nowIso()
  })
  return toDashboard(dashboardDao.get(input.id)!)
}

export function removeDashboard(id: string): void {
  const existing = dashboardDao.get(id)
  if (!existing) throw new Error(`看板不存在：${id}`)
  dashboardDao.remove(id)
}

/** 表格类数据源类型：解析成本高（xlsx 全量读），看板取数优先走 worker + 缓存 */
const TABULAR_SOURCE_TYPES = new Set(['file', 'webdav'])

/** 卡片取数：datasource 走连接器读取，inline 直接用静态行集；统一过 bind（过滤+聚合） */
export async function runBoardQuery(request: BoardQueryRequest): Promise<BoardResultSet> {
  const { query, bind } = request
  let rawRows: Row[]

  if (query.kind === 'inline') {
    rawRows = query.rows ?? []
  } else {
    const id = query.dataSourceId ?? ''
    const source = dataSourceDao.get(id)
    if (!source) throw new Error(`数据源不存在：${id}`)
    const config = JSON.parse(source.configJson) as Record<string, unknown>

    // 快路径：表格类数据源在 worker 线程解析 + 缓存（7 卡共享一次解析，主进程不阻塞）。
    // worker 不可用/超时返回 null → 走下方同步回退（行为与旧版一致，只是慢）。
    if (TABULAR_SOURCE_TYPES.has(source.type)) {
      const viaWorker = await boardQueryViaWorker(
        { type: source.type as 'file' | 'webdav', config, password: '' },
        request
      )
      if (viaWorker) return viaWorker
    }

    const result = await readPayload({
      type: source.type as Parameters<typeof readPayload>[0]['type'],
      config,
      maxRows: query.maxRows && query.maxRows > 0 ? query.maxRows : BOARD_QUERY_ROW_LIMIT
    })
    rawRows = extractRows(result.value, query.dataPath)
  }

  const filtered = filterRows(rawRows, bind.filters)
  const resultSet = applyBind(filtered, bind)
  // 渲染层单元格统一字符串化：PrimeVue 表格/ECharts 都不需要嵌套对象
  return { ...resultSet, rows: stringifyRows(resultSet.rows) }
}
