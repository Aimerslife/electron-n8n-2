/**
 * 报告块注册表：块类型的单一真源。
 *
 * 新增/调整一种块只改这里 —— 编辑态「+ 块」的默认结构（create）、
 * 列表与预览用的图标/词条（icon/labelKey）、「条目删光」判定（emptyWhenNoItems）、
 * 导出 HTML 片段（toHtml）都由同一份定义派生，避免模板 / 抽屉 / 导出三处各写一份分支。
 *
 * 视觉（间距/圆角/描边/底色）不在这里：由 report-style.ts 解析后以 CSS 变量下发给
 * 预览与导出，块定义只描述「内容形态」。
 *
 * 放在 shared：主进程定时生成报告时要构建同一份 HTML（PDF/图片推送）。
 */
import type { ChartPalette, ReportBlock, ReportChartBlock } from '@shared/types'
import type { BoardResultSet } from '@shared/board-data'
import { EXPORT_LIGHT_THEME, chartOption, type BoardTheme } from './chart-option'
import { renderMarkdown } from './simple-md'

/** KPI 项渲染值（含可选 deltaBind 对比） */
export interface KpiItemView {
  label: string
  text: string
  delta: string | null
  deltaUp: boolean | null
}

/** 迷你指标行渲染值 */
export interface MiniMetricView {
  label: string
  text: string
}

/** 导出/渲染上下文：渲染态取数结果（键 = sIdx:bIdx）+ 报告调色板 */
export interface ReportExportContext {
  chartData: Record<string, BoardResultSet | null>
  kpiViews: Record<string, KpiItemView[]>
  miniViews: Record<string, MiniMetricView[]>
  /** 图表调色板（doc.theme.palette；空 = 应用主题） */
  palette?: ChartPalette
  /** 图表主题色：渲染层传 readBoardTheme()（跟随应用主题），主进程缺省导出浅色 */
  theme?: BoardTheme
}

/** 词条翻译函数（与 vue-i18n 的 t 同签名的最小子集，便于单测直接传假函数） */
export type TranslateFn = (key: string) => string

const ESCAPE_MAP: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
}

/** HTML 转义（导出侧所有动态文本都过它） */
export function escapeHtml(text: unknown): string {
  return String(text ?? '').replace(/[&<>"']/g, (ch) => ESCAPE_MAP[ch]!)
}

/** chartOption 入参需要 BoardWidget 形态；构建一个纯导出用的最小同构体 */
function asWidget(block: ReportChartBlock, palette: ChartPalette | undefined) {
  return {
    id: 'reportdoc-export',
    type: 'chart' as const,
    chartKind: block.chartKind,
    title: '',
    grid: { x: 0, y: 0, w: 12, h: 6 },
    query: block.query,
    bind: block.bind,
    style: palette ? { palette } : {}
  }
}

/** 单个图表块的 ECharts option JSON 字符串（数据为空返回 ''） */
function chartOptionJson(
  block: ReportChartBlock,
  data: BoardResultSet | null,
  palette: ChartPalette | undefined,
  theme: BoardTheme
): string {
  if (!data || !data.rows.length) return ''
  try {
    // 导出场景 animation 关（printToPDF 抓到的是静止终态；HTML 打开也无需动画）
    const option = {
      ...chartOption(asWidget(block, palette), data, block.chartKind, theme),
      animation: false
    }
    return JSON.stringify(option)
  } catch {
    return ''
  }
}

/** 取该块在页面渲染态里的取数结果 */
function rsOf(ctx: ReportExportContext, key: string): BoardResultSet | null {
  return ctx.chartData[key] ?? null
}

/** 数值列右对齐判断：整列（除表头）可解析为数字即数值列 */
function isNumericCol(rows: Array<Record<string, unknown>>, col: string): boolean {
  const sample = rows.slice(0, 20)
  if (!sample.length) return false
  return sample.every((r) => {
    const v = r[col]
    if (v === null || v === undefined || v === '') return true
    return Number.isFinite(Number(String(v).replace(/[,\s]/g, '')))
  })
}

/** 一种块的定义 */
export interface ReportBlockDef {
  kind: ReportBlock['kind']
  /** 列表 chip / 块头徽标的图标名（UiIcon） */
  icon: string
  /** 词条键（i18n；「+ 块」按钮与块头徽标共用） */
  labelKey: string
  /** 条目被删光的块（结构仍在）→ 编辑态画占位条 */
  emptyWhenNoItems: boolean
  /** 新增该类型的默认结构（编辑态「+ 块」） */
  create(t: TranslateFn): ReportBlock
  /** 导出 HTML 片段（无内容时返回 ''，由构建器决定是否占位） */
  toHtml(block: ReportBlock, ctx: ReportExportContext, key: string): string
}

const NOTE: ReportBlockDef = {
  kind: 'note',
  icon: 'align-left',
  labelKey: 'reportdoc.blockNote',
  emptyWhenNoItems: false,
  create: () => ({ kind: 'note', text: '' }),
  toHtml: (block) => (block.kind === 'note' ? `<div class="rdoc-note">${renderMarkdown(block.text)}</div>` : '')
}

const HERO_KPIS: ReportBlockDef = {
  kind: 'heroKpis',
  icon: 'gauge',
  labelKey: 'reportdoc.blockHeroKpis',
  emptyWhenNoItems: true,
  create: (t) => ({
    kind: 'heroKpis',
    items: [{ label: t('reportdoc.kpi'), query: { kind: 'inline', rows: [] }, bind: {} }]
  }),
  toHtml: (block, ctx, key) => {
    if (block.kind !== 'heroKpis') return ''
    const items = ctx.kpiViews[key] ?? []
    if (!items.length) return ''
    return `<div class="rdoc-kpis">${items
      .map(
        (it) =>
          `<div class="rdoc-kpi"><div class="label">${escapeHtml(it.label)}</div><div class="value">${escapeHtml(it.text)}</div>${
            it.delta ? `<div class="delta ${it.deltaUp ? 'up' : 'down'}">${it.deltaUp ? '▲' : '▼'} ${escapeHtml(it.delta)}</div>` : ''
          }</div>`
      )
      .join('')}</div>`
  }
}

const CHART: ReportBlockDef = {
  kind: 'chart',
  icon: 'chart-line',
  labelKey: 'reportdoc.blockChart',
  emptyWhenNoItems: false,
  create: () => ({ kind: 'chart', chartKind: 'bar', query: { kind: 'inline', rows: [] }, bind: {} }),
  toHtml: (block, ctx, key) => {
    if (block.kind !== 'chart') return ''
    const out: string[] = []
    const optionJson = chartOptionJson(block, rsOf(ctx, key), ctx.palette, ctx.theme ?? EXPORT_LIGHT_THEME)
    out.push(
      optionJson
        ? `<div class="rdoc-chart" data-option="${escapeHtml(optionJson)}"></div>`
        : `<div class="rdoc-chart-empty">图表数据为空或该形态暂不可导出</div>`
    )
    if (block.caption) out.push(`<p class="rdoc-caption">${escapeHtml(block.caption)}</p>`)
    return out.join('')
  }
}

const TABLE: ReportBlockDef = {
  kind: 'table',
  icon: 'list',
  labelKey: 'reportdoc.blockTable',
  emptyWhenNoItems: false,
  create: () => ({ kind: 'table', query: { kind: 'inline', rows: [] }, bind: {} }),
  toHtml: (block, ctx, key) => {
    if (block.kind !== 'table') return ''
    const out: string[] = []
    const rs = rsOf(ctx, key)
    const rows = rs?.rows ?? []
    const columns = rs?.columns ?? []
    if (rows.length && columns.length) {
      // 列型判定与行数无关：每列算一次，别放进逐行循环里重复扫样本行
      const numericCols = new Set(columns.filter((c) => isNumericCol(rows, c)))
      const head = columns.map((c) => `<th>${escapeHtml(c)}</th>`).join('')
      const body = rows
        .map((r) => {
          const cells = columns
            .map((c) => `<td class="${numericCols.has(c) ? 'num' : ''}">${escapeHtml(r[c] ?? '')}</td>`)
            .join('')
          return `<tr>${cells}</tr>`
        })
        .join('')
      out.push(`<table class="rdoc-table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`)
    } else {
      out.push(`<div class="rdoc-chart-empty">暂无数据</div>`)
    }
    if (block.caption) out.push(`<p class="rdoc-caption">${escapeHtml(block.caption)}</p>`)
    return out.join('')
  }
}

const INSIGHTS: ReportBlockDef = {
  kind: 'insights',
  icon: 'lightbulb',
  labelKey: 'reportdoc.blockInsights',
  emptyWhenNoItems: true,
  create: (t) => ({ kind: 'insights', items: [{ title: t('reportdoc.insightTitle'), body: '' }] }),
  toHtml: (block) => {
    if (block.kind !== 'insights') return ''
    return `<div class="rdoc-insights">${block.items
      .map(
        (it) =>
          `<div class="rdoc-insight"><div class="head"><span class="bar"${
            it.accent ? ` style="background:${escapeHtml(it.accent)}"` : ''
          }></span><span class="title">${escapeHtml(it.title)}</span></div><div class="body">${escapeHtml(it.body)}</div></div>`
      )
      .join('')}</div>`
  }
}

const MINI_METRICS: ReportBlockDef = {
  kind: 'miniMetrics',
  icon: 'wave-pulse',
  labelKey: 'reportdoc.blockMiniMetrics',
  emptyWhenNoItems: true,
  create: (t) => ({
    kind: 'miniMetrics',
    items: [{ label: t('reportdoc.kpi'), query: { kind: 'inline', rows: [] }, bind: {} }]
  }),
  toHtml: (block, ctx, key) => {
    if (block.kind !== 'miniMetrics') return ''
    const items = ctx.miniViews[key] ?? []
    if (!items.length) return ''
    return `<div class="rdoc-mini">${items
      .map((it) => `<div class="chip"><div class="label">${escapeHtml(it.label)}</div><div class="value">${escapeHtml(it.text)}</div></div>`)
      .join('')}</div>`
  }
}

/** 全部块定义（键 = kind） */
export const REPORT_BLOCK_DEFS: Record<ReportBlock['kind'], ReportBlockDef> = {
  heroKpis: HERO_KPIS,
  chart: CHART,
  table: TABLE,
  note: NOTE,
  insights: INSIGHTS,
  miniMetrics: MINI_METRICS
}

/** 块类型顺序（编辑态「+ 块」按钮顺序；与卡片列表 chip 的排序无关） */
export const REPORT_BLOCK_KINDS: ReportBlock['kind'][] = ['heroKpis', 'chart', 'table', 'note', 'insights', 'miniMetrics']

/** kind → 图标名（列表 chip 直接用） */
export const REPORT_BLOCK_ICONS: Record<ReportBlock['kind'], string> = Object.fromEntries(
  REPORT_BLOCK_KINDS.map((kind) => [kind, REPORT_BLOCK_DEFS[kind].icon])
) as Record<ReportBlock['kind'], string>

/** 取块定义（未知 kind 回落 note，与旧 addBlock 的兜底一致） */
export function reportBlockDef(kind: string): ReportBlockDef {
  return REPORT_BLOCK_DEFS[kind as ReportBlock['kind']] ?? NOTE
}

/** kind → 词条键（列表 chip 的 title / 块头徽标共用） */
export function reportBlockLabelKey(kind: ReportBlock['kind']): string {
  return REPORT_BLOCK_DEFS[kind].labelKey
}

/** 新增块的默认结构 */
export function createReportBlock(kind: string, t: TranslateFn): ReportBlock {
  return reportBlockDef(kind).create(t)
}

/** 条目被删光的块（结构还在但预览区什么都不显示） */
export function isReportBlockEmpty(block: ReportBlock): boolean {
  const def = REPORT_BLOCK_DEFS[block.kind]
  if (!def.emptyWhenNoItems) return false
  const items = (block as { items?: unknown[] }).items
  return Array.isArray(items) && items.length === 0
}
