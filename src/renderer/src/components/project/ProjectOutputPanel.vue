<script setup lang="ts">
/**
 * 输出面板：把一次编排运行的数据摊开给用户看。
 *
 * 三层结构，对应排障时的三种问法：
 *  1. 左列「环节」——哪一步成了、哪一步挂了、各花了多久；
 *  2. 右列顶部「工作流内部步骤」——这一步里面具体哪个节点出的问题；
 *  3. 右列主体「数据视图」——JSON 树 / 表格 / 文件（按数据形状自动选一个默认视图）。
 */
import type { NodeStatus } from '@shared/types'
import type { StepRunState } from '@/lib/project-run'
import { formatDuration } from '@/lib/format'
import { api } from '@/lib/api'
import { useUiStore } from '@/stores/ui'
import UiBadge from '@/ui/UiBadge.vue'
import UiButton from '@/ui/UiButton.vue'
import UiEmpty from '@/ui/UiEmpty.vue'
import UiSegmented from '@/ui/UiSegmented.vue'
import UiStatusDot from '@/ui/UiStatusDot.vue'
import DataTable from 'primevue/datatable'
import Column from 'primevue/column'
import JsonTree from '@/components/common/JsonTree.vue'
import JsonTableDialog from '@/components/common/JsonTableDialog.vue'
import UiIcon from '@/ui/UiIcon.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiInlineError from '@/ui/UiInlineError.vue'
import { useI18n } from 'vue-i18n'
import { unwrapJsonForDisplay } from '@/lib/preview'

type RunUiStatus = 'idle' | 'running' | 'success' | 'failed' | 'stopped'

const props = defineProps<{
  steps: StepRunState[]
  runId: string | null
  runStatus: RunUiStatus
  durationMs: number | null
  error: string | null
}>()

const emit = defineEmits<{ select: [nodeKey: string] }>()

const ui = useUiStore()
const { t } = useI18n()

const RUN_LABEL = computed<Record<RunUiStatus, string>>(() => ({
  idle: t('project.run.idle'),
  running: t('project.run.running'),
  success: t('project.run.success'),
  failed: t('project.run.failed'),
  stopped: t('project.run.stopped')
}))

const RUN_TONE: Record<RunUiStatus, 'muted' | 'running' | 'success' | 'danger'> = {
  idle: 'muted',
  running: 'running',
  success: 'success',
  failed: 'danger',
  stopped: 'muted'
}

const NODE_TONE: Record<NodeStatus, 'muted' | 'running' | 'success' | 'danger' | 'warning'> = {
  pending: 'muted',
  running: 'running',
  success: 'success',
  failed: 'danger',
  skipped: 'muted',
  paused: 'warning'
}

const STATUS_LABEL = computed<Record<NodeStatus, string>>(() => ({
  pending: t('project.status.pending'),
  running: t('project.status.running'),
  success: t('project.status.success'),
  failed: t('project.status.failed'),
  skipped: t('project.status.skipped'),
  paused: t('project.status.paused')
}))

const selectedKey = ref<string | null>(null)
const mode = ref<'json' | 'table' | 'file'>('json')
/** 表格弹窗：面板里的表格只有 260px 高，放大查看走弹窗 */
const tableOpen = ref(false)
const expandedStep = ref<string | null>(null)
/**
 * 表格里被展开查看完整数据的行（数据视图的「表格」模式）。
 * DataTable 用行对象匹配（内部 equals 深比较），因此这里存对象而不是索引。
 */
const expandedRows = ref<Array<Record<string, unknown>>>([])

const selected = computed(
  () => props.steps.find((step) => step.nodeKey === selectedKey.value) ?? null
)

const output = computed<unknown>(() => selected.value?.output ?? null)

/** 展示用输出：JSON 文本串与深层截断预览串解包成对象（只影响显示，不改运行数据） */
const displayOutput = computed<unknown>(() => unwrapJsonForDisplay(output.value))

/** 内层步骤明细（编排节点执行器旁挂在输出里的 `__steps`） */
const innerSteps = computed<Array<Record<string, unknown>>>(() => {
  const value = output.value
  if (!value || typeof value !== 'object') return []
  const steps = (value as Record<string, unknown>).__steps
  return Array.isArray(steps) ? (steps as Array<Record<string, unknown>>) : []
})

/** 把输出里的数组摊成表格：取第一个「对象数组」 */
const tableRows = computed<Array<Record<string, unknown>> | null>(() => {
  const value = displayOutput.value
  const pick = (candidate: unknown): Array<Record<string, unknown>> | null => {
    if (!Array.isArray(candidate) || !candidate.length) return null
    if (typeof candidate[0] !== 'object' || candidate[0] === null) return null
    return candidate.slice(0, 200) as Array<Record<string, unknown>>
  }
  if (Array.isArray(value)) return pick(value)
  if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (key === '__steps') continue
      const rows = pick(item)
      if (rows) return rows
    }
  }
  return null
})

const tableColumns = computed<string[]>(() => {
  const rows = tableRows.value ?? []
  const columns: string[] = []
  for (const row of rows.slice(0, 20)) {
    for (const key of Object.keys(row)) if (!columns.includes(key)) columns.push(key)
  }
  return columns
})

/** 输出里的文件路径（截图 / 下载节点的产物） */
const filePaths = computed<Array<{ key: string; path: string }>>(() => {
  const value = output.value
  if (!value || typeof value !== 'object') return []
  return Object.entries(value as Record<string, unknown>)
    .filter(([key, item]) => key !== '__steps' && looksLikePath(item))
    .map(([key, item]) => ({ key, path: String(item) }))
})

function looksLikePath(value: unknown): boolean {
  if (typeof value !== 'string' || value.length < 4) return false
  if (!/^([A-Za-z]:[\\/]|\/)/.test(value)) return false
  return /\.[A-Za-z0-9]{1,5}$/.test(value)
}

function cellText(value: unknown): string {
  if (value === null || value === undefined) return '—'
  if (typeof value === 'object') {
    // 显示层截断，仅用于预览；悬停 title 与复制拿到的都是完整串。
    // 字符串形式的 JSON 先解包再展示，避免单元格出现一整段 {\"a\":1} 转义文本
    const json = JSON.stringify(unwrapJsonForDisplay(value))
    return json.length > 300 ? `${json.slice(0, 300)}…` : json
  }
  return String(value)
}

/** 摘要列：让「哪一步产出了什么」不用点开也能判断 */
function summaryOf(step: StepRunState): string {
  if (step.status === 'failed') return step.error ?? t('project.output.runFailed')
  if (step.status === 'skipped') return t('project.output.skippedUpstream')
  if (step.status === 'running') return t('project.output.executing')
  const value = step.output
  if (value === null || value === undefined) return '—'
  if (Array.isArray(value)) return t('project.output.arraySummary', { count: value.length })
  if (typeof value === 'object') {
    const keys = Object.keys(value as Record<string, unknown>).filter((key) => key !== '__steps')
    const json = JSON.stringify(unwrapJsonForDisplay(value))
    return t('project.output.objectSummary', {
      count: keys.length,
      preview: json.length > 60 ? ` · ${json.slice(0, 60)}…` : ''
    })
  }
  return cellText(value)
}

function statusOfInner(step: Record<string, unknown>): NodeStatus {
  const status = step.status
  return typeof status === 'string' ? (status as NodeStatus) : 'pending'
}

watch(
  () => props.steps.map((step) => `${step.nodeKey}:${step.status}`).join('|'),
  () => {
    const failed = props.steps.find((step) => step.status === 'failed')
    const preferred = failed ?? props.steps.find((step) => step.status === 'success') ?? props.steps[0]
    if (!selectedKey.value && preferred) selectedKey.value = preferred.nodeKey
  },
  { immediate: true }
)

// 切环节时按数据形状挑一个默认视图，用户仍可手动切换
watch(selectedKey, () => {
  expandedStep.value = null
  expandedRows.value = []
  if (filePaths.value.length && !tableRows.value) mode.value = 'file'
  else if (tableRows.value) mode.value = 'table'
  else mode.value = 'json'
})

/** 该行是否有需要展开的对象/数组字段（决定行首箭头的显示） */
function rowHasExpandableCell(row: Record<string, unknown>): boolean {
  return Object.values(row).some((item) => item !== null && typeof item === 'object')
}

function isRowExpanded(row: Record<string, unknown>): boolean {
  return expandedRows.value.includes(row)
}

/** 点整行切换展开：DataTable 不提供「整行点击切换」，这里自己同步扩展行集合 */
function toggleTableRow(event: { data: Record<string, unknown> }): void {
  expandedRows.value = isRowExpanded(event.data) ? [] : [event.data]
}

function selectStep(nodeKey: string): void {
  selectedKey.value = nodeKey
  emit('select', nodeKey)
}

async function reveal(path: string): Promise<void> {
  try {
    await api.app.revealPath(path)
  } catch (error) {
    ui.toast(t('project.output.revealFailed'), 'danger', error instanceof Error ? error.message : String(error))
  }
}
</script>

<template>
  <section class="flex h-full min-h-0 flex-col bg-surface">
    <header class="flex h-[34px] flex-none items-center gap-[var(--pad-panel-sm)] border-b border-hairline px-[var(--pad-panel-sm)]">
      <span class="section-label">{{ t('project.output.title') }}</span>
      <UiBadge size="sm" :tone="RUN_TONE[runStatus]">
        <UiStatusDot :status="runStatus" :size="6" />
        {{ RUN_LABEL[runStatus] }}
      </UiBadge>
      <span v-if="durationMs !== null" class="font-[var(--font-mono)] text-[11px] text-3">{{ formatDuration(durationMs) }}</span>
      <span v-if="runId" class="min-w-0 truncate font-[var(--font-mono)] text-[11px] text-3" :title="runId">{{ runId }}</span>
      <span class="flex-1" />
      <span class="font-[var(--font-mono)] text-[11px] text-3">{{ t('project.output.stepCount', { count: steps.length }) }}</span>
    </header>

    <div v-if="runStatus === 'idle' && !steps.length" class="flex flex-1 items-center justify-center bg-[var(--surface-sunken)]">
      <UiEmpty
        compact
        icon="play"
        :title="t('project.output.emptyTitle')"
        :description="t('project.output.emptyDesc')"
      />
    </div>

    <div v-else class="flex flex-1 min-h-0">
      <!-- 环节列表 -->
      <div class="w-[268px] flex-none overflow-auto border-r border-hairline">
        <UiButton
          v-for="step in steps"
          :key="step.nodeKey"
          variant="bare"
          class="flex w-full cursor-pointer flex-col gap-[2px] border-b px-[var(--pad-panel-sm)] py-[8px] text-left transition-colors duration-[var(--t-fast)] [border-bottom-color:var(--border-subtle)] hover:bg-subtle"
          :class="step.nodeKey === selectedKey && 'bg-subtle [box-shadow:inset_2px_0_0_var(--surface-inverse)]'"
          @click="selectStep(step.nodeKey)"
        >
          <span class="flex min-w-0 items-center gap-[8px]">
            <UiStatusDot :status="step.status" :size="7" />
            <span class="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap text-[11px] font-500 text-1">{{ step.name }}</span>
            <span class="font-[var(--font-mono)] text-[11px] text-3">
              <template v-if="step.durationMs !== null">{{ formatDuration(step.durationMs) }}</template>
              <template v-else>{{ STATUS_LABEL[step.status] }}</template>
            </span>
          </span>
          <span
            class="overflow-hidden text-ellipsis whitespace-nowrap pl-[15px] text-[11px]"
            :class="step.status === 'failed' ? 'text-[var(--state-danger-text)]' : 'text-3'"
          >{{ summaryOf(step) }}</span>
        </UiButton>
      </div>

      <!-- 环节详情 -->
      <div class="flex-1 min-w-0 overflow-auto px-[var(--pad-panel-md)] py-[var(--pad-panel-sm)]">
        <UiInlineError v-if="error" :detail="error" />

        <template v-if="selected">
          <div class="mb-[var(--pad-panel-sm)] flex items-center gap-[8px]">
            <span class="min-w-0 truncate text-[12px] font-600 text-1" :title="selected.name">{{ selected.name }}</span>
            <UiBadge size="sm" :tone="NODE_TONE[selected.status]">
              {{ STATUS_LABEL[selected.status] }}
            </UiBadge>
            <span class="flex-1" />
            <UiSegmented
              v-model="mode"
              size="sm"
              :items="[
                { value: 'json', label: t('project.output.viewJson') },
                { value: 'table', label: t('project.output.viewTable'), disabled: !tableRows },
                { value: 'file', label: t('project.output.viewFile'), disabled: !filePaths.length }
              ]"
            />
            <UiIconButton
              v-if="tableRows"
              icon="grid-2"
              size="sm"
              :title="t('common.jsonTable.tableView')"
              @click="tableOpen = true"
            />
          </div>

          <!-- 工作流内部步骤：编排节点内部到底发生了什么 -->
          <div v-if="innerSteps.length" class="mb-[var(--pad-panel-sm)] overflow-hidden border border-hairline rounded-[var(--r-card)]">
            <div class="border-b bg-subtle px-[var(--pad-panel-sm)] py-[var(--pad-chip)] text-[11px] font-600 text-2 [border-bottom-color:var(--border-subtle)]">{{ t('project.output.innerSteps') }}</div>
            <div
              v-for="inner in innerSteps"
              :key="String(inner.key)"
              class="border-b last:border-b-0 [border-bottom-color:var(--border-subtle)]"
            >
              <UiButton
                variant="bare"
                class="flex w-full cursor-pointer items-center gap-[7px] px-[var(--pad-panel-sm)] py-[var(--pad-chip)] text-left hover:bg-subtle"
                @click="expandedStep = expandedStep === inner.key ? null : String(inner.key)"
              >
                <UiStatusDot :status="statusOfInner(inner)" :size="6" />
                <span
                  class="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap text-[11px]"
                  :class="statusOfInner(inner) === 'failed' ? 'text-[var(--state-danger-text)]' : 'text-1'"
                >{{ inner.name }}</span>
                <span class="font-[var(--font-mono)] text-[11px] text-3">{{ inner.type }}</span>
                <UiIcon
                  :name="expandedStep === inner.key ? 'chevron-down' : 'chevron-right'"
                  class="text-[11px] text-3"
                />
              </UiButton>
              <div v-if="expandedStep === inner.key" class="max-h-[220px] overflow-auto bg-[var(--surface-sunken)] px-[var(--pad-panel-sm)] pb-[var(--pad-panel-sm)] pt-[var(--pad-chip)]">
                <JsonTree :data="unwrapJsonForDisplay(inner.output)" :expand-depth="2" />
              </div>
            </div>
          </div>

          <div>
            <div v-if="mode === 'json'" class="max-h-[320px] overflow-auto border border-hairline rounded-[var(--r-card)] bg-[var(--surface-sunken)] p-[var(--pad-panel-sm)]">
              <JsonTree v-if="output !== null" :data="displayOutput" :expand-depth="2" />
              <p v-else class="m-0 text-[11px] text-3">{{ t('project.output.noOutput') }}</p>
            </div>

            <div v-else-if="mode === 'table'" class="overflow-hidden border border-hairline rounded-[var(--r-card)]">
              <p class="m-0 border-b bg-subtle px-[var(--pad-panel-sm)] py-[5px] text-[11px] text-3 [border-bottom-color:var(--border-subtle)]">{{ t('project.output.tableHint') }}</p>
              <DataTable
                :value="tableRows ?? []"
                :expanded-rows="expandedRows"
                size="small"
                scrollable
                scroll-height="260px"
                class="!border-0 [&_.p-datatable-header-cell]:!border-b [&_.p-datatable-header-cell]:!border-hairline [&_.p-datatable-header-cell]:!bg-subtle [&_.p-datatable-header-cell]:!px-[var(--pad-panel-sm)] [&_.p-datatable-header-cell]:!py-[7px] [&_.p-datatable-header-cell]:!text-left [&_.p-datatable-header-cell]:!text-[11px] [&_.p-datatable-header-cell]:!font-600 [&_.p-datatable-header-cell]:!text-[var(--text-secondary)] [&_.p-datatable-tbody>tr]:cursor-pointer [&_.p-datatable-tbody>tr:hover]:!bg-subtle [&_.p-datatable-tbody>tr>td]:!border-b [&_.p-datatable-tbody>tr>td]:!border-hairline [&_.p-datatable-tbody>tr>td]:!px-[var(--pad-panel-sm)] [&_.p-datatable-tbody>tr>td]:!py-[7px] [&_.p-datatable-tbody>tr>td]:!text-[11px] [&_.p-datatable-tbody>tr>td]:!text-[var(--text-secondary)] [&_.p-datatable-row-expansion>td]:!p-0"
                @row-click="toggleTableRow"
              >
                <Column v-for="column in tableColumns" :key="column" :field="column" :header="column">
                  <template #body="{ data }">
                    <span
                      class="block overflow-hidden line-clamp-3 break-all"
                      :class="data[column] !== null && typeof data[column] === 'object' && 'font-[var(--font-mono)] text-3'"
                      :title="cellText(data[column])"
                    >
                      <UiIcon
                        v-if="column === tableColumns[0] && rowHasExpandableCell(data)"
                        :name="isRowExpanded(data) ? 'chevron-down' : 'chevron-right'"
                        class="mr-[4px] text-[11px] text-3"
                      />
                      {{ cellText(data[column]) }}
                    </span>
                  </template>
                </Column>
                <template #expansion="{ data }">
                  <div class="max-h-[220px] overflow-auto bg-[var(--surface-sunken)] px-[var(--pad-panel-sm)] py-[8px]">
                    <JsonTree :data="data" :expand-depth="2" />
                  </div>
                </template>
              </DataTable>
            </div>

            <div v-else class="flex flex-col gap-[8px]">
              <div v-for="file in filePaths" :key="file.key" class="flex items-center gap-[var(--pad-panel-sm)] border border-hairline rounded-[var(--r-card)] p-[var(--pad-panel-sm)]">
                <UiIcon name="file" />
                <div class="flex min-w-0 flex-1 flex-col gap-[2px]">
                  <span class="truncate text-[11px] font-600 text-1" :title="file.key">{{ file.key }}</span>
                  <span class="truncate font-[var(--font-mono)] text-[11px] text-3" :title="file.path">{{ file.path }}</span>
                </div>
                <UiButton variant="secondary" size="sm" icon="folder-open" @click="reveal(file.path)">
                  {{ t('project.output.reveal') }}
                </UiButton>
              </div>
            </div>
          </div>
        </template>

        <UiEmpty v-else compact icon="bullseye" :title="t('project.output.selectStep')" />
      </div>
    </div>

    <JsonTableDialog
      :open="tableOpen"
      :data="output"
      :title="selected?.name ?? ''"
      @close="tableOpen = false"
    />
  </section>
</template>
