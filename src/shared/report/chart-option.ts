/**
 * 报告/看板图表 option 构建器（**纯函数，无 echarts 运行时依赖**）。
 *
 * 为什么独立成 shared 模块：报告导出（HTML / PDF / 推送图片）需要在主进程里
 * 构建同一份 option JSON —— 主进程没有 DOM，不能 import 渲染层的 echartsAdapter
 * （它 import 'echarts/core' 且用 getComputedStyle 读 CSS 变量）。
 * 这里只做「行集 + 绑定 → 普通对象」，主题色由调用方显式传入：
 * 渲染层传 readBoardTheme()（跟随应用主题），主进程传导出用的浅色常量。
 */
import type { BoardWidget, ChartPalette } from '@shared/types'
import type { BoardResultSet } from '@shared/board-data'
import { formatMetric } from '@shared/board-format'

export interface BoardTheme {
  text: string
  subText: string
  border: string
  palette: string[]
  success: string
  danger: string
  warn: string
  /** 卡片/扇区描边用的面板底色（导出固定白） */
  surfacePanel: string
  /** 热力图低值端色 */
  ringBorder: string
}

/** 导出（HTML/PDF/推送图片）统一使用的浅色主题：导出页永远是白底，不随应用暗色漂移 */
export const EXPORT_LIGHT_THEME: BoardTheme = {
  text: '#334155',
  subText: '#64748b',
  border: '#e2e8f0',
  palette: ['#6366f1', '#22c55e', '#f59e0b', '#ef4444', '#0ea5e9', '#a855f7'],
  success: '#22c55e',
  danger: '#ef4444',
  warn: '#f59e0b',
  surfacePanel: '#ffffff',
  ringBorder: '#0ea5e9'
}

/* ---------------- 调色板预设（仿 Tableau） ---------------- */

export const CHART_PALETTES: Record<Exclude<ChartPalette, 'theme'>, string[]> = {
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
  const preset = widget.style.palette && widget.style.palette !== 'theme' ? CHART_PALETTES[widget.style.palette] : theme.palette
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

/** 卡片样式里的字号（未配置 / 非正数回落到形态原值） */
function fontOf(widget: BoardWidget | undefined, key: 'axisLabelSize' | 'axisNameSize' | 'legendSize' | 'tooltipSize' | 'dataLabelSize', fallback: number): number {
  const value = widget?.style?.[key]
  return typeof value === 'number' && value > 0 ? value : fallback
}

/** 网格线（splitLine）：显式关闭则不画；线型可配，缺省保持旧的实线半透明观感 */
function splitLineOf(widget: BoardWidget, theme: BoardTheme): Record<string, unknown> {
  if (widget.style.gridShow === false) return { show: false }
  return { lineStyle: { color: theme.border, opacity: 0.5, type: widget.style.gridStyle ?? 'solid' } }
}

/**
 * 数据标签：直角坐标系列（柱/线/面积/组合/散点）与饼/漏斗/树图共用。
 * fallbackShow = 该形态未配置时的默认显隐（保持既有观感）。
 */
function dataLabelOf(
  widget: BoardWidget,
  theme: BoardTheme,
  fallbackShow: boolean,
  position: 'top' | 'inside' | 'bottom' = 'top',
  color = theme.text
): Record<string, unknown> {
  const show = widget.style.dataLabelShow ?? fallbackShow
  const style: Record<string, unknown> = { show, color, fontSize: fontOf(widget, 'dataLabelSize', 11) }
  if (show) style.position = widget.style.dataLabelPos ?? position
  return style
}

/** 通用基础 option：字体/配色/提示框对齐主题；图例/动画读卡片样式 */
function baseOption(theme: BoardTheme, colors: string[], widget?: BoardWidget): Record<string, unknown> {
  const legendPos = widget?.style.legendPos ?? 'top'
  const legend: Record<string, unknown> = {
    show: widget ? (widget.style.legendShow ?? false) : false,
    textStyle: { color: theme.subText, fontSize: fontOf(widget, 'legendSize', 11) }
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
      backgroundColor: theme.surfacePanel,
      borderColor: theme.border,
      textStyle: { color: theme.text, fontSize: fontOf(widget, 'tooltipSize', 12) }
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
  const labelFont = fontOf(widget, 'axisLabelSize', 10)
  const nameFont = fontOf(widget, 'axisNameSize', 10)
  const valueAxis = (name: string, position: 'left' | 'right'): Record<string, unknown> => ({
    type: 'value',
    name,
    position,
    min: position === 'left' && yMin !== null && yMin !== undefined ? yMin : undefined,
    max: position === 'left' && yMax !== null && yMax !== undefined ? yMax : undefined,
    nameTextStyle: { color: theme.subText, fontSize: nameFont },
    axisLabel: { color: theme.subText, fontSize: labelFont, formatter: (v: number) => fmtValue(widget, v) },
    splitLine: position === 'left' ? splitLineOf(widget, theme) : { show: false }
  })
  /** X 轴配置：轴名（可选）+ 标签字号/旋转 + 网格线（category 轴默认不画） */
  const categoryAxis = (): Record<string, unknown> => {
    const axis: Record<string, unknown> = {
      type: 'category',
      data: cats,
      axisLabel: { color: theme.subText, fontSize: labelFont, hideOverlap: true, rotate: rotate || undefined },
      axisLine: { lineStyle: { color: theme.border } },
      axisTick: { show: false }
    }
    const name = widget.style.xAxisName?.trim()
    if (name) {
      axis.name = name
      // 轴名放底部居中：类目标签旋转后仍留出独立一行，不与刻度文字打架
      axis.nameLocation = 'middle'
      axis.nameGap = 26
      axis.nameTextStyle = { color: theme.subText, fontSize: nameFont }
    }
    return axis
  }
  if (dual) {
    return {
      xAxis: categoryAxis(),
      yAxis: [valueAxis(widget.style.unit ?? '', 'left'), valueAxis('', 'right')]
    }
  }
  return {
    xAxis: categoryAxis(),
    yAxis: {
      type: 'value',
      name: widget.style.unit ?? '',
      min: yMin !== null && yMin !== undefined ? yMin : undefined,
      max: yMax !== null && yMax !== undefined ? yMax : undefined,
      nameTextStyle: { color: theme.subText, fontSize: nameFont },
      axisLabel: { color: theme.subText, fontSize: labelFont, formatter: (v: number) => fmtValue(widget, v) },
      splitLine: splitLineOf(widget, theme)
    }
  }
}

/** 参考线默认色（历史 markLine 的红，保持旧卡片观感） */
const MARK_RED = '#e11d48'

/**
 * Y 轴参考线（series.markLine）：旧单值 markLine + 新多值 markLines + 零值基准线合并成一条。
 * 每条参考线自带颜色/线型/粗细；label 空 = 不带文字。
 */
function markLineSeries(widget: BoardWidget, theme: BoardTheme): Record<string, unknown> | null {
  const items: Array<Record<string, unknown>> = []
  // 旧单值字段：红色虚线 1.5px（与升级前完全一致）
  const legacy = widget.style.markLine
  if (legacy && Number.isFinite(legacy.value)) {
    items.push({
      yAxis: legacy.value,
      lineStyle: { type: 'dashed', width: 1.5, color: MARK_RED },
      label: { show: Boolean(legacy.label), position: 'insideEndTop', fontSize: 10, color: MARK_RED, formatter: legacy.label ?? '' }
    })
  }
  for (const ml of widget.style.markLines ?? []) {
    if (!Number.isFinite(ml.value)) continue
    const color = ml.color ?? MARK_RED
    items.push({
      yAxis: ml.value,
      lineStyle: { type: ml.style ?? 'dashed', width: ml.width ?? 1.5, color },
      label: { show: Boolean(ml.label), position: 'insideEndTop', fontSize: 10, color, formatter: ml.label ?? '' }
    })
  }
  // 零值基准线：实线压过网格线，标签不显示（它是参照物，不是目标）
  if (widget.style.zeroLine) {
    items.push({ yAxis: 0, lineStyle: { type: 'solid', width: 1, color: theme.subText }, label: { show: false } })
  }
  if (!items.length) return null
  return { silent: true, symbol: 'none', data: items }
}

/** 参考区间（series.markArea）：两值之间着色，用于「合理区间 / 目标带」 */
function markAreaSeries(widget: BoardWidget): Record<string, unknown> | null {
  const a = widget.style.markArea
  if (!a || !Number.isFinite(a.from) || !Number.isFinite(a.to)) return null
  const [lo, hi] = a.from <= a.to ? [a.from, a.to] : [a.to, a.from]
  const color = a.color ?? '#f59e0b'
  return {
    silent: true,
    itemStyle: { color, opacity: 0.08 },
    label: { show: Boolean(a.label), position: 'insideTop', fontSize: 10, color, formatter: a.label ?? '' },
    data: [[{ yAxis: lo }, { yAxis: hi }]]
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
    // 饼/环图标签默认常显（小扇区靠标签 + 引导线识别）；显式关掉才隐藏
    const pieLabel = dataLabelOf(widget, theme, true, 'top', theme.subText)
    pieLabel.position = widget.style.dataLabelPos === 'inside' ? 'inside' : 'outside'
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
          label: pieLabel,
          itemStyle: { borderColor: theme.surfacePanel, borderWidth: 2 }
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
          label: { ...dataLabelOf(widget, theme, true, 'inside', theme.text), formatter: (p: { name: string; value: number }) => `${p.name} ${fmtValue(widget, p.value)}` },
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
          axisLabel: { color: theme.subText, fontSize: fontOf(widget, 'axisLabelSize', 10), distance: 18 },
          pointer: { show: false },
          detail: {
            valueAnimation: true,
            formatter: () => `${(pct * 100).toFixed(widget.style.decimals ?? 0)}%`,
            color: widget.style.valueColor || theme.text,
            fontSize: widget.style.valueSize && widget.style.valueSize > 0 ? widget.style.valueSize : 22,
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
        axisName: { color: theme.subText, fontSize: fontOf(widget, 'axisNameSize', 10) },
        splitLine: splitLineOf(widget, theme),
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
        backgroundColor: theme.surfacePanel,
        borderColor: theme.border,
        textStyle: { color: theme.text, fontSize: fontOf(widget, 'tooltipSize', 12) }
      },
      grid: { left: 8, right: 12, top: 10, bottom: 4, containLabel: true },
      xAxis: { type: 'category', data: xs, axisLabel: { color: theme.subText, fontSize: fontOf(widget, 'axisLabelSize', 10), hideOverlap: true }, axisLine: { lineStyle: { color: theme.border } }, axisTick: { show: false } },
      yAxis: { type: 'category', data: ys, axisLabel: { color: theme.subText, fontSize: fontOf(widget, 'axisLabelSize', 10) }, axisLine: { lineStyle: { color: theme.border } }, axisTick: { show: false } },
      visualMap: {
        min: 0,
        max: max || 1,
        calculable: true,
        orient: 'horizontal',
        left: 'center',
        bottom: 0,
        inRange: { color: [theme.ringBorder, colors[0] ?? '#6366f1'] },
        textStyle: { color: theme.subText, fontSize: fontOf(widget, 'axisNameSize', 10) }
      },
      series: [
        {
          type: 'heatmap',
          data: points,
          // 双层热力（ys>4）默认不标数：单元格太窄会糊成一片；显式开关优先
          label: { show: widget.style.dataLabelShow ?? ys.length <= 4, color: theme.text, fontSize: fontOf(widget, 'dataLabelSize', 10) }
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
          itemStyle: { borderColor: theme.surfacePanel, borderWidth: 1, gapWidth: 1 },
          label: { ...dataLabelOf(widget, theme, true, 'inside', '#fff'), formatter: (p: { name: string; value: number }) => `${p.name}\n${fmtValue(widget, p.value)}` },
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
  // 数据标签：直角坐标族默认不标（密集时糊成一片），显式开启才显示；位置/字号可配
  const seriesLabel = dataLabelOf(widget, theme, false, 'top')
  if (pivotColumns) {
    for (const cols of pivotColumns) {
      for (const col of cols) {
        const displayName = col.slice(col.indexOf('@') + 1)
        if (isScatter) {
          series.push({ name: displayName, type: 'scatter', symbolSize: 8, label: seriesLabel, data: data.rows.map((row) => toNum(row[col])), itemStyle: { color: colors[series.length % colors.length], opacity: 0.75 } })
        } else {
          series.push({
            name: displayName,
            type: chartKind === 'bar' ? 'bar' : 'line',
            stack: widget.style.stack && chartKind === 'bar' ? 'total' : undefined,
            smooth: widget.style.smooth ?? true,
            symbolSize: 5,
            barMaxWidth: 28,
            label: seriesLabel,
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
            ? { name: field, type: 'bar', yAxisIndex: 0, barMaxWidth: 28, label: seriesLabel, data: data.rows.map((row) => toNum(row[field])), itemStyle: { color: colors[i % colors.length] } }
            : { name: field, type: 'line', yAxisIndex: 1, smooth: widget.style.smooth ?? true, symbolSize: 5, label: seriesLabel, data: data.rows.map((row) => toNum(row[field])), lineStyle: { color: colors[i % colors.length] }, itemStyle: { color: colors[i % colors.length] } }
        }
        if (isScatter) {
          return { name: field, type: 'scatter', symbolSize: 8, label: seriesLabel, data: data.rows.map((row) => toNum(row[field])), itemStyle: { color: colors[i % colors.length], opacity: 0.75 } }
        }
        return {
          name: field,
          type: chartKind === 'bar' ? 'bar' : 'line',
          stack: widget.style.stack && chartKind === 'bar' ? 'total' : undefined,
          smooth: widget.style.smooth ?? true,
          symbolSize: 5,
          barMaxWidth: 28,
          label: seriesLabel,
          areaStyle: chartKind === 'area' ? { opacity: 0.18 } : undefined,
          data: data.rows.map((row) => toNum(row[field])),
          color: colors[i % colors.length]
        }
      })
    )
  }

  // 参考线 / 参考区间都挂在首系列（series 级配置）；配了才注入
  const ml = markLineSeries(widget, theme)
  const ma = markAreaSeries(widget)
  if (series.length && (ml || ma)) {
    series[0] = { ...series[0]!, ...(ml ? { markLine: ml } : {}), ...(ma ? { markArea: ma } : {}) }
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
