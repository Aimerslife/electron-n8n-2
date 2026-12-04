<script setup lang="ts">
/**
 * 表格弹窗：把一段输出里的数组摊平成表格放大看。
 *
 * 起因是「小面板里塞不下表格」：日志详情、上游数据面板都只有 300px 左右的高度，
 * 几十行数据只能在树里翻。这里提供统一的「点一下 → 弹窗 → 大表格」通路：
 *  - 数据源自动推导：输出本身是数组，或对象里的数组字段（多个时可切换）
 *  - 列 = 各行的键并集，行与行字段不齐也不丢列
 *  - 单元格里的对象/数组折成紧凑 JSON，点击行展开该条完整数据
 *
 * 推导规则集中在 `lib/table-view.ts`，与项目输出面板的表格视图保持一致。
 */
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import DataTable from 'primevue/datatable'
import Column from 'primevue/column'
import JsonTree from './JsonTree.vue'
import UiBadge from '@/ui/UiBadge.vue'
import UiButton from '@/ui/UiButton.vue'
import UiDialog from '@/ui/UiDialog.vue'
import UiEmpty from '@/ui/UiEmpty.vue'
import UiIcon from '@/ui/UiIcon.vue'
import UiSelect from '@/ui/UiSelect.vue'
import {
  TABLE_ROW_LIMIT,
  cellText,
  collectTableSources,
  columnsOf,
  rowHasNested
} from '@/lib/table-view'
import { unwrapJsonForDisplay } from '@/lib/preview'

const props = withDefaults(
  defineProps<{
    open: boolean
    data: unknown
    /** 弹窗标题；不传用通用文案 */
    title?: string
  }>(),
  { title: '' }
)

const emit = defineEmits<{ close: [] }>()

const { t } = useI18n()

const activeIndex = ref(0)
/** 展开查看完整数据的行：DataTable 按行对象匹配（内部深比较），这里存对象 */
const expandedRows = ref<Array<Record<string, unknown>>>([])

// 入口先解包：JSON 文本串（含日志治理的「层级过深」预览串）还原成对象，
// 单元格与行展开树里才不会出现 {"a":1} 一类的转义文本
const sources = computed(() => collectTableSources(unwrapJsonForDisplay(props.data)))
const active = computed(() => sources.value[activeIndex.value] ?? sources.value[0] ?? null)
const rows = computed(() => active.value?.rows ?? [])
const columns = computed(() => columnsOf(rows.value))
const trimmed = computed(() => (active.value ? active.value.total > active.value.rows.length : false))

const sourceOptions = computed(() =>
  sources.value.map((source, index) => ({ value: String(index), label: source.path }))
)

// 每次打开都回到第一段数组，避免上次切换的数据源对不上这次的内容
watch(
  () => props.open,
  (open) => {
    if (!open) return
    activeIndex.value = 0
    expandedRows.value = []
  }
)

function isExpanded(row: Record<string, unknown>): boolean {
  return expandedRows.value.includes(row)
}

/** 点整行切换展开：DataTable 没有「整行点击切换」，自己维护扩展行集合（同项目输出面板） */
function toggleRow(event: { data: Record<string, unknown> }): void {
  expandedRows.value = isExpanded(event.data) ? [] : [event.data]
}
</script>

<template>
  <UiDialog
    :open="open"
    :title="title || t('common.jsonTable.title')"
    :description="t('common.jsonTable.desc')"
    :width="880"
    class="max-w-[calc(100vw-48px)]"
    @close="emit('close')"
  >
    <div v-if="rows.length" class="flex flex-col gap-[8px]">
      <div class="flex flex-wrap items-center gap-[var(--pad-chip)]">
        <UiSelect
          v-if="sources.length > 1"
          class="w-[240px]"
          size="sm"
          :model-value="String(activeIndex)"
          :options="sourceOptions"
          @update:model-value="(v: string) => (activeIndex = Number(v))"
        />
        <UiBadge size="sm" tone="neutral">
          {{ t('common.jsonTable.rowCount', { count: active?.total ?? 0 }) }}
        </UiBadge>
        <UiBadge size="sm" tone="neutral">
          {{ t('common.jsonTable.colCount', { count: columns.length }) }}
        </UiBadge>
        <span v-if="trimmed" class="text-[11px] text-3">
          {{ t('common.jsonTable.trimmed', { shown: rows.length, limit: TABLE_ROW_LIMIT }) }}
        </span>
        <span class="flex-1" />
        <span
          class="min-w-0 max-w-[280px] truncate font-[var(--font-mono)] text-[11px] text-3"
          :title="active?.path"
        >
          {{ active?.path }}
        </span>
      </div>

      <div class="overflow-hidden border border-hairline rounded-[var(--r-card)]">
        <DataTable
          :value="rows"
          :expanded-rows="expandedRows"
          size="small"
          scrollable
          scroll-height="56vh"
          class="!border-0 [&_.p-datatable-header-cell]:!border-b [&_.p-datatable-header-cell]:!border-hairline [&_.p-datatable-header-cell]:!bg-subtle [&_.p-datatable-header-cell]:!px-[var(--pad-panel-sm)] [&_.p-datatable-header-cell]:!py-[7px] [&_.p-datatable-header-cell]:!text-left [&_.p-datatable-header-cell]:!text-[11px] [&_.p-datatable-header-cell]:!font-600 [&_.p-datatable-header-cell]:!text-[var(--text-secondary)] [&_.p-datatable-tbody>tr]:cursor-pointer [&_.p-datatable-tbody>tr:hover]:!bg-subtle [&_.p-datatable-tbody>tr>td]:!border-b [&_.p-datatable-tbody>tr>td]:!border-hairline [&_.p-datatable-tbody>tr>td]:!px-[var(--pad-panel-sm)] [&_.p-datatable-tbody>tr>td]:!py-[7px] [&_.p-datatable-tbody>tr>td]:!text-[11px] [&_.p-datatable-tbody>tr>td]:!text-[var(--text-secondary)] [&_.p-datatable-row-expansion>td]:!p-0"
          @row-click="toggleRow"
        >
          <Column
            v-for="column in columns"
            :key="column"
            :field="column"
            :header="column"
            :style="{ maxWidth: '360px' }"
          >
            <template #body="{ data }">
              <span
                class="block min-w-[96px] max-w-[340px] overflow-hidden line-clamp-3 break-all"
                :class="data[column] !== null && typeof data[column] === 'object' && 'font-[var(--font-mono)] text-3'"
                :title="cellText(data[column])"
              >
                <UiIcon
                  v-if="column === columns[0] && rowHasNested(data)"
                  :name="isExpanded(data) ? 'chevron-down' : 'chevron-right'"
                  class="mr-[4px] text-[11px] text-3"
                />
                {{ cellText(data[column]) }}
              </span>
            </template>
          </Column>
          <template #expansion="{ data }">
            <div class="max-h-[260px] overflow-auto bg-[var(--surface-sunken)] px-[var(--pad-panel-sm)] py-[8px]">
              <JsonTree :data="data" :expand-depth="2" />
            </div>
          </template>
        </DataTable>
      </div>
    </div>

    <UiEmpty
      v-else
      compact
      icon="grid-2"
      :title="t('common.jsonTable.emptyTitle')"
      :description="t('common.jsonTable.emptyDesc')"
    />

    <template #footer>
      <UiButton variant="secondary" @click="emit('close')">{{ t('common.close') }}</UiButton>
    </template>
  </UiDialog>
</template>