<script setup lang="ts">
/**
 * KPI 指标卡：大数字 + 单位 + 阈值染色（warn 黄 / danger 红）。
 */
import { computed, toRef } from 'vue'
import type { BoardWidget } from '@shared/types'
import { useWidgetData } from './useWidgetData'
import { kpiValue } from './echartsAdapter'
import { formatMetric } from '@shared/board-format'
import UiLoading from '@/ui/UiLoading.vue'

const props = defineProps<{ widget: BoardWidget; refreshKey: number; hideTitle?: boolean }>()
const widget = toRef(props, 'widget')
const { data, loading, error } = useWidgetData(widget, toRef(props, 'refreshKey'))

const kpi = computed(() => (data.value ? kpiValue(data.value) : { text: '—', raw: null }))

const display = computed(() => {
  if (kpi.value.raw === null) return kpi.value.text
  return formatMetric(kpi.value.raw, props.widget.style)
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
</script>

<template>
  <div class="board-kpi flex h-full w-full flex-col justify-center px-4 py-2" :class="tone">
    <div v-if="!props.hideTitle" class="truncate text-xs font-medium" style="color: var(--text-secondary)">{{ widget.title }}</div>
    <div v-if="loading" class="mt-1"><UiLoading :size="16" /></div>
    <div v-else-if="error" class="mt-1 text-xs" style="color: var(--state-danger)">{{ error }}</div>
    <div v-else class="mt-1 flex items-baseline gap-1">
      <span class="kpi-value truncate font-bold tabular-nums">{{ display }}</span>
      <span v-if="widget.style.unit" class="kpi-unit text-xs font-medium">{{ widget.style.unit }}</span>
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
</style>
