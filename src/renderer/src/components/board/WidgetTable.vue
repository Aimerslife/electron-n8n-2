<script setup lang="ts">
/**
 * 表格卡：聚合/明细结果进 PrimeVue DataTable。
 * 分页（10/20/50）+ 卡内全局搜索 + 条件格式（数值 ≥ 阈值染黄/红，语义同 KPI）。
 * 全局搜索在前端 computed 预过滤（不依赖 PrimeVue filters API，版本兼容性稳）。
 */
import { computed, ref, toRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { BoardWidget } from '@shared/types'
import { useWidgetData } from './useWidgetData'
import { formatCell } from '@shared/board-format'
import { inferColumnTypes } from '@shared/column-type'
import DataTable from 'primevue/datatable'
import Column from 'primevue/column'
import UiLoading from '@/ui/UiLoading.vue'
import UiInput from '@/ui/UiInput.vue'

const props = defineProps<{ widget: BoardWidget; refreshKey: number; hideTitle?: boolean }>()
const emit = defineEmits<{ emptyChange: [empty: boolean] }>()
const widget = toRef(props, 'widget')
const { t } = useI18n()
const { data, loading, error, isEmpty } = useWidgetData(widget, toRef(props, 'refreshKey'))
watch(isEmpty, (v) => emit('emptyChange', v), { immediate: true })

const columns = computed(() => data.value?.columns ?? [])
const rows = computed(() => data.value?.rows ?? [])

/* —— CSV 导出：把当前过滤后的行集落成文件（编辑/展示态通用，浏览器下载语义） —— */
function csvEscape(v: unknown): string {
  const s = String(v ?? '')
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}
function exportCsv(): void {
  const lines = [columns.value.map(csvEscape).join(',')]
  for (const row of filteredRows.value) {
    lines.push(columns.value.map((c) => csvEscape(row[c])).join(','))
  }
  // \uFEFF BOM：Excel 打开 UTF-8 中文不乱码
  const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `${props.widget.title || 'table'}.csv`
  a.click()
  URL.revokeObjectURL(url)
}

/* —— 卡内搜索：对全部列做包含匹配 —— */
const search = ref('')
const filteredRows = computed(() => {
  const q = search.value.trim().toLowerCase()
  if (!q) return rows.value
  return rows.value.filter((r) => columns.value.some((c) => String(r[c] ?? '').toLowerCase().includes(q)))
})

/* —— 条件格式：数值单元格超阈值染色（warn 黄 / danger 红） —— */
const threshold = computed(() => props.widget.style.threshold)
function cellTone(v: unknown): string {
  const th = threshold.value
  if (!th || (th.warn === undefined && th.danger === undefined)) return ''
  const n = typeof v === 'number' ? v : Number(v)
  if (!Number.isFinite(n)) return ''
  if (th.danger !== undefined && n >= th.danger) return 'is-danger'
  if (th.warn !== undefined && n >= th.warn) return 'is-warn'
  return ''
}

/** 日期列判定：列名含 date/time/日期/时间，或样例值能被 Date 解析且含分隔符 */
function isDateColumn(col: string): boolean {
  const name = col.toLowerCase()
  if (/date|time|日期|时间/.test(name)) return true
  const sample = String(rows.value[0]?.[col] ?? '')
  return /\d{4}[-/]\d{1,2}/.test(sample) && !Number.isNaN(new Date(sample).getTime())
}

/* —— 列类型徽标（复用预览页 inferColumnTypes，同源口径） —— */
const columnTypes = computed(() => inferColumnTypes(columns.value, rows.value))
const TYPE_I18N: Record<string, string> = {
  numeric: 'board.colNum',
  temporal: 'board.colDate',
  boolean: 'board.colBool',
  text: 'board.colText'
}
function typeTag(col: string): string {
  return t(TYPE_I18N[columnTypes.value[col] ?? 'text'] ?? '')
}
function isNumericType(col: string): boolean {
  return columnTypes.value[col] === 'numeric'
}

/** 表格排版（style.table*）：以 CSS 变量下发给 :deep 规则，未配时各变量回落原值 */
const tableVars = computed(() => {
  const s = props.widget.style
  const vars: Record<string, string> = {}
  if (s.tableHeaderSize && s.tableHeaderSize > 0) vars['--tbl-head-size'] = `${s.tableHeaderSize}px`
  if (s.tableHeaderColor) vars['--tbl-head-color'] = s.tableHeaderColor
  if (s.tableHeaderBg) vars['--tbl-head-bg'] = s.tableHeaderBg
  if (s.tableCellSize && s.tableCellSize > 0) vars['--tbl-cell-size'] = `${s.tableCellSize}px`
  if (s.tableDensity) {
    vars['--tbl-cell-pad'] = s.tableDensity === 'compact' ? '2px 6px' : s.tableDensity === 'relaxed' ? '10px 12px' : '6px 8px'
  }
  if (s.tableZebra) vars['--tbl-zebra-bg'] = 'var(--surface-chip)'
  return vars
})
</script>

<template>
  <div class="flex h-full w-full flex-col px-2 pb-1">
    <div v-if="!props.hideTitle" class="flex items-center gap-2 px-2 pt-1">
      <span class="min-w-0 flex-1 truncate text-xs font-medium" style="color: var(--text-secondary)">{{ widget.title }}</span>
      <button
        v-if="rows.length"
        class="flex-none rounded px-1 py-0.5 text-[11px]"
        style="color: var(--text-secondary)"
        :title="$t('board.exportCsv')"
        @click="exportCsv"
      >
        CSV ↓
      </button>
      <UiInput
        v-if="rows.length > 8"
        v-model="search"
        class="w-28 flex-none"
        :placeholder="$t('board.tableSearch')"
        size="sm"
      />
    </div>
    <div v-if="loading && !data" class="flex flex-1 items-center justify-center"><UiLoading :size="18" /></div>
    <div v-else-if="error" class="flex flex-1 items-center justify-center px-3 text-center text-xs" style="color: var(--state-danger)">
      {{ error }}
    </div>
    <div v-else-if="rows.length === 0" class="flex flex-1 items-center justify-center text-xs" style="color: var(--text-tertiary, var(--text-secondary))">
      {{ $t('board.noData') }}
    </div>
    <DataTable
      v-else
      :value="filteredRows"
      size="small"
      scrollable
      scroll-height="100%"
      resizable-columns
      column-resize-mode="fit"
      class="board-table min-h-0 flex-1"
      :style="tableVars"
      :pt="{ root: { style: { height: '100%' } } }"
      :paginator="filteredRows.length > 10"
      :rows="10"
      :rows-per-page-options="[10, 20, 50]"
      :paginator-template="'RowsPerPageDropdown FirstPageLink PrevPageLink PageLinks NextPageLink LastPageLink'"
      data-pc-section="root"
    >
      <Column v-for="col in columns" :key="col" :field="col" sortable :class="isNumericType(col) ? 'text-right' : ''">
        <template #header>
          <div class="flex min-w-0 items-center gap-1">
            <span class="min-w-0 truncate" :title="col">{{ col }}</span>
            <span class="board-col-tag flex-none">{{ typeTag(col) }}</span>
          </div>
        </template>
        <template #body="{ data: row }">
          <span class="tabular-nums" :class="cellTone(row[col])">{{ formatCell(row[col], props.widget.style, isDateColumn(col)) }}</span>
        </template>
      </Column>
    </DataTable>
  </div>
</template>

<style scoped>
.board-table :deep(.p-datatable-table-container) {
  height: 100%;
}
/* sticky 表头必须有不透明底：scrollable 模式下表头浮在行集上方，
   透明背景会让滚动行从表头文字下穿过（视觉上「移动数据重叠」） */
.board-table :deep(.p-datatable-thead > tr > th),
.board-table :deep(.p-datatable-header-cell) {
  background: var(--tbl-head-bg, var(--surface-panel));
  border-bottom: 1px solid var(--border-default);
}
/* 列类型徽标：小描边 chip，跟数据源预览同语义 */
.board-col-tag {
  font-size: 10px;
  line-height: 1;
  padding: 2px 4px;
  border-radius: 4px;
  border: 1px solid var(--border-default);
  color: var(--text-tertiary, var(--text-secondary));
  font-weight: 500;
  white-space: nowrap;
}
/* 表头收缩链路：列名 truncate 生效 + 徽标/排序图标不换行 */
.board-table :deep(.p-datatable-thead th) {
  overflow: hidden;
}
.board-table :deep(.p-datatable-column-header-content) {
  min-width: 0;
  overflow: hidden;
}
.board-table :deep(.p-datatable-thead .p-datatable-sort-icon) {
  flex: none;
}
/* 可调列宽的拖拽把手可见性 */
.board-table :deep(.p-datatable-column-resizer) {
  display: block;
}
/* 特异度必须压过 PrimeVue 的 .p-datatable-sm .p-datatable-tbody > tr > td（0,2,3）：
   主题是运行时注入、源码顺序在我之后，权重相同就会被压回去（实测字号/行高密度失效）。
   .board-table 与 .p-datatable 都挂在根元素上，多加一个类即可稳赢（0,3,3）。 */
.board-table.p-datatable :deep(.p-datatable-thead > tr > th) {
  font-size: var(--tbl-head-size, 11px);
  color: var(--tbl-head-color, var(--text-secondary));
  white-space: nowrap;
}
.board-table.p-datatable :deep(.p-datatable-tbody > tr > td) {
  font-size: var(--tbl-cell-size, 12px);
  padding: var(--tbl-cell-pad, 6px 8px);
  white-space: nowrap;
  max-width: 260px;
  overflow: hidden;
  text-overflow: ellipsis;
}
/* 斑马纹：只染偶数行（表头与首行不动，避免与 hover 高亮打架） */
.board-table :deep(.p-datatable-tbody > tr:nth-child(even)) {
  background: var(--tbl-zebra-bg, transparent);
}
/* 分页器紧凑化（卡片内空间有限） */
.board-table :deep(.p-paginator) {
  padding: 2px 4px;
  gap: 2px;
  font-size: 11px;
}
.board-table :deep(.p-paginator-page),
.board-table :deep(.p-paginator-first),
.board-table :deep(.p-paginator-prev),
.board-table :deep(.p-paginator-next),
.board-table :deep(.p-paginator-last) {
  min-width: 20px;
  height: 20px;
  font-size: 11px;
}
/* 条件格式染色 */
.is-warn {
  color: var(--state-warning);
  font-weight: 600;
}
.is-danger {
  color: var(--state-danger);
  font-weight: 600;
}
</style>
