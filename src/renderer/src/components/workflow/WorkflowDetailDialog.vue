<script setup lang="ts">
/**
 * M2 工作流详情：运行统计 / 内存曲线 / 最近运行 / 输入输出样例，并承载 M3 的标签编辑。
 *
 * 数据来源刻意全部复用既有 IPC（workflow:list 的聚合统计、log:list/detail/samples），
 * 不新增「详情专用」接口 —— 统计口径与工作区列表、日志中心保持一致。
 */
import type { LogDetailResult } from '@shared/api'
import type { RunRecord, RunSample, Workflow, WorkflowSummary } from '@shared/types'
import { terminalNodes } from '@shared/port'
import { useI18n } from 'vue-i18n'
import { useWorkflowStore } from '@/stores/workflow'
import { useUiStore } from '@/stores/ui'
import { api } from '@/lib/api'
import { formatDuration, formatMemory, formatPercent, formatRelative, formatTime } from '@/lib/format'
import UiBadge from '@/ui/UiBadge.vue'
import UiButton from '@/ui/UiButton.vue'
import UiDialog from '@/ui/UiDialog.vue'
import UiField from '@/ui/UiField.vue'
import UiInput from '@/ui/UiInput.vue'
import JsonTree from '@/components/common/JsonTree.vue'
import RunMemoryChart from '@/components/log/RunMemoryChart.vue'

const props = defineProps<{ open: boolean; workflowId: string | null }>()

const emit = defineEmits<{
  'update:open': [value: boolean]
  /** 标签等元信息变更：调用方刷新列表 */
  changed: []
}>()

const store = useWorkflowStore()
const ui = useUiStore()
const { t } = useI18n()

const loading = ref(false)
const summary = ref<WorkflowSummary | null>(null)
const workflow = ref<Workflow | null>(null)
const runs = ref<RunRecord[]>([])
const samples = ref<RunSample[]>([])
const detail = ref<LogDetailResult | null>(null)
const tagsDraft = ref('')
/** 所属目录（M3）：留空 = 未分类 */
const folderDraft = ref('')
const savingTags = ref(false)

const TYPE_LABEL = computed<Record<string, string>>(() => ({
  page: t('workspace.types.page.label'),
  http: t('workspace.types.http.label'),
  script: t('workspace.types.script.label')
}))

const RUN_STATUS_LABEL = computed<Record<string, string>>(() => ({
  queued: t('workspace.detail.statusQueued'),
  running: t('workspace.detail.statusRunning'),
  paused: t('workspace.detail.statusPaused'),
  success: t('workspace.detail.statusSuccess'),
  failed: t('workspace.detail.statusFailed'),
  stopped: t('workspace.detail.statusStopped')
}))

const stat = computed(() => summary.value?.stat ?? null)
const latest = computed<RunRecord | null>(() => runs.value[0] ?? summary.value?.lastRun ?? null)

const nodeOutputs = computed<Record<string, unknown>>(
  () =>
    (detail.value?.record.context as { nodeOutputs?: Record<string, unknown> } | null)?.nodeOutputs ??
    {}
)

/** 输入样例 = 首节点的产出（工作流的 input 源头） */
const inputSample = computed(() => {
  const first = workflow.value?.draft.nodes[0]
  return first ? (nodeOutputs.value[first.id] ?? null) : null
})

/** 输出样例 = 各出口节点的产出（与画布端口推导同一规则） */
const outputSample = computed(() => {
  const terminals = terminalNodes(workflow.value?.draft)
  const out: Record<string, unknown> = {}
  for (const node of terminals) {
    const value = nodeOutputs.value[node.id]
    if (value !== undefined) out[node.name] = value
  }
  return Object.keys(out).length ? out : null
})

function parseTags(raw: string): string[] {
  return raw
    .split(/[,，\s]+/)
    .map((tag) => tag.trim())
    .filter(Boolean)
}

async function load(id: string): Promise<void> {
  loading.value = true
  detail.value = null
  samples.value = []
  runs.value = []
  try {
    const [list, wf] = await Promise.all([
      api.workflow.list({ includeArchived: true }),
      api.workflow.get(id)
    ])
    summary.value = list.find((item) => item.id === id) ?? null
    workflow.value = wf
    tagsDraft.value = (summary.value?.tags ?? []).join(' ')
    folderDraft.value = summary.value?.folder ?? ''

    const page = await api.log.list({ workflowId: id, limit: 8 })
    runs.value = page.items
    const target = page.items[0] ?? summary.value?.lastRun ?? null
    if (target) {
      const [record, points] = await Promise.all([
        api.log.detail(target.id).catch(() => null),
        api.log.samples(target.id).catch(() => [])
      ])
      detail.value = record
      samples.value = points
    }
  } finally {
    loading.value = false
  }
}

watch(
  () => [props.open, props.workflowId] as const,
  ([open, id]) => {
    if (open && id) void load(id)
  },
  { immediate: true }
)

async function saveMeta(): Promise<void> {
  if (!summary.value || !workflow.value) return
  savingTags.value = true
  try {
    const folder = folderDraft.value.trim()
    await store.update(workflow.value.id, {
      tags: parseTags(tagsDraft.value),
      folder: folder || null
    })
    await store.refresh()
    await load(workflow.value.id)
    ui.toast(t('workspace.detail.tagsSaved'), 'success')
    emit('changed')
  } catch (error) {
    ui.toast(
      t('workspace.detail.tagsSaveFailed'),
      'danger',
      error instanceof Error ? error.message : String(error)
    )
  } finally {
    savingTags.value = false
  }
}
</script>

<template>
  <UiDialog
    :open="open"
    :title="summary?.name ?? t('workspace.detail.title')"
    :description="summary ? t('workspace.detail.subtitle', { type: TYPE_LABEL[summary.type] ?? summary.type }) : undefined"
    :width="780"
    @close="emit('update:open', false)"
  >
    <div v-if="loading" class="py-[28px] text-[12px] text-3">
      {{ t('workspace.detail.loading') }}
    </div>

    <div v-else-if="summary" class="flex max-h-[62vh] flex-col gap-[18px] overflow-y-auto pr-[2px]">
      <!-- 基本信息 + 标签编辑 -->
      <section class="flex flex-col gap-[var(--pad-panel-sm)]">
        <h4 class="m-0 text-[12px] font-600 text-1">{{ t('workspace.detail.info') }}</h4>
        <dl class="m-0 grid grid-cols-[repeat(auto-fit,minmax(160px,1fr))] gap-x-[16px] gap-y-[var(--pad-panel-sm)]">
          <div>
            <dt class="text-[11px] text-3">{{ t('workspace.detail.target') }}</dt>
            <dd class="m-0 mt-[2px] break-all text-[12px] text-1">
              {{ summary.targetUrl ?? t('workspace.detail.noTarget') }}
            </dd>
          </div>
          <div>
            <dt class="text-[11px] text-3">{{ t('workspace.detail.nodes') }}</dt>
            <dd class="m-0 mt-[2px] text-[12px] text-1">{{ summary.nodeCount }}</dd>
          </div>
          <div>
            <dt class="text-[11px] text-3">{{ t('workspace.detail.updatedAt') }}</dt>
            <dd class="m-0 mt-[2px] text-[12px] text-1">
              {{ formatTime(summary.updatedAt) }}（{{ formatRelative(summary.updatedAt) }}）
            </dd>
          </div>
          <div>
            <dt class="text-[11px] text-3">{{ t('workspace.detail.latestRun') }}</dt>
            <dd class="m-0 mt-[2px] flex items-center gap-[var(--pad-chip)] text-[12px] text-1">
              <template v-if="latest">
                <UiBadge
                  size="sm"
                  :tone="latest.status === 'success' ? 'success' : latest.status === 'failed' ? 'danger' : 'neutral'"
                >
                  {{ RUN_STATUS_LABEL[latest.status] ?? latest.status }}
                </UiBadge>
                <span class="font-[var(--font-mono)] text-[11px] text-3">
                  {{ formatRelative(latest.startedAt) }}
                </span>
              </template>
              <span v-else class="text-[11px] text-3">{{ t('workspace.detail.neverRun') }}</span>
            </dd>
          </div>
        </dl>

        <UiField :label="t('workspace.detail.tags')" :hint="t('workspace.detail.tagsHint')">
          <UiInput v-model="tagsDraft" block :placeholder="t('workspace.detail.tagsPlaceholder')" />
        </UiField>

        <UiField :label="t('workspace.detail.folder')" :hint="t('workspace.detail.folderHint')">
          <div class="flex items-center gap-[8px]">
            <UiInput v-model="folderDraft" block :placeholder="t('workspace.detail.folderPlaceholder')" />
            <UiButton variant="secondary" size="sm" :loading="savingTags" @click="saveMeta">
              {{ t('workspace.detail.saveMeta') }}
            </UiButton>
          </div>
        </UiField>
      </section>

      <!-- 运行统计 -->
      <section class="flex flex-col gap-[var(--pad-panel-sm)]">
        <h4 class="m-0 text-[12px] font-600 text-1">{{ t('workspace.detail.stats') }}</h4>
        <div class="grid grid-cols-[repeat(auto-fit,minmax(120px,1fr))] gap-[var(--pad-panel-sm)]">
          <div class="border border-hairline rounded-[var(--r-card)] bg-surface p-[var(--pad-panel-sm)]">
            <span class="block text-[11px] text-3">{{ t('workspace.detail.runCount') }}</span>
            <span class="block text-[18px] font-600 tabular text-1">{{ stat?.runCount ?? 0 }}</span>
          </div>
          <div class="border border-hairline rounded-[var(--r-card)] bg-surface p-[var(--pad-panel-sm)]">
            <span class="block text-[11px] text-3">{{ t('workspace.detail.successRate') }}</span>
            <span class="block text-[18px] font-600 tabular text-1">
              {{ formatPercent(stat?.successRate ?? 0) }}
            </span>
          </div>
          <div class="border border-hairline rounded-[var(--r-card)] bg-surface p-[var(--pad-panel-sm)]">
            <span class="block text-[11px] text-3">{{ t('workspace.detail.avgDuration') }}</span>
            <span class="block text-[18px] font-600 tabular text-1">
              {{ formatDuration(stat?.avgDurationMs ?? 0) }}
            </span>
          </div>
          <div class="border border-hairline rounded-[var(--r-card)] bg-surface p-[var(--pad-panel-sm)]">
            <span class="block text-[11px] text-3">{{ t('workspace.detail.peakMemory') }}</span>
            <span class="block text-[18px] font-600 tabular text-1">
              {{ formatMemory(stat?.peakMemoryMb ?? 0) }}
            </span>
          </div>
        </div>
        <p class="m-0 text-[11px] leading-[1.5] text-3">{{ t('workspace.detail.statsHint') }}</p>
      </section>

      <!-- 内存曲线 -->
      <section class="flex flex-col gap-[8px]">
        <h4 class="m-0 text-[12px] font-600 text-1">{{ t('workspace.detail.memory') }}</h4>
        <RunMemoryChart :samples="samples" :peak="latest?.peakMemoryMb ?? null" />
      </section>

      <!-- 最近运行 -->
      <section class="flex flex-col gap-[8px]">
        <h4 class="m-0 text-[12px] font-600 text-1">{{ t('workspace.detail.recentRuns') }}</h4>
        <div v-if="runs.length" class="overflow-hidden border border-hairline rounded-[var(--r-card)]">
          <div
            v-for="record in runs"
            :key="record.id"
            class="flex items-center gap-[var(--pad-panel-sm)] border-b px-[var(--pad-panel-sm)] py-[7px] text-[11px] last:border-b-0 [border-bottom-color:var(--border-subtle)]"
          >
            <UiBadge
              size="sm"
              :tone="record.status === 'success' ? 'success' : record.status === 'failed' ? 'danger' : 'neutral'"
            >
              {{ RUN_STATUS_LABEL[record.status] ?? record.status }}
            </UiBadge>
            <span class="font-[var(--font-mono)] text-3">{{ formatTime(record.startedAt) }}</span>
            <span class="text-3">{{ record.trigger }}</span>
            <span v-if="record.isTest" class="text-3">{{ t('workspace.detail.testRun') }}</span>
            <span class="ml-auto font-[var(--font-mono)] text-2">
              {{ formatDuration(record.durationMs) }}
            </span>
          </div>
        </div>
        <p v-else class="m-0 text-[11px] text-3">{{ t('workspace.detail.noRuns') }}</p>
      </section>

      <!-- 数据样例 -->
      <section class="flex flex-col gap-[8px]">
        <h4 class="m-0 text-[12px] font-600 text-1">{{ t('workspace.detail.samples') }}</h4>
        <p class="m-0 text-[11px] leading-[1.5] text-3">{{ t('workspace.detail.samplesHint') }}</p>
        <div class="grid gap-[var(--pad-panel-sm)] grid-cols-[repeat(auto-fit,minmax(280px,1fr))]">
          <div class="flex min-w-0 flex-col gap-[var(--pad-chip)]">
            <span class="text-[11px] font-600 text-2">{{ t('workspace.detail.inputSample') }}</span>
            <div class="max-h-[220px] overflow-auto rounded-[var(--r-card)] bg-[var(--surface-sunken)] px-[var(--pad-panel-sm)] py-[8px]">
              <JsonTree v-if="inputSample !== null" :data="inputSample" :expand-depth="1" />
              <span v-else class="text-[11px] text-3">{{ t('workspace.detail.noSample') }}</span>
            </div>
          </div>
          <div class="flex min-w-0 flex-col gap-[var(--pad-chip)]">
            <span class="text-[11px] font-600 text-2">{{ t('workspace.detail.outputSample') }}</span>
            <div class="max-h-[220px] overflow-auto rounded-[var(--r-card)] bg-[var(--surface-sunken)] px-[var(--pad-panel-sm)] py-[8px]">
              <JsonTree v-if="outputSample !== null" :data="outputSample" :expand-depth="1" />
              <span v-else class="text-[11px] text-3">{{ t('workspace.detail.noSample') }}</span>
            </div>
          </div>
        </div>
      </section>
    </div>

    <template #footer>
      <UiButton variant="secondary" @click="emit('update:open', false)">
        {{ t('common.close') }}
      </UiButton>
    </template>
  </UiDialog>
</template>
