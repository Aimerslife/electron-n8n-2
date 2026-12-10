<script setup lang="ts">
/**
 * 报告文档图表块：把 ReportChartBlock 适配成看板 BoardWidget 后复用
 * echartsAdapter 的 chartOption + useEcharts 渲染链（主题/调色板/形态全同源）。
 * 报告是静态叙事场景：无下钻/交叉筛选，点击不挂任何行为。
 */
import { onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue'
import type { BoardWidget, ChartPalette, ReportChartBlock } from '@shared/types'
import type { BoardResultSet } from '@shared/board-data'
import { chartOption, readBoardTheme, useEcharts } from './echartsAdapter'
import { useUiStore } from '@/stores/ui'

const props = defineProps<{ block: ReportChartBlock; data: BoardResultSet | null; palette?: ChartPalette }>()

const ui = useUiStore()
const el = ref<HTMLDivElement | null>(null)
let chart: ReturnType<ReturnType<typeof useEcharts>['init']> | null = null
let observer: ResizeObserver | null = null

/** 块 → 看板 widget 同构形态（chartOption 只吃 BoardWidget；报告级 palette 落 style） */
function asWidget(): BoardWidget {
  return {
    id: 'reportdoc-chart',
    type: 'chart',
    chartKind: props.block.chartKind,
    title: '',
    grid: { x: 0, y: 0, w: 12, h: 6 },
    query: props.block.query,
    bind: props.block.bind,
    style: props.palette ? { palette: props.palette } : {}
  }
}

/** 统一释放：实例 dispose + observer 断开（失活/卸载共用，防动画尾帧访问已释放对象） */
function disposeChart(): void {
  observer?.disconnect()
  observer = null
  chart?.dispose()
  chart = null
}

/** 尺寸跟随：首次拿到真实宽高时补建图（render 遇 0 尺寸会早退），之后只 resize */
function watchSize(): void {
  if (observer || !el.value) return
  observer = new ResizeObserver(() => {
    if (!chart) render()
    else chart.resize()
  })
  observer.observe(el.value)
}

function render(): void {
  // 与 WidgetChart 同款守卫：KeepAlive 失活（chart 已 dispose）或容器 0 尺寸时不碰实例，
  // 既避免 zrender 动画尾帧访问已释放对象（startTime TypeError），也消除 ECharts 宽高告警
  if (!el.value || !el.value.isConnected || !props.data || props.data.rows.length === 0) return
  if (!el.value.clientWidth || !el.value.clientHeight) return
  const echarts = useEcharts()
  if (!chart) chart = echarts.init(el.value)
  try {
    chart.setOption(chartOption(asWidget(), props.data, props.block.chartKind, readBoardTheme()), true)
  } catch (error) {
    // 形态与数据不匹配（如 heatmap 缺必要绑定）不让整页崩：打日志留空图
    ui.toast('chart', 'danger', error instanceof Error ? error.message : String(error))
  }
}

watch(
  () => [props.data, props.block.chartKind, JSON.stringify(props.block.bind), props.palette] as const,
  () => render()
)

// 主题切换探测：html[data-theme] 变化后重渲染换色（与 WidgetChart 同款）
let lastTheme = document.documentElement.getAttribute('data-theme') ?? ''
const themeTimer = window.setInterval(() => {
  const now = document.documentElement.getAttribute('data-theme') ?? ''
  if (now === lastTheme) return
  lastTheme = now
  if (chart && props.data) render()
}, 500)

onMounted(() => {
  render()
  watchSize()
})

// 报告页在 KeepAlive 内：失活时容器 display:none，继续跑动画帧既无意义，
// 数据 watcher 又可能在已 dispose 的实例上 setOption（zrender startTime 尾帧竞态）。
// 因此失活即释放，激活时按需重建并重新挂 observer。
onDeactivated(() => disposeChart())
onActivated(() => {
  lastTheme = document.documentElement.getAttribute('data-theme') ?? ''
  render()
  watchSize()
})

onBeforeUnmount(() => {
  window.clearInterval(themeTimer)
  disposeChart()
})
</script>

<template>
  <div class="relative h-full w-full">
    <div v-if="!data || data.rows.length === 0" class="flex h-full items-center justify-center text-xs" style="color: var(--text-tertiary, var(--text-secondary))">
      {{ $t('reportdoc.noData') }}
    </div>
    <div v-show="data && data.rows.length > 0" ref="el" class="h-full w-full"></div>
  </div>
</template>
