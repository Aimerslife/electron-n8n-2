/**
 * M8 卡片渲染适配器：bind + 行集 → ECharts option。
 *
 * 按需注册（TreeShaking 控体积）：只引入看板用得到的 chart/component。
 * 颜色不走 ECharts 主题系统——从应用 CSS 变量读取，深浅主题切换时由组件
 * 重建实例自然换色（与全局主题链 settings → config 对齐）。
 * P2 扩展：12 种形态（line/bar/pie/area/scatter/funnel/gauge/radar/heatmap/
 * waterfall/treemap/combo）+ 调色板预设（palette/seriesColors）。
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
import type { BoardWidget, ChartPalette } from '@shared/types'
import type { BoardResultSet } from '@shared/board-data'
import { formatMetric } from '@shared/board-format'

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

export interface BoardTheme {
  text: string
  subText: string
  border: string
  palette: string[]
  success: string
  danger: string
  warn: string
}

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
    warn: cssVar('--state-warning', '#f59e0b')
  }
}

/* ---------------- 调色板预设（仿 Tableau） ---------------- */

const PALETTES: Record<Exclude<ChartPalette, 'theme'>, string[]> = {
  tableau10: ['#4e79a7', '#f28e2b', '#e15759', '#76b7b2', '#59a14f', '#edc948', '#b07aa1', '#ff9da7', '#9c755f', '#bab0ac'],
  tableau20: [
    '#4e79a7', '#a0cbe8', '#f28e2b', '#ffbe7d', '#e15759', '#ff9d9a', '#76b7b2', '#86bcb6',
    '#59a14f', '#8cd17d', '#b6992d', '#f1ce63', '#499894', '#86bcb6', '#e15759', '#ff9d9a',
    '#79706e', '#bab0ac', '#d37295', '#fabfd2'
  ],
  monochrome: ['#1d4ed8', '#2563eb', '#3b82f6', '#60a5fa', '#93c5fd', '#bfdbfe'],
  warm: ['#b91c1c', '#ea580c', '#f59e0b', '#eab308', '#d97706', '#dc2626'],
  cool: ['#0e7490', '#0284c7', '#2563eb', '#4f46e5', '#7c3aed', '#0891b2']
}

/** 解析生效色板：seriesColors 逐位覆盖 + palette 预设/主题兜底 */
export function resolveChartColors(widget: BoardWidget, theme: BoardTheme): string[] {
  const preset = widget.style.palette && widget.style.palette !== 'theme' ? PALETTES[widget.style.palette] : theme.palette
  const base = [...(preset ?? theme.palette)]
  const overrides = widget.style.seriesColors ?? []
  overrides.forEach((c, i) => {
    if (c) base[i] = c
  })
  return base
}

function toNum(value: unknown): number {
  const parsed = Number(String(value ?? '').replace(/[,\s￥$€£%]/g, ''))
  return Number.isFinite(parsed) ? parsed : 0
}

/** 数值显示统一走 shared/board-format 的 formatMetric（percent/thousands/decimals 口径一致） */
function fmtValue(widget: BoardWidget, value: number): string {
  return formatMetric(value, widget.style)
}

/** 通用基础 option：字体/配色/提示框对齐应用主题；图例/动画读卡片样式 */
function baseOption(theme: BoardTheme, colors: string[], widget?: BoardWidget): Record<string, unknown> {
  const legendPos = widget?.style.legendPos ?? 'top'
  const legend: Record<string, unknown> = {
    show: widget ? (widget.style.legendShow ?? false) : false,
    textStyle: { color: theme.subText, fontSize: 11 }
  }
  if (legendPos === 'bottom') {
    legend.bottom = 0
  } else if (legendPos === 'right') {
    legend.right = 0
    legend.orient = 'vertical'
  } else {
    legend.top = 0
  }
  return {
    color: colors,
    /* animation 缺省 true（ECharts 默认）；投屏/截图场景可关 */
    animation: widget ? (widget.style.animation ?? true) : true,
    textStyle: { color: theme.text, fontFamily: 'inherit' },
    tooltip: {
      trigger: 'axis',
      backgroundColor: cssVar('--surface-panel', '#fff'),
      borderColor: theme.border,
      textStyle: { color: theme.text, fontSize: 12 }
    } as Record<string, unknown>,
    legend,
    grid: { left: 8, right: 12, top: 28, bottom: 4, containLabel: true }
  }
}

/** 直角坐标系（x/y 轴）公共段；dual=true 时输出左右双值轴（combo 图：柱走左轴、线走右轴） */
function cartesianAxes(widget: BoardWidget, cats: string[], theme: BoardTheme, dual = false): Record<string, unknown> {
  const yMin = widget.style.yMin
  const yMax = widget.style.yMax
  const rotate = widget.style.axisRotate ?? 0
  const valueAxis = (name: string, position: 'left' | 'right'): Record<string, unknown> => ({
    type: 'value',
    name,
    position,
    min: position === 'left' && yMin !== null && yMin !== undefined ? yMin : undefined,
    max: position === 'left' && yMax !== null && yMax !== undefined ? yMax : undefined,
    nameTextStyle: { color: theme.subText, fontSize: 10 },
    axisLabel: { color: theme.subText, fontSize: 10, formatter: (v: number) => fmtValue(widget, v) },
    splitLine: position === 'left' ? { lineStyle: { color: theme.border, opacity: 0.5 } } : { show: false }
  })
  if (dual) {
    return {
      xAxis: {
        type: 'category',
        data: cats,
        axisLabel: { color: theme.subText, fontSize: 10, hideOverlap: true, rotate: rotate || undefined },
        axisLine: { lineStyle: { color: theme.border } },
        axisTick: { show: false }
      },
      yAxis: [valueAxis(widget.style.unit ?? '', 'left'), valueAxis('', 'right')]
    }
  }
  return {
    xAxis: {
      type: 'category',
      data: cats,
      axisLabel: { color: theme.subText, fontSize: 10, hideOverlap: true, rotate: rotate || undefined },
      axisLine: { lineStyle: { color: theme.border } },
      axisTick: { show: false }
    },
    yAxis: {
      type: 'value',
      name: widget.style.unit ?? '',
      min: yMin !== null && yMin !== undefined ? yMin : undefined,
      max: yMax !== null && yMax !== undefined ? yMax : undefined,
      nameTextStyle: { color: theme.subText, fontSize: 10 },
      axisLabel: { color: theme.subText, fontSize: 10, formatter: (v: number) => fmtValue(widget, v) },
      splitLine: { lineStyle: { color: theme.border, opacity: 0.5 } }
    }
  }
}

/** Y 轴目标参考线（markLine）：配了才输出；label 空 = 不带文字 */
function markLineSeries(widget: BoardWidget): Record<string, unknown> | null {
  const ml = widget.style.markLine
  if (!ml || !Number.isFinite(ml.value)) return null
  return {
    silent: true,
    symbol: 'none',
    lineStyle: { type: 'dashed', width: 1.5, color: '#e11d48' },
    label: {
      show: Boolean(ml.label),
      position: 'insideEndTop',
      fontSize: 10,
      color: '#e11d48',
      formatter: ml.label ?? ''
    },
    data: [{ yAxis: ml.value }]
  }
}

/**
 * 行集 → 图表 option（全部形态共用入口）。
 * area = line + areaStyle；waterfall = 透明垫底柱 + 柱；
 * combo = 第一个 value 走柱、其余走线（双系列族同轴）。
 */
export function chartOption(widget: BoardWidget, data: BoardResultSet, chartKind: string, theme: BoardTheme): Record<string, unknown> {
  const category = (widget.bind.category ?? data.columns[0] ?? '') as string
  const seriesBy = widget.bind.seriesBy?.trim() || ''
  const values = widget.bind.value?.length ? widget.bind.value : data.columns.slice(1)
  const cats = data.rows.map((row) => String(row[category] ?? ''))
  const colors = resolveChartColors(widget, theme)

  /* —— 饼图族 —— */
  if (chartKind === 'pie') {
    const field = values[0] ?? ''
    const base = baseOption(theme, colors, widget)
    // 数据极端不均时（如一个大类占 99.5%、其余各类 0.x%），小扇区会被压成看不见的
    // 细线，整张饼视觉上只有一种颜色 —— 「饼图不能划分不同颜色」的根因就在这里。
    // 给每个非零扇区保底角度（类别越多保底越小，避免挤占大扇区），保证每类颜色可见。
    const sliceCount = data.rows.length
    // 保底角度上限 12°、下限 1.5°，且所有保底合计不超过 72°（=20% 圆），
    // 类别很多时不至于把真实占比压得失真
    const minAngle = sliceCount > 1 ? Math.min(12, Math.max(1.5, 72 / sliceCount)) : 0
    return {
      ...base,
      tooltip: { ...(base.tooltip as Record<string, unknown>), trigger: 'item' },
      series: [
        {
          type: 'pie',
          radius: widget.style.donut ? ['45%', '72%'] : '72%',
          minAngle,
          // 标签仍全部显示（小扇区的名称/占比靠标签+引导线识别），
          // 重叠由 ECharts 的 avoidLabelOverlap（默认开）自动避让
          data: data.rows.map((row) => ({ name: String(row[category] ?? ''), value: toNum(row[field]) })),
          label: { color: theme.subText, fontSize: 11 },
          itemStyle: { borderColor: cssVar('--surface-panel', '#fff'), borderWidth: 2 }
        }
      ]
    }
  }

  /* —— 漏斗 —— */
  if (chartKind === 'funnel') {
    const field = values[0] ?? ''
    const base = baseOption(theme, colors, widget)
    return {
      ...base,
      tooltip: { ...(base.tooltip as Record<string, unknown>), trigger: 'item' },
      series: [
        {
          type: 'funnel',
          left: '10%',
          width: '80%',
          sort: 'descending',
          gap: 2,
          label: { show: true, color: theme.text, fontSize: 11, formatter: (p: { name: string; value: number }) => `${p.name} ${fmtValue(widget, p.value)}` },
          data: data.rows.map((row, i) => ({
            name: String(row[category] ?? ''),
            value: toNum(row[field]),
            itemStyle: { color: colors[i % colors.length] }
          }))
        }
      ]
    }
  }

  /* —— 仪表盘（单值：首行首指标聚合值） —— */
  if (chartKind === 'gauge') {
    const field = values[0] ?? ''
    const total = data.rows.reduce((acc, row) => acc + toNum(row[field]), 0)
    const target = widget.bind.topN && widget.bind.topN > 0 ? widget.bind.topN : 100
    const pct = Math.max(0, Math.min(1, total / target))
    const base = baseOption(theme, colors, widget)
    return {
      ...base,
      tooltip: { ...(base.tooltip as Record<string, unknown>), trigger: 'item' },
      series: [
        {
          type: 'gauge',
          startAngle: 210,
          endAngle: -30,
          min: 0,
          max: 100,
          progress: { show: true, width: 12, itemStyle: { color: colors[0] } },
          axisLine: { lineStyle: { width: 12, color: [[1, theme.border]] } },
          axisTick: { show: false },
          splitLine: { show: false },
          axisLabel: { color: theme.subText, fontSize: 10, distance: 18 },
          pointer: { show: false },
          detail: {
            valueAnimation: true,
            formatter: () => `${(pct * 100).toFixed(widget.style.decimals ?? 0)}%`,
            color: theme.text,
            fontSize: 22,
            offsetCenter: [0, '10%']
          },
          title: { show: false },
          data: [{ value: Number((pct * 100).toFixed(2)) }]
        }
      ]
    }
  }

  /* —— 雷达（category 列 = 指标名；多 value 列 = 多组对比） —— */
  if (chartKind === 'radar') {
    const base = baseOption(theme, colors, widget)
    return {
      ...base,
      tooltip: { ...(base.tooltip as Record<string, unknown>), trigger: 'item' },
      radar: {
        indicator: data.rows.map((row) => ({ name: String(row[category] ?? ''), max: maxOf(data, values) })),
        axisName: { color: theme.subText, fontSize: 10 },
        splitLine: { lineStyle: { color: theme.border, opacity: 0.5 } },
        splitArea: { show: false },
        axisLine: { lineStyle: { color: theme.border } }
      },
      series: [
        {
          type: 'radar',
          data: values.map((field, i) => ({
            name: field,
            value: data.rows.map((row) => toNum(row[field])),
            areaStyle: { opacity: 0.12 },
            lineStyle: { color: colors[i % colors.length] },
            itemStyle: { color: colors[i % colors.length] }
          }))
        }
      ]
    }
  }

  /* —— 热力（category=X 维度；首 value 列为值；可选第二维度 = bind.filters[0].key 列） —— */
  if (chartKind === 'heatmap') {
    const field = values[0] ?? ''
    // 二维热力：category 列为 X；series 维度列取 filters[0].key（若存在且在列中），否则单行热力
    const dim2Key = widget.bind.filters?.[0]?.value && data.columns.includes(widget.bind.filters[0].value)
      ? (widget.bind.filters[0].value as string)
      : null
    const xs = [...new Set(data.rows.map((row) => String(row[category] ?? '')))]
    const ys = dim2Key ? [...new Set(data.rows.map((row) => String(row[dim2Key] ?? '')))] : ['']
    const points: Array<[number, number, number]> = []
    let max = 0
    data.rows.forEach((row) => {
      const x = xs.indexOf(String(row[category] ?? ''))
      const y = ys.indexOf(String((dim2Key ? row[dim2Key] : '') ?? ''))
      const v = toNum(row[field])
      if (x >= 0 && y >= 0) {
        points.push([x, y, v])
        max = Math.max(max, v)
      }
    })
    return {
      tooltip: {
        position: 'top',
        backgroundColor: cssVar('--surface-panel', '#fff'),
        borderColor: theme.border,
        textStyle: { color: theme.text, fontSize: 12 }
      },
      grid: { left: 8, right: 12, top: 10, bottom: 4, containLabel: true },
      xAxis: { type: 'category', data: xs, axisLabel: { color: theme.subText, fontSize: 10, hideOverlap: true }, axisLine: { lineStyle: { color: theme.border } }, axisTick: { show: false } },
      yAxis: { type: 'category', data: ys, axisLabel: { color: theme.subText, fontSize: 10 }, axisLine: { lineStyle: { color: theme.border } }, axisTick: { show: false } },
      visualMap: {
        min: 0,
        max: max || 1,
        calculable: true,
        orient: 'horizontal',
        left: 'center',
        bottom: 0,
        inRange: { color: [cssVar('--ring-border', '#0ea5e9'), colors[0] ?? '#6366f1'] },
        textStyle: { color: theme.subText, fontSize: 10 }
      },
      series: [
        {
          type: 'heatmap',
          data: points,
          label: { show: ys.length <= 4, color: theme.text, fontSize: 10 }
        }
      ]
    }
  }

  /* —— 矩形树图（category=名称，首 value=大小） —— */
  if (chartKind === 'treemap') {
    const field = values[0] ?? ''
    return {
      tooltip: { ...(baseOption(theme, colors, widget).tooltip as Record<string, unknown>), trigger: 'item', formatter: (p: { name: string; value: number }) => `${p.name}: ${fmtValue(widget, p.value)}` },
      series: [
        {
          type: 'treemap',
          roam: false,
          nodeClick: false,
          breadcrumb: { show: false },
          itemStyle: { borderColor: cssVar('--surface-panel', '#fff'), borderWidth: 1, gapWidth: 1 },
          label: { color: '#fff', fontSize: 11, formatter: (p: { name: string; value: number }) => `${p.name}\n${fmtValue(widget, p.value)}` },
          data: data.rows.map((row, i) => ({
            name: String(row[category] ?? ''),
            value: toNum(row[field]),
            itemStyle: { color: colors[i % colors.length] }
          }))
        }
      ]
    }
  }

  /* —— 瀑布（累计：首 value 列按行累计；柱高=当期值，透明垫底柱托底） —— */
  if (chartKind === 'waterfall') {
    const field = values[0] ?? ''
    const nums = data.rows.map((row) => toNum(row[field]))
    let running = 0
    const helper: number[] = []
    const bars: number[] = []
    nums.forEach((n) => {
      const start = Math.min(running, running + n)
      helper.push(start)
      bars.push(Math.abs(n))
      running += n
    })
    return {
      ...baseOption(theme, colors, widget),
      ...cartesianAxes(widget, cats, theme),
      series: [
        { type: 'bar', stack: 'wf', itemStyle: { color: 'transparent' }, emphasis: { itemStyle: { color: 'transparent' } }, data: helper, barMaxWidth: 28 },
        {
          type: 'bar',
          stack: 'wf',
          data: bars.map((v, i) => ({
            value: v,
            itemStyle: { color: nums[i] >= 0 ? (colors[0] ?? '#4e79a7') : (colors[2] ?? '#e15759') }
          })),
          barMaxWidth: 28
        }
      ]
    }
  }

  /* —— 直角坐标族：line / area / bar / scatter / combo —— */
  const isScatter = chartKind === 'scatter'
  // combo = 柱（首指标，左轴）+ 线（其余指标，右轴）双轴：解决量纲差异（如「销量」柱 vs「转化率」线）
  const isCombo = chartKind === 'combo' && !seriesBy && values.length > 1
  // 维度拆分系列（applyBind 已透视成「指标@系列值」列）：每个透视列一条系列，系列名取 @ 后的系列值
  const pivotColumns = seriesBy ? values.map((v) => data.columns.filter((c) => c.startsWith(`${v}@`))) : null
  const series: Array<Record<string, unknown>> = []
  if (pivotColumns) {
    for (const cols of pivotColumns) {
      for (const col of cols) {
        const displayName = col.slice(col.indexOf('@') + 1)
        if (isScatter) {
          series.push({ name: displayName, type: 'scatter', symbolSize: 8, data: data.rows.map((row) => toNum(row[col])), itemStyle: { color: colors[series.length % colors.length], opacity: 0.75 } })
        } else {
          series.push({
            name: displayName,
            type: chartKind === 'bar' ? 'bar' : 'line',
            stack: widget.style.stack && chartKind === 'bar' ? 'total' : undefined,
            smooth: widget.style.smooth ?? true,
            symbolSize: 5,
            barMaxWidth: 28,
            areaStyle: chartKind === 'area' ? { opacity: 0.18 } : undefined,
            data: data.rows.map((row) => toNum(row[col])),
            color: colors[series.length % colors.length]
          })
        }
      }
    }
  } else {
    series.push(
      ...values.map((field, i): Record<string, unknown> => {
        if (isCombo) {
          // 第一个系列走柱（左轴），其余走线（右轴）
          return i === 0
            ? { name: field, type: 'bar', yAxisIndex: 0, barMaxWidth: 28, data: data.rows.map((row) => toNum(row[field])), itemStyle: { color: colors[i % colors.length] } }
            : { name: field, type: 'line', yAxisIndex: 1, smooth: widget.style.smooth ?? true, symbolSize: 5, data: data.rows.map((row) => toNum(row[field])), lineStyle: { color: colors[i % colors.length] }, itemStyle: { color: colors[i % colors.length] } }
        }
        if (isScatter) {
          return { name: field, type: 'scatter', symbolSize: 8, data: data.rows.map((row) => toNum(row[field])), itemStyle: { color: colors[i % colors.length], opacity: 0.75 } }
        }
        return {
          name: field,
          type: chartKind === 'bar' ? 'bar' : 'line',
          stack: widget.style.stack && chartKind === 'bar' ? 'total' : undefined,
          smooth: widget.style.smooth ?? true,
          symbolSize: 5,
          barMaxWidth: 28,
          areaStyle: chartKind === 'area' ? { opacity: 0.18 } : undefined,
          data: data.rows.map((row) => toNum(row[field])),
          color: colors[i % colors.length]
        }
      })
    )
  }

  // Y 轴目标参考线：挂首系列（markLine 属 series 级配置）；配了才注入
  const ml = markLineSeries(widget)
  if (ml && series.length) {
    series[0] = { ...series[0]!, markLine: ml }
  }

  return {
    ...baseOption(theme, colors, widget),
    ...cartesianAxes(widget, cats, theme, isCombo),
    series,
    // 底部缩放滑块（style.dataZoom 开关）：大维度量（如日期序列）横向缩放
    ...(widget.style.dataZoom && cats.length > 5
      ? {
          dataZoom: [
            { type: 'slider', show: true, xAxisIndex: 0, start: 0, end: 100, height: 16, bottom: 4 },
            { type: 'inside' }
          ],
          grid: { ...(baseOption(theme, colors, widget).grid as Record<string, unknown>), bottom: 28 }
        }
      : {})
  }
}

/** 雷达 indicator 的 max：全行集所有 value 列的最大值（向上取整到整十） */
function maxOf(data: BoardResultSet, values: string[]): number {
  let max = 0
  for (const row of data.rows) {
    for (const field of values) {
      max = Math.max(max, toNum(row[field]))
    }
  }
  if (max <= 0) return 1
  const mag = Math.pow(10, Math.floor(Math.log10(max)))
  return Math.ceil(max / mag) * mag
}

/** KPI 卡：取聚合后首行首值；阈值配色在组件层处理 */
export function kpiValue(data: BoardResultSet): { text: string; raw: number | null } {
  const row = data.rows[0]
  if (!row) return { text: '—', raw: null }
  const key = Object.keys(row).find((k) => k !== '__index') ?? ''
  const raw = Number(String(row[key] ?? '').replace(/[,\s￥$€£%]/g, ''))
  return { text: Number.isFinite(raw) ? raw.toLocaleString() : String(row[key] ?? '—'), raw: Number.isFinite(raw) ? raw : null }
}
