<script setup lang="ts">
/**
 * ECharts 图表卡：折线/柱状/饼图由 widget.chartKind 区分。
 *
 * 主题切换时重建实例（读 CSS 变量取色，window 上挂主题标记做变更探测）；
 * 容器尺寸变化由 ResizeObserver 跟随 grid-layout-plus 的拖拽缩放。
 */
import { onBeforeUnmount, onMounted, ref, toRef, watch } from 'vue'
import type { BoardWidget } from '@shared/types'
import { useWidgetData } from './useWidgetData'
import { chartOption, readBoardTheme, useEcharts } from './echartsAdapter'
import UiLoading from '@/ui/UiLoading.vue'
import { useBoardStore } from '@/stores/board'

const props = defineProps<{ widget: BoardWidget; refreshKey: number; hideTitle?: boolean }>()
const widget = toRef(props, 'widget')
const { data, loading, error } = useWidgetData(widget, toRef(props, 'refreshKey'))

const board = useBoardStore()
/** 调色板回落链：卡片 style.palette → 板级 defaults.palette → theme */
function withPaletteFallback(w: BoardWidget): BoardWidget {
  if (w.style.palette || !board.draft?.layout.defaults?.palette) return w
  return { ...w, style: { ...w.style, palette: board.draft.layout.defaults.palette } }
}

const el = ref<HTMLDivElement | null>(null)
let chart: ReturnType<ReturnType<typeof useEcharts>['init']> | null = null
let observer: ResizeObserver | null = null
const chartKind = ref<string>(props.widget.chartKind ?? 'line')

/** 交叉筛选：点扇区/柱条/散点 → 以维度列的值过滤其它数据卡（再点同值取消） */
function onChartClick(params: { componentType: string; name?: string }): void {
  if (params.componentType !== 'series') return
  const category = props.widget.bind.category
  if (!category || !params.name) return
  board.toggleCrossFilter(category, params.name)
}

function render(): void {
  if (!el.value || !data.value || data.value.rows.length === 0) return
  const echarts = useEcharts()
  if (!chart) {
    chart = echarts.init(el.value)
    chart.on('click', onChartClick)
  }
  const kind = props.widget.chartKind ?? 'line'
  chart.setOption(chartOption(withPaletteFallback(props.widget), data.value, kind, readBoardTheme()), true)
}

watch(data, () => render())
// 配置变化（绑定/样式/形态）重渲染；板级 palette 改动也触发
watch(
  () => JSON.stringify(props.widget.bind) + JSON.stringify(props.widget.style) + String(props.widget.chartKind) + String(board.draft?.layout.defaults?.palette ?? ''),
  () => render()
)
// 主题切换探测：html[data-theme] 属性变化后整卡重渲染换色
let lastTheme = document.documentElement.getAttribute('data-theme') ?? ''
const themeTimer = window.setInterval(() => {
  const now = document.documentElement.getAttribute('data-theme') ?? ''
  if (now !== lastTheme) {
    lastTheme = now
    if (chart && data.value) {
      const kind = props.widget.chartKind ?? 'line'
      chart.setOption(chartOption(withPaletteFallback(props.widget), data.value, kind, readBoardTheme()), true)
    }
  }
}, 500)

onMounted(() => {
  render()
  observer = new ResizeObserver(() => chart?.resize())
  if (el.value) observer.observe(el.value)
})

onBeforeUnmount(() => {
  window.clearInterval(themeTimer)
  observer?.disconnect()
  chart?.dispose()
  chart = null
})
</script>

<template>
  <div class="flex h-full w-full flex-col px-2 pb-1">
    <div v-if="!props.hideTitle" class="truncate px-2 pt-1 text-xs font-medium" style="color: var(--text-secondary)">
      {{ widget.title }}
    </div>
    <div v-if="loading && !data" class="flex flex-1 items-center justify-center"><UiLoading :size="18" /></div>
    <div v-else-if="error" class="flex flex-1 items-center justify-center px-3 text-center text-xs" style="color: var(--state-danger)">
      {{ error }}
    </div>
    <div v-else-if="!data || data.rows.length === 0" class="flex flex-1 items-center justify-center text-xs" style="color: var(--text-tertiary, var(--text-secondary))">
      {{ $t('board.noData') }}
    </div>
    <div v-show="data && data.rows.length > 0" ref="el" class="min-h-0 w-full flex-1"></div>
  </div>
</template>
