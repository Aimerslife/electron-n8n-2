<script setup lang="ts">
/**
 * ECharts 图表卡：折线/柱状/饼图由 widget.chartKind 区分。
 *
 * 主题切换时重建实例（读 CSS 变量取色，window 上挂主题标记做变更探测）；
 * 容器尺寸变化由 ResizeObserver 跟随 grid-layout-plus 的拖拽缩放。
 */
import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, toRef, watch } from 'vue'
import type { BoardWidget } from '@shared/types'
import { useWidgetData } from './useWidgetData'
import { chartOption, readBoardTheme, useEcharts, type BoardTheme } from './echartsAdapter'
import UiLoading from '@/ui/UiLoading.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import { useBoardStore } from '@/stores/board'

const props = defineProps<{ widget: BoardWidget; refreshKey: number; hideTitle?: boolean }>()
const emit = defineEmits<{ emptyChange: [empty: boolean] }>()
const widget = toRef(props, 'widget')
const { data, loading, error, isEmpty } = useWidgetData(widget, toRef(props, 'refreshKey'))
watch(isEmpty, (v) => emit('emptyChange', v), { immediate: true })

const board = useBoardStore()
/** 调色板回落链：卡片 style.palette → 板级 defaults.palette → theme */
function withPaletteFallback(w: BoardWidget): BoardWidget {
  if (w.style.palette || !board.draft?.layout.defaults?.palette) return w
  return { ...w, style: { ...w.style, palette: board.draft.layout.defaults.palette } }
}

const el = ref<HTMLDivElement | null>(null)
let chart: ReturnType<ReturnType<typeof useEcharts>['init']> | null = null
let observer: ResizeObserver | null = null

/** 统一释放：实例 dispose + observer 断开（失活/卸载共用，防动画尾帧访问已释放对象） */
function disposeChart(): void {
  observer?.disconnect()
  observer = null
  chart?.dispose()
  chart = null
}

/**
 * 点击语义二选一：
 *  - 配了 bind.drillField（下钻列）：点维度值 → 压栈下钻（category 换成下钻列 + 值过滤）；
 *  - 未配：维持交叉筛选（以维度列的值过滤其它数据卡，再点同值取消）。
 */
function onChartClick(params: { componentType: string; name?: string }): void {
  if (params.componentType !== 'series') return
  const category = effectiveCategory.value
  if (!category || !params.name) return
  if (props.widget.bind.drillField?.trim()) {
    board.drillDown(props.widget.id, category, params.name)
  } else {
    board.toggleCrossFilter(category, params.name)
  }
}

/** 当前生效维度：下钻栈非空时是末层字段（useWidgetData 合并后 data 的真实 category） */
const drillStack = computed(() => board.drillStates[props.widget.id] ?? [])

function drillTo(index: number): void {
  // 面包屑跳层：裁掉目标层之后的所有层（点击首层 = 全部回退）
  const overflow = drillStack.value.length - index
  if (overflow > 0) board.drillUp(props.widget.id, overflow)
}

/** 当前生效维度：原始 category，下钻后是末层字段 */
const effectiveCategory = computed(() => {
  const stack = board.drillStates[props.widget.id] ?? []
  return stack.length ? stack[stack.length - 1]!.field : (props.widget.bind.category ?? '')
})

function render(): void {
  // KeepAlive 失活后 chart 已在 onDeactivated 里 dispose：此时 data watch（防抖
  // 刷新仍会把 data 引用换新）触发 render 会在已释放实例上 setOption，动画尾帧
  // 访问已释放的 clip 报 zrender startTime TypeError（2026-12-09 真机三处复现）。
  if (!el.value || !el.value.isConnected || !data.value || data.value.rows.length === 0) return
  // 容器尚未完成布局（隐藏页/首次挂载）时 init 只能量到 0 宽高：交给 ResizeObserver
  // 等真实尺寸再建图，避免 ECharts 反复告警「Can't get DOM width or height」
  if (!el.value.clientWidth || !el.value.clientHeight) return
  const echarts = useEcharts()
  if (!chart) {
    chart = echarts.init(el.value)
    chart.on('click', onChartClick)
    lastShape = ''
  }
  const theme = readBoardTheme()
  const widget = withPaletteFallback(props.widget)
  const option = chartOption(widget, data.value, props.widget.chartKind ?? 'line', theme)
  const shape = shapeSignature(widget, theme)
  if (shape !== lastShape) {
    // 形态/绑定/配色变了：整图重建，避免旧系列与旧坐标轴残留
    chart.setOption(option, true)
    lastShape = shape
    return
  }
  // 仅数据变化（定时刷新/板级筛选/下钻）：合并更新系列，保留缩放、图例选择等交互状态
  chart.setOption(option, { notMerge: false, replaceMerge: ['series'] })
}

/**
 * 图表形态签名：形态 / 绑定 / 样式 / 板级调色板 / 主题色任一变化就整图重建。
 * 只有「数据本身」变化时签名不变，走 setOption 合并（避免整图重建 + 动画重播）。
 */
function shapeSignature(w: BoardWidget, theme: BoardTheme): string {
  return [
    w.chartKind ?? 'line',
    JSON.stringify(w.bind),
    JSON.stringify(w.style),
    board.draft?.layout.defaults?.palette ?? '',
    theme.text
  ].join('|')
}

/** 上一次整图重建时的形态签名（'' = 需要重建） */
let lastShape = ''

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
  if (now === lastTheme) return
  lastTheme = now
  // 主题色进了形态签名：render 内部会自动判定为「形态变化」走整图重建换色
  if (chart && data.value) render()
}, 500)

/** 尺寸跟随：首次拿到真实宽高时补建图（render 遇 0 尺寸会早退），之后只 resize */
function watchSize(): void {
  if (observer || !el.value) return
  observer = new ResizeObserver(() => {
    if (!chart) render()
    else chart.resize()
  })
  observer.observe(el.value)
}

onMounted(() => {
  render()
  watchSize()
})

// KeepAlive 失活：容器已离开文档（display:none 且不参与布局），echarts 继续跑
// 动画帧既无意义又会撞上「DOM 宽高 0」+ 尾帧竞态。彻底释放，激活时按需重建。
onDeactivated(() => disposeChart())
onActivated(() => {
  lastTheme = document.documentElement.getAttribute('data-theme') ?? ''
  render()
  // disposeChart 已断开旧 observer：激活后重新挂上，网格缩放/窗口 resize 才跟得上
  watchSize()
})

onBeforeUnmount(() => {
  // interval 不随 KeepAlive 缓存保留也无意义：实例卸载必须清掉，否则每张卡留一个 500ms 轮询
  window.clearInterval(themeTimer)
  disposeChart()
})
</script>

<template>
  <div class="flex h-full w-full flex-col px-2 pb-1">
    <div v-if="!props.hideTitle" class="truncate px-2 pt-1 text-xs font-medium" style="color: var(--text-secondary)">
      {{ widget.title }}
    </div>
    <!-- 下钻面包屑：根层级（原始维度）→ 各下钻层，点击回退到该层 -->
    <div v-if="drillStack.length" class="drill-crumbs flex flex-none items-center gap-1 overflow-hidden px-2 pt-0.5 text-[11px]">
      <button class="drill-crumb" :title="widget.bind.category" @click="drillTo(0)">{{ widget.bind.category || $t('board.drillRoot') }}</button>
      <template v-for="(level, i) in drillStack" :key="`${level.field}:${i}`">
        <span style="color: var(--text-tertiary, var(--text-secondary))">›</span>
        <button v-if="i < drillStack.length - 1" class="drill-crumb" :title="`${level.field}=${level.value}`" @click="drillTo(i + 1)">{{ level.value }}</button>
        <span v-else class="drill-crumb is-current" :title="`${level.field}=${level.value}`">{{ level.value }}</span>
      </template>
      <UiIconButton icon="times" size="sm" class="flex-none" :title="$t('board.drillReset')" @click="board.clearDrill(props.widget.id)" />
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

<style scoped>
.drill-crumb {
  max-width: 96px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-secondary);
  cursor: pointer;
  background: none;
  border: none;
  padding: 0;
  font-size: 11px;
}
.drill-crumb:hover {
  color: var(--text-primary);
  text-decoration: underline;
}
.drill-crumb.is-current {
  color: var(--text-primary);
  font-weight: 600;
  cursor: default;
}
.drill-crumb.is-current:hover {
  text-decoration: none;
}
</style>
