/**
 * 看板/报告图表渲染适配层（渲染层专属：只负责注册 echarts、读应用主题）。
 *
 * 图表 option 构建逻辑已下沉到 `@shared/report/chart-option`（纯函数、无 DOM）——
 * 主进程渲染报告 HTML/PDF/推送图片时复用**同一份**形态/配色实现。
 * 本文件保留：echarts 运行时注册、`readBoardTheme()`（CSS 变量取值）、KPI 取值。
 */
import * as echarts from 'echarts/core'
import {
  BarChart,
  FunnelChart,
  GaugeChart,
  HeatmapChart,
  LineChart,
  PieChart,
  RadarChart,
  ScatterChart,
  TreemapChart
} from 'echarts/charts'
import {
  DataZoomComponent,
  GridComponent,
  LegendComponent,
  TitleComponent,
  TooltipComponent,
  VisualMapComponent
} from 'echarts/components'
import { CanvasRenderer } from 'echarts/renderers'
import type { BoardResultSet } from '@shared/board-data'
import type { BoardTheme } from '@shared/report/chart-option'

export type { BoardTheme }
export { CHART_PALETTES, chartOption, resolveChartColors } from '@shared/report/chart-option'

let registered = false
function ensureRegister(): void {
  if (registered) return
  echarts.use([
    BarChart,
    LineChart,
    PieChart,
    ScatterChart,
    FunnelChart,
    GaugeChart,
    RadarChart,
    HeatmapChart,
    TreemapChart,
    GridComponent,
    TooltipComponent,
    LegendComponent,
    TitleComponent,
    DataZoomComponent,
    VisualMapComponent,
    CanvasRenderer
  ])
  registered = true
}

export function useEcharts(): typeof echarts {
  ensureRegister()
  return echarts
}

/** 从应用 CSS 变量取色：主题切换后组件重建实例即生效 */
function cssVar(name: string, fallback: string): string {
  if (typeof getComputedStyle !== 'function') return fallback
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
  return value || fallback
}

/** 读取当前应用主题（渲染层）：暗/亮切换后重新取一次即跟随 */
export function readBoardTheme(): BoardTheme {
  return {
    text: cssVar('--text-primary', '#334155'),
    subText: cssVar('--text-secondary', '#64748b'),
    border: cssVar('--border-default', '#e2e8f0'),
    palette: [
      cssVar('--surface-inverse', '#6366f1'),
      cssVar('--state-success', '#22c55e'),
      cssVar('--state-warning', '#f59e0b'),
      cssVar('--state-danger', '#ef4444'),
      cssVar('--ring-border', '#0ea5e9'),
      '#a855f7'
    ],
    success: cssVar('--state-success', '#22c55e'),
    danger: cssVar('--state-danger', '#ef4444'),
    warn: cssVar('--state-warning', '#f59e0b'),
    surfacePanel: cssVar('--surface-panel', '#fff'),
    ringBorder: cssVar('--ring-border', '#0ea5e9')
  }
}

/** KPI 卡：取聚合后首行首值；阈值配色在组件层处理 */
export function kpiValue(data: BoardResultSet): { text: string; raw: number | null } {
  const row = data.rows[0]
  if (!row) return { text: '—', raw: null }
  const key = Object.keys(row).find((k) => k !== '__index') ?? ''
  const raw = Number(String(row[key] ?? '').replace(/[,\s￥$€£%]/g, ''))
  return { text: Number.isFinite(raw) ? raw.toLocaleString() : String(row[key] ?? '—'), raw: Number.isFinite(raw) ? raw : null }
}
