<script setup lang="ts">
/**
 * 多指标卡（kpiGrid）：一卡 2~6 个 mini KPI 网格排布。
 * 每项 = label + 聚合值（items[].field 取列聚合；无 field 时依次取结果列）。
 */
import { computed, toRef, watch } from 'vue'
import type { BoardWidget } from '@shared/types'
import { useWidgetData } from './useWidgetData'
import UiLoading from '@/ui/UiLoading.vue'

const props = defineProps<{ widget: BoardWidget; refreshKey: number }>()
const emit = defineEmits<{ emptyChange: [empty: boolean] }>()
const widget = toRef(props, 'widget')
const { data, loading, error, isEmpty } = useWidgetData(widget, toRef(props, 'refreshKey'))
watch(isEmpty, (v) => emit('emptyChange', v), { immediate: true })

function toNum(value: unknown): number | null {
  const parsed = Number(String(value ?? '').replace(/[,\s￥$€£%]/g, ''))
  return Number.isFinite(parsed) ? parsed : null
}

/** 聚合行集：单行直取；多行按 sum 聚合（kpiGrid 的默认口径） */
function aggregate(field: string | undefined, index: number): { text: string; num: number | null } {
  const rows = data.value?.rows ?? []
  if (!rows.length) return { text: '—', num: null }
  const columns = (data.value?.columns ?? []).filter((c) => c !== '__index')
  const key = field ?? columns[index] ?? columns[0]
  if (!key) return { text: '—', num: null }
  if (rows.length === 1) {
    const n = toNum(rows[0]![key])
    return n !== null ? { text: n.toLocaleString(), num: n } : { text: String(rows[0]![key] ?? '—'), num: null }
  }
  let sum = 0
  let numeric = true
  for (const row of rows) {
    const n = toNum(row[key])
    if (n === null) { numeric = false; break }
    sum += n
  }
  return numeric ? { text: sum.toLocaleString(), num: sum } : { text: `(${rows.length} 行)`, num: null }
}

const cells = computed(() => {
  const items = props.widget.items ?? []
  if (!items.length) return []
  return items.map((item, i) => {
    const agg = aggregate(item.field, i)
    const decimals = props.widget.style.decimals ?? 0
    return {
      label: item.label,
      unit: item.unit ?? '',
      text: agg.num !== null ? agg.num.toLocaleString(undefined, { maximumFractionDigits: decimals }) : agg.text
    }
  })
})

/** 网格列数按项数自适应（2~6 项） */
const cols = computed(() => {
  const n = cells.value.length
  if (n <= 2) return 2
  if (n <= 4) return 2
  return 3
})

/** 字号/颜色（style.valueSize / valueColor / labelSize）：未配走原有 text-base / text-[10px] */
const gridValueStyle = computed(() => {
  const s = props.widget.style
  const style: Record<string, string> = {}
  if (s.valueSize && s.valueSize > 0) style.fontSize = `${s.valueSize}px`
  if (s.valueColor) style.color = s.valueColor
  return style
})
const gridLabelStyle = computed(() => {
  const s = props.widget.style
  const style: Record<string, string> = {}
  if (s.labelSize && s.labelSize > 0) style.fontSize = `${s.labelSize}px`
  return style
})
</script>

<template>
  <div class="h-full w-full overflow-hidden px-3 py-2">
    <div v-if="loading && !data" class="flex h-full items-center justify-center"><UiLoading :size="16" /></div>
    <div v-else-if="error" class="flex h-full items-center justify-center px-2 text-center text-xs" style="color: var(--state-danger)">{{ error }}</div>
    <div
      v-else
      class="grid h-full gap-2"
      :style="{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }"
    >
      <div
        v-for="(cell, i) in cells"
        :key="i"
        class="flex min-w-0 flex-col justify-center gap-0.5 rounded-md px-2 py-1"
        style="background: var(--surface-chip)"
      >
        <div class="truncate text-[10px]" :style="{ color: 'var(--text-secondary)', ...gridLabelStyle }">{{ cell.label }}</div>
        <div class="flex items-baseline gap-0.5">
          <span class="truncate text-base font-bold tabular-nums" :style="{ color: 'var(--text-primary)', ...gridValueStyle }">{{ cell.text }}</span>
          <span v-if="cell.unit" class="shrink-0 text-[10px]" :style="gridLabelStyle" style="color: var(--text-secondary)">{{ cell.unit }}</span>
        </div>
      </div>
    </div>
  </div>
</template>
