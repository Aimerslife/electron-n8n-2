<script setup lang="ts">
/**
 * 进度卡：聚合值 / 目标值，条形或环形（donut>0），阈值色沿用 KPI 语义。
 */
import { computed, toRef, watch } from 'vue'
import type { BoardWidget } from '@shared/types'
import { useWidgetData } from './useWidgetData'
import { kpiValue } from './echartsAdapter'
import UiLoading from '@/ui/UiLoading.vue'

const props = defineProps<{ widget: BoardWidget; refreshKey: number }>()
const emit = defineEmits<{ emptyChange: [empty: boolean] }>()
const widget = toRef(props, 'widget')
const { data, loading, error, isEmpty } = useWidgetData(widget, toRef(props, 'refreshKey'))
watch(isEmpty, (v) => emit('emptyChange', v), { immediate: true })

const kpi = computed(() => (data.value ? kpiValue(data.value) : { text: '—', raw: null as number | null }))
const target = computed(() => (props.widget.target && props.widget.target > 0 ? props.widget.target : 100))
const pct = computed(() => {
  const raw = kpi.value.raw
  if (raw === null) return 0
  return Math.max(0, Math.min(100, (raw / target.value) * 100))
})
const pctText = computed(() => `${pct.value.toFixed(props.widget.style.decimals ?? 0)}%`)

const tone = computed(() => {
  const { warn, danger } = props.widget.style.threshold ?? {}
  if (warn === undefined && danger === undefined) return 'var(--surface-inverse)'
  if (danger !== undefined && pct.value >= danger) return 'var(--state-danger)'
  if (warn !== undefined && pct.value >= warn) return 'var(--state-warning)'
  return 'var(--state-success)'
})
const donut = computed(() => Boolean(props.widget.style.donut))
</script>

<template>
  <div class="flex h-full w-full flex-col items-center justify-center px-4 py-2">
    <div v-if="loading" class="mb-1"><UiLoading :size="16" /></div>
    <div v-else-if="error" class="text-xs" style="color: var(--state-danger)">{{ error }}</div>
    <template v-else>
      <!-- 环形进度 -->
      <svg v-if="donut" viewBox="0 0 84 84" class="h-auto w-[min(70%,140px)]">
        <circle cx="42" cy="42" r="34" fill="none" stroke="var(--border-default)" stroke-width="9" />
        <circle
          cx="42" cy="42" r="34" fill="none"
          :stroke="tone" stroke-width="9" stroke-linecap="round"
          :stroke-dasharray="`${(pct / 100) * 2 * Math.PI * 34} ${2 * Math.PI * 34}`"
          transform="rotate(-90 42 42)"
        />
        <text x="42" y="46" text-anchor="middle" :fill="tone" font-size="15" font-weight="700">{{ pctText }}</text>
      </svg>
      <!-- 条形进度 -->
      <template v-else>
        <div class="mb-1.5 flex w-full items-baseline justify-between">
          <span class="truncate text-xs font-medium" style="color: var(--text-secondary)">{{ widget.title }}</span>
          <span class="text-sm font-bold tabular-nums" :style="{ color: tone }">{{ pctText }}</span>
        </div>
        <div class="h-2 w-full overflow-hidden rounded-full" style="background: var(--border-default)">
          <div class="h-full rounded-full transition-[width] duration-500" :style="{ width: `${pct}%`, background: tone }" />
        </div>
        <div class="mt-1 w-full text-right text-[10px] tabular-nums" style="color: var(--text-tertiary, var(--text-secondary))">
          {{ kpi.text }} / {{ target.toLocaleString() }}{{ widget.style.unit ? ` ${widget.style.unit}` : '' }}
        </div>
      </template>
    </template>
  </div>
</template>
