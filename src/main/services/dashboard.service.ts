/**
 * M8 数据看板服务：CRUD + 卡片取数统一入口。
 *
 * 取数走现有数据连接器 readPayload（只读门禁/密码密文/超时全部继承），
 * 过滤与聚合在 shared/board-data 纯函数里完成；行数硬上限防渲染层误拉全量。
 */
import { JSONPath } from 'jsonpath-plus'
import type { BoardQueryRequest, Dashboard, DashboardLayout, PreprocessStep, WidgetBind } from '@shared/types'
import { applyBind, filterRows, type BoardResultSet } from '@shared/board-data'
import { applySteps, isStepsOutcome, type JoinSources } from '@shared/board-preprocess'
import { BOARD_QUERY_ROW_LIMIT, extractRows, stringifyRows } from './board-rows'
import { boardQueryViaWorker } from './tabular-client'
import { dashboardDao, type DashboardRow } from '../store/dao/dashboard.dao'
import { runDao } from '../store/dao/run.dao'
import {
  readPayload,
  readDataSourceById,
  expandViewSource,
  dataSourcePasswordOf
} from './datasource.service'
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
  // 看板保存后卡片配置/数据源引用可能变了，缓存里的旧结果立即作废
  invalidateBoardQueryCache()
  return toDashboard(dashboardDao.get(input.id)!)
}

export function removeDashboard(id: string): void {
  const existing = dashboardDao.get(id)
  if (!existing) throw new Error(`看板不存在：${id}`)
  dashboardDao.remove(id)
}

/** 表格类数据源类型：解析成本高（xlsx 全量读），看板取数优先走 worker + 缓存 */
const TABULAR_SOURCE_TYPES = new Set(['file', 'webdav'])

/* ------------------------------------------------------------------ */
/* 查询级结果缓存：同看板多卡同源（api/mysql/postgres/sqlite）在 TTL 内  */
/* 复用同一份结果 —— 渲染层逐卡并发 runQuery，无缓存 = 每卡一次真实请求。 */
/* file/webdav 已有 worker 解析缓存、api 轮询已有 pollCache，此处兜其余。 */
/* ------------------------------------------------------------------ */

const QUERY_CACHE_TTL_MS = 5_000
const QUERY_CACHE_MAX = 64
const queryCache = new Map<string, { at: number; result: BoardResultSet }>()

function queryCacheKey(request: BoardQueryRequest): string {
  return JSON.stringify({ q: request.query, b: request.bind })
}

function cacheGet(key: string): BoardResultSet | null {
  const hit = queryCache.get(key)
  if (!hit) return null
  if (Date.now() - hit.at > QUERY_CACHE_TTL_MS) {
    queryCache.delete(key)
    return null
  }
  return hit.result
}

function cachePut(key: string, result: BoardResultSet): void {
  queryCache.set(key, { at: Date.now(), result })
  // 简单容量控制：超出后按插入序淘汰（Map 迭代序 = 插入序）
  while (queryCache.size > QUERY_CACHE_MAX) {
    const oldest = queryCache.keys().next().value
    if (oldest === undefined) break
    queryCache.delete(oldest)
  }
}

/** 看板保存/数据源配置变更时清空（旧结果可能已失真） */
export function invalidateBoardQueryCache(): void {
  queryCache.clear()
}

/** 卡片取数：datasource 走连接器读取，inline 直接用静态行集；统一过 bind（过滤+聚合） */
export async function runBoardQuery(request: BoardQueryRequest): Promise<BoardResultSet> {
  const { query, bind } = request

  // inline 纯内存计算不缓存（本来就近零成本）；其余按查询指纹短 TTL 去重
  const cacheKey = query.kind === 'inline' ? '' : queryCacheKey(request)
  if (cacheKey) {
    const hit = cacheGet(cacheKey)
    if (hit) return hit
  }

  let rawRows: Row[]
  if (query.kind === 'inline') {
    rawRows = query.rows ?? []
  } else if (query.kind === 'workflow') {
    // 工作流数据集：取该工作流最近一次成功运行的节点输出作为行集。
    // 输出形态由脚本自己决定（return {result: …} → nodeOutputs[nodeKey].result），
    // dataPath 负责从节点输出里定位行数组（如 $.result.rows）。
    const wfId = query.workflowId ?? ''
    if (!wfId) throw new Error('未选择工作流')
    const run = runDao.query({ status: 'success', workflowId: wfId, limit: 1, offset: 0 }).items[0]
    if (!run) throw new Error('该工作流还没有成功运行的记录（先运行一次再绑定）')
    const outputs = (run.context?.nodeOutputs ?? {}) as Record<string, unknown>
    const nodeKey = query.nodeKey ?? ''
    const value = nodeKey ? outputs[nodeKey] : Object.values(outputs)[0]
    if (value === undefined) throw new Error(`运行记录里找不到节点输出：${nodeKey || '(首个节点)'}`)
    rawRows = extractRows(value, query.dataPath)
  } else {
    const id = query.dataSourceId ?? ''
    const source = dataSourceDao.get(id)
    if (!source) throw new Error(`数据源不存在：${id}`)
    const config = JSON.parse(source.configJson) as Record<string, unknown>
    // WebDAV / API Basic 等需要密码的连接器：与 readDataSourceById 走同一套解密口径，
    // 这里漏传会静默 401（卡片报错但数据源页连接测试是通的）
    const password = dataSourcePasswordOf(source.type, source.secret)

    // join 右侧行集主进程预读一次：worker 快路径结构化克隆下发、同步回退路径直接复用，
    // 两条路径共享同一次读取（连接器只读门禁 / 密码 / maxRows 上限全部继承）。
    const joins = await resolveJoinSources(bind.steps)
    const joinPayload = joins
      ? Object.fromEntries([...joins.entries()].map(([key, rows]) => [key, rows]))
      : undefined

    // 快路径：表格类数据源在 worker 线程解析 + 缓存（7 卡共享一次解析，主进程不阻塞）。
    // worker 不可用/超时返回 null → 走下方同步回退（行为与旧版一致，只是慢）。
    // 例外：worker 曾内存超限（TABULAR_WORKER_OOM）→ 直接报错，绝不回退主线程——
    // 同一份大文件在主 isolate 再跑一遍会再次爆堆，而主进程爆堆 = 应用整体 134 退出。
    if (TABULAR_SOURCE_TYPES.has(source.type)) {
      try {
        const viaWorker = await boardQueryViaWorker(
          { type: source.type as 'file' | 'webdav', config, password },
          request,
          joinPayload
        )
        if (viaWorker) {
          cachePut(cacheKey, viaWorker)
          return viaWorker
        }
      } catch (error) {
        if (error instanceof Error && error.message === 'TABULAR_WORKER_OOM') {
          throw new Error('该表格数据源超出解析内存上限（worker 已超限一次），请拆分或截断文件后重试')
        }
        throw error
      }
    }

    const maxRows = query.maxRows && query.maxRows > 0 ? query.maxRows : BOARD_QUERY_ROW_LIMIT
    let value: unknown
    if (source.type === 'view') {
      // 数据视图：基础源读取与视图步骤链已在 expandViewSource 内完成
      // （基础源是 file/webdav 时在那一层走 worker 快路径，这里不再快路径）。
      // 视图展开结果本身就是行集 → 直接进与其它源相同的过滤/步骤/聚合管道。
      const expanded = await expandViewSource(id, maxRows)
      rawRows = expanded.rows
      const filtered = filterRows(rawRows, bind.filters)
      const stepsResult = applySteps(filtered, bind.steps, joins)
      const preprocessed = isStepsOutcome(stepsResult) ? stepsResult.rows : stepsResult
      const viewDiags = [...(expanded.joinDiags ?? []), ...(isStepsOutcome(stepsResult) ? stepsResult.joinDiags : [])]
      const resultSet = applyBind(preprocessed, bind)
      const final = { ...resultSet, rows: stringifyRows(resultSet.rows), ...(viewDiags.length ? { joinDiags: viewDiags } : {}) }
      if (cacheKey) cachePut(cacheKey, final)
      return final
    }
    if (source.type === 'api') {
      // api 类型走 readDataSourceById：开了轮询的源直接吃 pollCache（零网络延迟），
      // 未开轮询才回落到真实请求 —— 旧版直连 readPayload 绕过了轮询缓存，
      // 多卡同源 = 每次刷新逐卡真实 HTTP
      value = await readDataSourceById(id, maxRows)
    } else {
      const result = await readPayload({
        type: source.type as Parameters<typeof readPayload>[0]['type'],
        config,
        password,
        maxRows
      })
      value = result.value
    }
    rawRows = extractRows(value, query.dataPath)

    // 预处理步骤链（声明式变换）在简单过滤之后、聚合之前执行 —— 派生列可当聚合指标。
    // join 诊断随结果集回传（配置抽屉据此展示匹配率/未匹配数）。
    const filtered = filterRows(rawRows, bind.filters)
    const stepsResult = applySteps(filtered, bind.steps, joins)
    const preprocessed = isStepsOutcome(stepsResult) ? stepsResult.rows : stepsResult
    const joinDiags = isStepsOutcome(stepsResult) ? stepsResult.joinDiags : undefined
    const resultSet = applyBind(preprocessed, bind)
    // 渲染层单元格统一字符串化：PrimeVue 表格/ECharts 都不需要嵌套对象
    const final = { ...resultSet, rows: stringifyRows(resultSet.rows), ...(joinDiags?.length ? { joinDiags } : {}) }
    if (cacheKey) cachePut(cacheKey, final)
    return final
  }

  // inline / workflow 路径：join 右表同样预读（readDataSourceById 只读继承）
  const filtered = filterRows(rawRows, bind.filters)
  const joinSources = await resolveJoinSources(bind.steps)
  const stepsResult = applySteps(filtered, bind.steps, joinSources)
  const preprocessed = isStepsOutcome(stepsResult) ? stepsResult.rows : stepsResult
  const joinDiags = isStepsOutcome(stepsResult) ? stepsResult.joinDiags : undefined
  const resultSet = applyBind(preprocessed, bind)
  const final = { ...resultSet, rows: stringifyRows(resultSet.rows), ...(joinDiags?.length ? { joinDiags } : {}) }
  if (cacheKey) cachePut(cacheKey, final)
  return final
}

/** 步骤链里的 join 步骤引用的数据源 id 集合（去重保序） */
function joinIdsOf(steps: WidgetBind['steps']): string[] {
  const ids: string[] = []
  for (const step of (steps ?? []).slice(0, 10) as PreprocessStep[]) {
    if (step.op === 'join' && !ids.includes(step.rightDataSourceId)) ids.push(step.rightDataSourceId)
  }
  return ids
}

/**
 * 预读 join 右侧行集：主进程同步回退路径用（worker 不可用或非表格类数据源）。
 * 走 readDataSourceById —— api 轮询缓存 / 只读门禁 / maxRows 上限全部继承主取数路径。
 */
async function resolveJoinSources(steps: WidgetBind['steps']): Promise<JoinSources | undefined> {
  const ids = joinIdsOf(steps)
  if (!ids.length) return undefined
  const sources: JoinSources = new Map()
  for (const id of ids) {
    const value = await readDataSourceById(id, BOARD_QUERY_ROW_LIMIT)
    sources.set(id, extractRows(value))
  }
  return sources
}
