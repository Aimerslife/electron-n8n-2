/**
 * 一键生成看板：从数据源自动建板。
 *
 * 两级策略：
 *  1. 启发式（永远可用）：预览数据源 → 列型分析（数值/分类/时间）→ 生成
 *     KPI（整体聚合）× N + 分类维度图表 + 明细表格的最小可用布局；
 *  2. AI 提升方案（配置了 AI 才尝试）：把列摘要交给 LLM 出布局 JSON，
 *     校验不过/调用失败 → 静默回退启发式（生成看板永远成功，只是布局聪明程度不同）。
 *
 * 生成的 layout 走既有 schema 校验（zDashboardLayout），AI 输出任何越界字段
 * 都会被剥掉或整体回退 —— 不会产出坏看板。
 */
import { z } from 'zod'
import type { BoardWidget, DashboardLayout, WidgetBind, WidgetQuery } from '@shared/types'
import { zDashboardLayout } from '@shared/schemas'
import { previewDataSource } from './datasource.service'
import { aiConfigured, chatCompletion } from './ai.service'
import { mainLog } from '../utils/logger'

type Row = Record<string, unknown>
type ColumnType = 'numeric' | 'categorical' | 'temporal' | 'text'

/** 预览行数（列型分析的样本量） */
const SAMPLE_ROWS = 200
/** 生成看板的卡片数上限（防超长数据源铺满一屏） */
const MAX_CARDS = 9
/** 分类列基数上限（超过当文本列处理，避免「省市区」这种高基维被当分类） */
const CARDINALITY_LIMIT = 50
const TEMPORAL_RE = /(date|time|day|month|year|日期|时间|年|月|日)/i

interface ColumnProfile {
  name: string
  type: ColumnType
  /** 分类列的基数（不同值个数） */
  cardinality: number
  /** 数值列样本均值（KPI 排序用） */
  avg: number
}

export type { ColumnProfile }

/** 列型分析：按样本推断每列的类型与统计（报告草稿生成共用） */
export function profileColumns(rows: Row[]): ColumnProfile[] {
  if (!rows.length) return []
  const names = Object.keys(rows[0]).filter((k) => k !== '__index')
  const out: ColumnProfile[] = []
  for (const name of names) {
    const values = rows.map((r) => r[name]).filter((v) => v !== null && v !== undefined && String(v).trim() !== '')
    if (!values.length) continue
    const nums = values.map((v) => Number(String(v).replace(/[,\s￥$€£%]/g, ''))).filter((n) => Number.isFinite(n))
    const numericRatio = nums.length / values.length
    const unique = new Set(values.map((v) => String(v)))
    let type: ColumnType
    if (numericRatio > 0.8) type = 'numeric'
    else if (unique.size > CARDINALITY_LIMIT) type = 'text'
    else if (TEMPORAL_RE.test(name) || values.every((v) => /\d{4}[-/年]\d{1,2}[-/月]/.test(String(v)))) type = 'temporal'
    else type = 'categorical'
    const avg = nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : 0
    out.push({ name, type, cardinality: unique.size, avg })
  }
  return out
}

function makeWidget(partial: Partial<BoardWidget> & { id: string; type: BoardWidget['type']; grid: BoardWidget['grid'] }): BoardWidget {
  return {
    title: '',
    query: { kind: 'datasource', dataSourceId: '', maxRows: 0 },
    bind: { agg: 'sum' },
    style: {},
    ...partial
  } as BoardWidget
}

/** 启发式布局：时间列在 → 趋势折线 + 分类柱图 + KPI 组 + 明细表；无时间列 → 分类图 + KPI + 表 */
function heuristicLayout(sourceId: string, rows: Row[], profiles: ColumnProfile[]): DashboardLayout {
  const widgets: BoardWidget[] = []
  const numerics = profiles.filter((p) => p.type === 'numeric').slice(0, 3)
  const categoricals = profiles.filter((p) => p.type === 'categorical').slice(0, 2)
  const temporals = profiles.filter((p) => p.type === 'temporal').slice(0, 1)

  const sourceQuery = (): WidgetQuery => ({ kind: 'datasource', dataSourceId: sourceId, maxRows: 0 })

  // KPI 组：数值列整体聚合（首列 sum，其余 avg/sum 交替）
  let kpiIndex = 0
  for (const col of numerics) {
    widgets.push(
      makeWidget({
        id: `gkpi${kpiIndex}${Date.now().toString(36)}`,
        type: 'kpi',
        title: `${col.name} 合计`,
        grid: { x: kpiIndex * 3, y: 0, w: 3, h: 2 },
        query: sourceQuery(),
        bind: { value: [col.name], agg: 'sum' } as WidgetBind
      })
    )
    kpiIndex += 1
  }

  const bodyY = numerics.length ? 2 : 0
  let bodyIndex = 0

  // 趋势图：时间列 × 首数值列
  if (temporals.length && numerics.length) {
    widgets.push(
      makeWidget({
        id: `gtrend${Date.now().toString(36)}`,
        type: 'chart',
        chartKind: 'line',
        title: `${numerics[0].name} 按 ${temporals[0].name}`,
        grid: { x: 0, y: bodyY, w: 6, h: 5 },
        query: sourceQuery(),
        bind: { category: temporals[0].name, value: [numerics[0].name], agg: 'sum' }
      })
    )
    bodyIndex = 1
  }

  // 分类柱图：首个分类列 × 首数值列（topN 10）
  if (categoricals.length && numerics.length) {
    widgets.push(
      makeWidget({
        id: `gcat${Date.now().toString(36)}`,
        type: 'chart',
        chartKind: 'bar',
        title: `${numerics[0].name} 按 ${categoricals[0].name}`,
        grid: { x: bodyIndex * 6, y: bodyY, w: 6, h: 5 },
        query: sourceQuery(),
        bind: { category: categoricals[0].name, value: [numerics[0].name], agg: 'sum', topN: 10 }
      })
    )
    bodyIndex += 1
  }

  // 第二分类列 → 饼图（分类多时展示构成）
  if (categoricals.length > 1 && numerics.length) {
    widgets.push(
      makeWidget({
        id: `gpie${Date.now().toString(36)}`,
        type: 'chart',
        chartKind: 'pie',
        title: `${numerics[0].name} 构成（${categoricals[1].name}）`,
        grid: { x: 0, y: bodyY + 5, w: 4, h: 4 },
        query: sourceQuery(),
        bind: { category: categoricals[1].name, value: [numerics[0].name], agg: 'sum', topN: 8 }
      })
    )
  }

  // 明细表：数值 + 分类列投影（最多 8 列）
  const tableCols = [...numerics.map((p) => p.name), ...categoricals.map((p) => p.name), ...temporals.map((p) => p.name)].slice(0, 8)
  widgets.push(
    makeWidget({
      id: `gtable${Date.now().toString(36)}`,
      type: 'table',
      title: '明细数据',
      grid: { x: categoricals.length > 1 ? 4 : 0, y: bodyY + 5, w: categoricals.length > 1 ? 8 : 12, h: 4 },
      query: sourceQuery(),
      bind: { agg: 'none', value: tableCols }
    })
  )

  return { widgets: widgets.slice(0, MAX_CARDS) }
}

/* ---------------- AI 方案（启发式之上的提升，失败静默回退） ---------------- */

const aiLayoutSchema = z.object({
  widgets: z
    .array(
      z.object({
        type: z.enum(['kpi', 'chart', 'table']),
        chartKind: z.enum(['line', 'bar', 'pie', 'area', 'combo']).optional(),
        title: z.string().max(120),
        category: z.string().max(120).optional(),
        value: z.array(z.string().max(120)).max(4).optional(),
        agg: z.enum(['sum', 'avg', 'max', 'min', 'count', 'none']).optional(),
        topN: z.number().int().min(0).max(100).optional()
      })
    )
    .min(1)
    .max(MAX_CARDS)
})

/** 列摘要（AI 提示词用）：类型 + 基数 + 样本值（报告草稿生成共用） */
export function columnDigest(profiles: ColumnProfile[], rows: Row[]): string {
  return profiles
    .map((p) => {
      const sample = rows.slice(0, 3).map((r) => String(r[p.name] ?? '')).slice(0, 20)
      return `${p.name}（${p.type}${p.type === 'categorical' ? `，${p.cardinality} 个不同值` : ''}，样本：${sample.join(' | ')}）`
    })
    .join('\n')
}

async function aiLayout(sourceId: string, rows: Row[], profiles: ColumnProfile[]): Promise<DashboardLayout | null> {
  if (!aiConfigured() || !profiles.length) return null
  const system = `你是 BI 看板布局师。给你一张表的列清单（类型与样本），输出 JSON 布局方案：
{"widgets":[{"type":"kpi|chart|table","chartKind":"line|bar|pie|area|combo","title":"中文标题","category":"维度列","value":["指标列"],"agg":"sum","topN":10}]}
规则：1-3 个 KPI（无 category）+ 1-3 个图表 + 最多 1 个明细表（agg:"none"，只给 value 列清单）；
category/value/字段名必须从给出的列名原样照抄；不要输出任何其它文字。`
  try {
    const result = await chatCompletion(
      [
        { role: 'system', content: system },
        { role: 'user', content: `列清单：\n${columnDigest(profiles, rows)}` }
      ],
      { disableThinking: true, timeoutMs: 30_000 }
    )
    const jsonText = result.content.slice(result.content.indexOf('{'), result.content.lastIndexOf('}') + 1)
    const parsed = aiLayoutSchema.parse(JSON.parse(jsonText))

    const sourceQuery = (): WidgetQuery => ({ kind: 'datasource', dataSourceId: sourceId, maxRows: 0 })
    let kpiCount = 0
    let chartCount = 0
    const widgets: BoardWidget[] = []
    for (const w of parsed.widgets) {
      // 字段名必须真实存在（LLM 照抄也可能走样，逐字段校验）
      const names = new Set(profiles.map((p) => p.name))
      if (w.category && !names.has(w.category)) continue
      const values = (w.value ?? []).filter((v) => names.has(v))
      if (w.type === 'kpi') {
        if (!values.length || kpiCount >= 3) continue
        widgets.push(
          makeWidget({
            id: `akpi${kpiCount}${Date.now().toString(36)}`,
            type: 'kpi',
            title: w.title,
            grid: { x: kpiCount * 3, y: 0, w: 3, h: 2 },
            query: sourceQuery(),
            bind: { value: values.slice(0, 1), agg: w.agg ?? 'sum' }
          })
        )
        kpiCount += 1
      } else if (w.type === 'chart') {
        if (!w.category || !values.length || chartCount >= 3) continue
        const row = chartCount % 2
        const col = Math.floor(chartCount / 2)
        widgets.push(
          makeWidget({
            id: `achart${chartCount}${Date.now().toString(36)}`,
            type: 'chart',
            chartKind: w.chartKind ?? 'bar',
            title: w.title,
            grid: { x: row * 6, y: 2 + col * 5, w: 6, h: 5 },
            query: sourceQuery(),
            bind: { category: w.category, value: values.slice(0, 2), agg: w.agg ?? 'sum', topN: w.topN ?? 0 }
          })
        )
        chartCount += 1
      } else {
        if (!values.length) continue
        widgets.push(
          makeWidget({
            id: `atable${Date.now().toString(36)}`,
            type: 'table',
            title: w.title,
            grid: { x: 0, y: 2 + Math.ceil(chartCount / 2) * 5, w: 12, h: 4 },
            query: sourceQuery(),
            bind: { agg: 'none', value: values.slice(0, 8) }
          })
        )
        break // 明细表只放一张，放最后
      }
    }
    if (!widgets.length) return null
    return { widgets }
  } catch (error) {
    mainLog.warn('AI 布局方案失败，回退启发式', error instanceof Error ? error.message : String(error))
    return null
  }
}

/** 一键生成入口：预览 → 列型分析 → AI（可选）→ 启发式 → schema 校验 */
export async function generateBoardFromSource(sourceId: string): Promise<DashboardLayout> {
  const preview = await previewDataSource(sourceId, SAMPLE_ROWS)
  const rows = preview.rows as Row[]
  if (!rows.length) throw new Error('数据源预览为空（先确认数据源配置正确）')
  const profiles = profileColumns(rows)
  if (!profiles.length) throw new Error('数据源没有可分析的列')

  let layout = (await aiLayout(sourceId, rows, profiles)) ?? heuristicLayout(sourceId, rows, profiles)

  // schema 校验兜底：AI 输出再离谱也到不了落库这一步
  const parsed = zDashboardLayout.safeParse(layout)
  if (!parsed.success) {
    mainLog.warn('生成布局校验失败，回退启发式')
    layout = heuristicLayout(sourceId, rows, profiles)
  }
  return layout
}
