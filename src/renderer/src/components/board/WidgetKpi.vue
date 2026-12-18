<script setup lang="ts">
/**
 * KPI 指标卡：大数字 + 单位 + 阈值染色（warn 黄 / danger 红）+ 时间对比徽标（环比/同比）。
 * 对比基于结果行序（相邻两期 / 同月首期），样式里配 style.compare 才启用。
 */
import { computed, toRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { BoardWidget } from '@shared/types'
import { compareKpi } from '@shared/board-data'
import { useWidgetData } from './useWidgetData'
import { kpiValue } from './echartsAdapter'
import { formatMetric } from '@shared/board-format'
import UiLoading from '@/ui/UiLoading.vue'

const { t } = useI18n()

const props = defineProps<{ widget: BoardWidget; refreshKey: number; hideTitle?: boolean }>()
const emit = defineEmits<{ emptyChange: [empty: boolean] }>()
const widget = toRef(props, 'widget')
const { data, loading, error, isEmpty } = useWidgetData(widget, toRef(props, 'refreshKey'))
watch(isEmpty, (v) => emit('emptyChange', v), { immediate: true })

const kpi = computed(() => (data.value ? kpiValue(data.value) : { text: '—', raw: null }))

const display = computed(() => {
  if (kpi.value.raw === null) return kpi.value.text
  return formatMetric(kpi.value.raw, props.widget.style)
})

/** 时间对比（style.compare 配了才算；数据无时间维度/行数不足 → null 不显示） */
const compare = computed(() => {
  const mode = props.widget.style.compare
  if (!mode || !data.value) return null
  return compareKpi(data.value, mode)
})

const compareText = computed(() => {
  if (!compare.value) return ''
  if (compare.value.ratio === null) return '—'
  const pct = Math.round(Math.abs(compare.value.ratio) * 100)
  const sign = compare.value.ratio > 0 ? '+' : compare.value.ratio < 0 ? '-' : ''
  return `${sign}${pct}%`
})

const compareTone = computed(() =>
  compare.value?.ratio === null ? '' : (compare.value?.ratio ?? 0) > 0 ? 'is-up' : (compare.value?.ratio ?? 0) < 0 ? 'is-down' : ''
)

/** 对比涨跌颜色反转（style.compareInverted：绿跌红涨口径） */
const compareInverted = computed(() => props.widget.style.compareInverted ?? false)

/** 涨跌箭头（↑/↓/—），配合颜色语义一眼读方向 */
const compareArrow = computed(() => {
  if (!compare.value || compare.value.ratio === null) return '—'
  return compare.value.ratio > 0 ? '↑' : compare.value.ratio < 0 ? '↓' : '—'
})

/** 目标达成率：widget.target 配了才启用；显示「实际 / 目标 + 达成 %」 */
const targetInfo = computed(() => {
  const target = props.widget.target
  const raw = kpi.value.raw
  if (!target || target <= 0 || raw === null) return null
  const pct = Math.min(9.99, raw / target)
  return { target, pct, text: formatMetric(pct, { percent: true, decimals: 1 }) }
})

/** 副指标行（items 配置了 field 才取数展示；复用同一结果集按列名取行值） */
const miniItems = computed(() => {
  const items = (props.widget.items ?? []).filter((it) => it.label && it.field)
  if (!items.length || !data.value?.rows.length) return []
  const row = data.value.rows[0]!
  return items.map((it) => ({
    label: it.label,
    text: formatMetric(Number(String(row[it.field!] ?? 0).replace(/[,\s￥$€£%]/g, '')) || 0, props.widget.style),
    unit: it.unit ?? ''
  }))
})

/** 阈值语义：绑定单值占比（0~1）时超限染色；未配阈值或值>1 视为普通数值 */
const tone = computed(() => {
  const raw = kpi.value.raw
  const { warn, danger } = props.widget.style.threshold ?? {}
  if (raw === null || (warn === undefined && danger === undefined)) return ''
  if (danger !== undefined && raw >= danger) return 'is-danger'
  if (warn !== undefined && raw >= warn) return 'is-warn'
  return ''
})

/** 主数值字号/颜色（style.valueSize / valueColor；未配走原 clamp 与主题色） */
const valueStyle = computed(() => {
  const s = props.widget.style
  const style: Record<string, string> = {}
  if (s.valueSize && s.valueSize > 0) style.fontSize = `${s.valueSize}px`
  // 阈值配色优先于自定义色：红黄是语义信号，不能被一次调色盖掉
  if (s.valueColor && !tone.value) style.color = s.valueColor
  return style
})

/** 辅助行字号（对比/目标/迷你指标；缺省 11px） */
const auxStyle = computed(() =>
  props.widget.style.labelSize && props.widget.style.labelSize > 0
    ? { fontSize: `${props.widget.style.labelSize}px` }
    : {}
)
</script>

<template>
  <div class="board-kpi flex h-full w-full flex-col justify-center px-4 py-2" :class="tone">
    <div v-if="!props.hideTitle" class="truncate text-xs font-medium" style="color: var(--text-secondary)">{{ widget.title }}</div>
    <div v-if="loading" class="mt-1"><UiLoading :size="16" /></div>
    <div v-else-if="error" class="mt-1 text-xs" style="color: var(--state-danger)">{{ error }}</div>
    <div v-else class="mt-1 flex items-baseline gap-1">
      <span class="kpi-value truncate font-bold tabular-nums" :style="valueStyle">{{ display }}</span>
      <span v-if="widget.style.unit" class="kpi-unit text-xs font-medium">{{ widget.style.unit }}</span>
    </div>
    <div v-if="compare && !loading && !error" class="kpi-compare mt-0.5 flex items-center gap-1 text-[11px]" :style="auxStyle">
      <span class="kpi-compare-badge font-semibold" :class="compareInverted ? (compareTone === 'is-up' ? 'is-down' : compareTone === 'is-down' ? 'is-up' : '') : compareTone">
        {{ compareArrow }} {{ compareText }}
      </span>
      <span class="truncate" style="color: var(--text-secondary)">{{ widget.style.compare === 'yoy' ? '同比' : '环比' }}</span>
    </div>
    <!-- 目标达成率：实际/目标 + 达成 % -->
    <div v-if="targetInfo && !loading && !error" class="kpi-target mt-0.5 flex items-center gap-1 text-[11px]" :style="auxStyle">
      <span style="color: var(--text-secondary)">{{ t('board.targetOf', { target: formatMetric(targetInfo.target, props.widget.style) }) }}</span>
      <span class="kpi-target-pct font-semibold">{{ targetInfo.text }}</span>
    </div>
    <!-- 副指标行：主数下方一排 label+值 小字 -->
    <div v-if="miniItems.length && !loading && !error" class="kpi-minis mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px]" :style="auxStyle">
      <span v-for="it in miniItems" :key="it.label" class="kpi-mini inline-flex items-baseline gap-0.5">
        <span style="color: var(--text-tertiary, var(--text-secondary))">{{ it.label }}</span>
        <span class="font-semibold tabular-nums" style="color: var(--text-secondary)">{{ it.text }}{{ it.unit }}</span>
      </span>
    </div>
  </div>
</template>

<style scoped>
.kpi-value {
  font-size: clamp(1.6rem, 3vw, 2.2rem);
  line-height: 1.1;
  color: var(--text-primary);
}
.kpi-unit {
  color: var(--text-secondary);
}
.is-warn .kpi-value {
  color: var(--state-warning);
}
.is-danger .kpi-value {
  color: var(--state-danger);
}
.kpi-compare-badge.is-up {
  color: var(--state-success);
}
.kpi-compare-badge.is-down {
  color: var(--state-danger);
}
.kpi-compare-badge:not(.is-up):not(.is-down) {
  color: var(--text-secondary);
}
.kpi-target-pct {
  color: var(--text-primary);
}
.kpi-mini {
  white-space: nowrap;
}
</style>
