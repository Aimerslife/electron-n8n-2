<script setup lang="ts">
/**
 * 编排检查器：选中节点时看「引用 / 端口 / 本次运行」，未选中时看「项目设置 / 校验清单」。
 *
 * 失败详情按验收要求做到「可查」：错误信息 + 堆栈 + **进入该节点时的上下文快照**，
 * 三者都在同一屏内，不用来回跳界面。
 */
import type {
  NodeStatus,
  Project,
  ProjectControlConfig,
  ProjectFailurePolicy,
  ProjectIssue,
  SchedulePreview
} from '@shared/types'
import { useI18n } from 'vue-i18n'
import { useProjectStore } from '@/stores/project'
import { useRunStore } from '@/stores/run'
import type { StepRunState } from '@/lib/project-run'
import { formatDuration, formatRelative, formatTime } from '@/lib/format'
import { CRON_TEMPLATES, cnCron } from '@/lib/cron'
import { api } from '@/lib/api'
import { useUiStore } from '@/stores/ui'
import UiBadge from '@/ui/UiBadge.vue'
import UiButton from '@/ui/UiButton.vue'
import UiField from '@/ui/UiField.vue'
import UiCronBuilder from '@/ui/UiCronBuilder.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiInput from '@/ui/UiInput.vue'
import UiIcon from '@/ui/UiIcon.vue'
import UiInlineError from '@/ui/UiInlineError.vue'
import UiSegmented from '@/ui/UiSegmented.vue'
import UiSelect from '@/ui/UiSelect.vue'
import UiToggle from '@/ui/UiToggle.vue'
import UiStatusDot from '@/ui/UiStatusDot.vue'
import UiEmpty from '@/ui/UiEmpty.vue'
import JsonTree from '@/components/common/JsonTree.vue'
import JsonTableDialog from '@/components/common/JsonTableDialog.vue'
import { hasTableData } from '@/lib/table-view'

const props = defineProps<{
  selectedKey: string | null
  steps: StepRunState[]
  statuses: Record<string, NodeStatus>
  runId: string | null
}>()

const emit = defineEmits<{
  select: [nodeKey: string]
  /** 进入循环节点的内部子画布（视图层打开循环体编辑覆盖层） */
  openBody: [nodeKey: string]
  /** 请求移除节点：父级统一处理（workflow 节点会先弹「是否连本体一起删」确认框） */
  remove: [nodeKey: string]
}>()

const store = useProjectStore()
const runStore = useRunStore()
const router = useRouter()
const ui = useUiStore()
const { t } = useI18n()

const tab = ref<'node' | 'project'>('project')

/* 输出里的数组摊平成表格，面板窄放不下，走弹窗 */
const tableOpen = ref(false)
const tableTitle = ref('')
const tableData = ref<unknown>(null)

function openTable(title: string, data: unknown): void {
  tableTitle.value = title
  tableData.value = data
  tableOpen.value = true
}

// 点中画布节点就自动切到节点页签：用户的意图已经很明显了
watch(
  () => props.selectedKey,
  (key) => {
    if (key) tab.value = 'node'
  },
  { immediate: true }
)

const state = computed(() => (props.selectedKey ? store.stateOf(props.selectedKey) : undefined))

const step = computed(() => props.steps.find((item) => item.nodeKey === props.selectedKey) ?? null)
const nodeStatus = computed<NodeStatus>(() =>
  props.selectedKey ? (props.statuses[props.selectedKey] ?? 'pending') : 'pending'
)
const nodeIssues = computed<ProjectIssue[]>(() =>
  props.selectedKey ? store.issues.filter((issue) => issue.nodeKey === props.selectedKey) : []
)

const STATUS_LABEL = computed<Record<NodeStatus, string>>(() => ({
  pending: t('project.status.pending'),
  running: t('project.status.running'),
  success: t('project.status.success'),
  failed: t('project.status.failed'),
  skipped: t('project.status.skipped'),
  paused: t('project.status.paused')
}))

const PORT_TYPE_LABEL = computed<Record<string, string>>(() => ({
  string: t('project.portTypes.string'),
  number: t('project.portTypes.number'),
  boolean: t('project.portTypes.boolean'),
  object: t('project.portTypes.object'),
  array: t('project.portTypes.array'),
  file: t('project.portTypes.file'),
  any: t('project.portTypes.any')
}))

const STATUS_TONE: Record<NodeStatus, 'muted' | 'running' | 'success' | 'danger' | 'warning'> = {
  pending: 'muted',
  running: 'running',
  success: 'success',
  failed: 'danger',
  skipped: 'muted',
  paused: 'warning'
}

const projectStatusLabel = computed(() => {
  const projectId = store.project?.id
  const active =
    !!projectId &&
    runStore.instances.some(
      (instance) =>
        instance.projectId === projectId &&
        !instance.isTest &&
        (instance.status === 'running' || instance.status === 'queued' || instance.status === 'paused')
    )
  if (active) return t('project.inspector.running')
  return store.status === 'published' ? t('project.inspector.published') : t('project.inspector.draft')
})

/* ---------------- 项目级配置 ---------------- */

const nameDraft = ref('')
const descDraft = ref('')

watch(
  () => store.project?.id,
  () => {
    nameDraft.value = store.project?.name ?? ''
    descDraft.value = store.project?.description ?? ''
  },
  { immediate: true }
)

async function saveName(): Promise<void> {
  const next = nameDraft.value.trim()
  if (!store.project || !next || next === store.project.name) return
  await store.patchProject({ name: next })
  ui.toast(t('project.inspector.nameUpdated'), 'success')
}

async function saveDescription(): Promise<void> {
  if (!store.project) return
  const next = descDraft.value.trim() || null
  if (next === store.project.description) return
  await store.patchProject({ description: next })
}

const quota = computed(
  () => store.project?.resource ?? { maxMemoryMB: 1024, maxBrowsers: 1, maxPages: 4 }
)

async function setQuota(key: 'maxMemoryMB' | 'maxBrowsers' | 'maxPages', value: number): Promise<void> {
  if (!store.project || !Number.isFinite(value)) return
  await store.patchProject({ resource: { ...quota.value, [key]: Math.max(0, Math.round(value)) } })
}

/* ---------------- 失败重试与触发频率（M6） ---------------- */

const retryPolicy = computed(
  () => store.project?.retryPolicy ?? { count: 0, intervalMs: 0 }
)
/** 秒是给用户看的单位：cron 粒度是分钟，毫秒输入没有意义 */
const minIntervalSec = computed(() => Math.round((store.project?.minIntervalMs ?? 0) / 1000))

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)))
}

async function setRetryCount(value: number): Promise<void> {
  if (!store.project || !Number.isFinite(value)) return
  await store.patchProject({
    retryPolicy: { count: clamp(value, 0, 10), intervalMs: retryPolicy.value.intervalMs }
  })
}

async function setRetryIntervalMs(value: number): Promise<void> {
  if (!store.project || !Number.isFinite(value)) return
  await store.patchProject({
    retryPolicy: { count: retryPolicy.value.count, intervalMs: clamp(value, 0, 600_000) }
  })
}

/* ---------------- 失败策略（M6 6.2）：失败即停 / 继续无依赖分支 ---------------- */

const failurePolicy = computed<ProjectFailurePolicy>(
  () => store.project?.failurePolicy ?? 'continue-independent'
)

const failurePolicyOptions = [
  { value: 'continue-independent', label: t('project.inspector.fpContinue') },
  { value: 'fail-fast', label: t('project.inspector.fpFailFast') }
]

async function setFailurePolicy(policy: string): Promise<void> {
  if (policy !== 'continue-independent' && policy !== 'fail-fast') return
  await store.patchProject({ failurePolicy: policy })
}

async function setMinIntervalSec(value: number): Promise<void> {
  if (!store.project || !Number.isFinite(value)) return
  await store.patchProject({ minIntervalMs: clamp(value, 0, 86_400) * 1000 })
}

/* ---------------- 定时调度（cron，可视化配置） ---------------- */

const cronDraft = ref('')
const tzDraft = ref('')
const preview = ref<SchedulePreview | null>(null)
/** 累积中的项目补丁：几个字段各自防抖，但不能互相覆盖 */
const pendingPatch = ref<Partial<Project>>({})
let patchTimer: number | undefined
let previewTimer: number | undefined

watch(
  () => store.project?.id,
  () => {
    cronDraft.value = store.project?.cronExpr ?? ''
    tzDraft.value = store.project?.timezone ?? ''
    preview.value = null
    void refreshPreview()
  },
  { immediate: true }
)

function queuePatch(patch: Partial<Project>): void {
  pendingPatch.value = { ...pendingPatch.value, ...patch }
  window.clearTimeout(patchTimer)
  // 记住补丁属于哪个项目：快速切换项目时，旧定时器不能把旧草稿写进新项目
  const targetId = store.project?.id ?? null
  patchTimer = window.setTimeout(async () => {
    const next = pendingPatch.value
    pendingPatch.value = {}
    if (!targetId || store.project?.id !== targetId) return
    try {
      await store.patchProject(next)
    } catch (error) {
      ui.toast(t('project.inspector.scheduleSaveFailed'), 'danger', error instanceof Error ? error.message : String(error))
    }
  }, 500)
}

function queuePreview(): void {
  window.clearTimeout(previewTimer)
  previewTimer = window.setTimeout(() => void refreshPreview(), 350)
}

onBeforeUnmount(() => {
  window.clearTimeout(patchTimer)
  window.clearTimeout(previewTimer)
})

async function refreshPreview(): Promise<void> {
  const expr = cronDraft.value.trim()
  if (!expr) {
    preview.value = null
    return
  }
  try {
    preview.value = await api.schedule.preview(expr, tzDraft.value.trim() || null, 3)
  } catch {
    preview.value = null
  }
}

const trigger = computed<'manual' | 'cron'>({
  get: () => (store.project?.triggerType === 'cron' ? 'cron' : 'manual'),
  set: (value) => {
    if (value === 'cron' && !cronDraft.value.trim()) {
      // 首次切到定时：给一个能直接用的默认值，别让用户面对空表达式
      cronDraft.value = '0 9 * * *'
      queuePatch({ triggerType: 'cron', cronExpr: cronDraft.value })
      void refreshPreview()
      return
    }
    queuePatch({ triggerType: value })
  }
})

function applyTemplate(expression: string): void {
  cronDraft.value = expression
  queuePatch({ cronExpr: expression })
  void refreshPreview()
}

function onCronInput(value: string): void {
  cronDraft.value = value
  queuePatch({ cronExpr: value.trim() || null })
  queuePreview()
}

function onTimezoneInput(value: string): void {
  tzDraft.value = value
  queuePatch({ timezone: value.trim() || null })
  queuePreview()
}

const cronText = computed(() => (cronDraft.value.trim() ? cnCron(cronDraft.value.trim()) : ''))
const templateOptions = computed(() =>
  CRON_TEMPLATES.map((item) => ({
    value: item.expression,
    label: `${t(`project.cronTpl.${item.key}`)} · ${item.expression}`
  }))
)
const nextRun = computed(() => store.project?.nextRunAt ?? null)
const lastRun = computed(() => store.project?.lastRunAt ?? null)

/**
 * 排期显式启用开关（排期语义：定义了 cron ≠ 自动运行）。
 * 只有开关打开（scheduleArmed）且项目已发布，调度器才会按 cron 自动触发；
 * 停止运行中的实例会自动熄灭（run.service stop()），手动运行不改变此开关。
 */
const scheduleEnabled = computed(() => store.project?.scheduleArmed === true)

async function setScheduleEnabled(armed: boolean): Promise<void> {
  const id = store.project?.id
  if (!id) return
  try {
    store.project = await api.project.armSchedule(id, armed)
  } catch (error) {
    ui.toast(t('project.inspector.scheduleSaveFailed'), 'danger', error instanceof Error ? error.message : String(error))
  }
}

/** 只有「已发布 + cron + 已启用」才会真的被调度：这里把原因说清楚，避免用户以为配了就一定跑 */
const scheduleHint = computed(() => {
  if (trigger.value !== 'cron') return t('project.inspector.hintManual')
  if (store.status !== 'published') return t('project.inspector.hintNotPublished')
  if (!scheduleEnabled.value) return t('project.inspector.scheduleEnableHint')
  if (!cronText.value) return ''
  return ''
})

/* ---------------- 控制节点（循环 / 条件）配置 ---------------- */

const isControl = computed(() => state.value?.kind === 'control')
const controlConfig = computed(() => state.value?.control ?? null)

/** 表单草稿：输入时防抖落盘（与项目级配置同一节奏），切换节点时重置 */
const controlNameDraft = ref('')
const itemsDraft = ref('')
const expressionDraft = ref('')
const maxIterDraft = ref('')

watch(
  () => [props.selectedKey, state.value?.control?.items, state.value?.control?.expression],
  () => {
    controlNameDraft.value = state.value?.name ?? ''
    itemsDraft.value = controlConfig.value?.items ?? 'input'
    expressionDraft.value = controlConfig.value?.expression ?? ''
    maxIterDraft.value = String(controlConfig.value?.maxIterations ?? 100)
  },
  { immediate: true }
)

let controlTimer: number | undefined
function queueControlSave(): void {
  window.clearTimeout(controlTimer)
  controlTimer = window.setTimeout(saveControl, 400)
}

function saveControl(): void {
  if (!props.selectedKey || !controlConfig.value) return
  const patch: Partial<ProjectControlConfig> = { name: controlNameDraft.value.trim() }
  if (controlConfig.value.type === 'for') {
    patch.items = itemsDraft.value.trim() || 'input'
    const max = Number(maxIterDraft.value)
    if (Number.isFinite(max) && max > 0) patch.maxIterations = clamp(max, 1, 10_000)
  } else {
    patch.expression = expressionDraft.value.trim()
  }
  store.updateControl(props.selectedKey, patch)
}

function openBodyEditor(): void {
  if (!props.selectedKey) return
  // 只有循环节点有循环体可编辑；条件节点的配置就在下方表单，不需要子画布
  if (controlConfig.value?.type !== 'for') return
  emit('openBody', props.selectedKey)
}

const bodyCount = computed(() => controlConfig.value?.body?.nodes.length ?? 0)

/* ---------------- 节点操作 ---------------- */

function openWorkflow(): void {
  if (!state.value) return
  // 循环节点：进入循环体编辑覆盖层
  if (state.value.kind === 'control') {
    openBodyEditor()
    return
  }
  // 子项目：直接进入被嵌套项目的编排画布
  if (state.value.kind === 'project') {
    if (state.value.projectId) void router.push(`/project/${state.value.projectId}`)
    return
  }
  // 带上项目上下文：编辑器据此展示「上游节点输出」面板，可拖拽引用上游数据
  void router.push({
    path: `/workflow/${state.value.workflowId}`,
    query: { project: store.project?.id, node: props.selectedKey }
  })
}

function removeSelected(): void {
  if (props.selectedKey) emit('remove', props.selectedKey)
}

function isPlainObject(value: unknown): boolean {
  return !!value && typeof value === 'object'
}

/* 反复出现的结构类名收敛成常量：UnoCSS 扫描的是文件文本，script 里的完整类名同样会被收集 */
const BLOCK_CLASS =
  'mt-[16px] border-t pt-[14px] first:mt-0 first:border-t-0 first:pt-0 [border-color:var(--border-subtle)]'
const BLOCK_TITLE_CLASS = 'mb-[8px] text-[11px] font-600 text-2'
const MUTED_CLASS = 'm-0 mt-[8px] text-[11px] text-3'
const JSON_BOX_CLASS =
  'max-h-[260px] overflow-auto border border-hairline rounded-[var(--r-card)] bg-[var(--surface-sunken)] px-[10px] py-[8px]'
const OUTPUT_EMPTY_CLASS =
  'flex items-center gap-[6px] rounded-[var(--r-card)] border border-dashed border-hairline px-[12px] py-[10px] text-[11px] text-3'
</script>

<template>
  <aside class="flex flex-none flex-col min-h-0 border-l border-hairline surface-panel">
    <header class="flex h-[34px] flex-none items-center border-b border-hairline px-[10px]">
      <UiSegmented
        v-model="tab"
        size="sm"
        :items="[
          { value: 'node', label: t('project.inspector.tabNode'), disabled: !selectedKey },
          { value: 'project', label: t('project.inspector.tabProject') }
        ]"
      />
    </header>

    <div class="flex-1 min-h-0 p-[12px] scroll-area">
      <!-- ============ 节点详情 ============ -->
      <template v-if="tab === 'node' && state">
        <section :class="BLOCK_CLASS">
          <div class="flex items-center justify-between gap-[8px]">
            <h3 class="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-[13px] font-600 text-1" :title="state.name">{{ state.name }}</h3>
            <UiBadge size="sm" :tone="STATUS_TONE[nodeStatus]">
              <UiStatusDot :status="nodeStatus" :size="6" />
              {{ STATUS_LABEL[nodeStatus] }}
            </UiBadge>
          </div>
          <div class="mt-[10px] flex items-center gap-[6px]">
            <!-- 条件节点不显示此按钮：条件配置表单就在下方，点了反而会打开空的循环体编辑器 -->
            <UiButton v-if="!(isControl && controlConfig?.type === 'if')" variant="secondary" size="sm" icon="pen-line" @click="openWorkflow">
              {{ isControl ? t('project.inspector.control.editBody') : state.kind === 'project' ? t('project.inspector.openProject') : t('project.inspector.editWorkflow') }}
            </UiButton>
            <UiIconButton
              icon="trash"
              size="sm"
              :title="t('project.inspector.removeTooltip')"
              @click="removeSelected"
            />
          </div>
          <p
            v-if="step?.durationMs != null"
            :class="[MUTED_CLASS, 'font-[var(--font-mono)]']"
          >
            {{ t('project.inspector.runDuration', { duration: formatDuration(step.durationMs) }) }}
          </p>
        </section>

        <!-- 控制节点配置：循环（迭代表达式） / 条件（分支表达式） -->
        <section v-if="isControl && controlConfig" :class="BLOCK_CLASS">
          <h4 :class="BLOCK_TITLE_CLASS">{{ controlConfig.type === 'if' ? t('project.inspector.control.ifConfigTitle') : t('project.inspector.control.loopConfigTitle') }}</h4>
          <UiField :label="controlConfig.type === 'if' ? t('project.inspector.control.ifExprLabel') : t('project.inspector.control.loopItemsLabel')" :hint="t('project.inspector.control.exprHint')">
            <UiInput
              :model-value="controlConfig.type === 'if' ? expressionDraft : itemsDraft"
              mono fill
              :placeholder="controlConfig.type === 'if' ? 'input.done.count > 0' : 'input.result.rows'"
              @update:model-value="(value: string) => { if (controlConfig?.type === 'if') expressionDraft = value; else itemsDraft = value; queueControlSave() }"
            />
          </UiField>
          <UiField :label="t('project.inspector.control.nameLabel')" :hint="t('project.inspector.control.nameHint')">
            <UiInput v-model="controlNameDraft" fill :placeholder="t('project.inspector.control.namePlaceholder')" @update:model-value="queueControlSave" />
          </UiField>
          <template v-if="controlConfig.type === 'for'">
            <UiField :label="t('project.inspector.control.maxIterLabel')" :hint="t('project.inspector.control.maxIterHint')">
              <UiInput v-model="maxIterDraft" mono fill @update:model-value="queueControlSave" />
            </UiField>
            <label class="mt-[8px] flex cursor-pointer items-start gap-[8px] text-[11px] leading-[1.5] text-2">
              <input
                type="checkbox"
                class="mt-[2px] size-[13px] accent-[var(--accent)]"
                :checked="!!controlConfig.continueOnError"
                @change="store.updateControl(props.selectedKey ?? '', { continueOnError: ($event.target as HTMLInputElement).checked }); queueControlSave()"
              />
              <span>{{ t('project.inspector.control.continueOnFail') }}<br /><span class="text-3">{{ t('project.inspector.control.continueOnFailOff') }}</span></span>
            </label>
            <div class="mt-[10px] flex items-center rounded-[var(--r-card)] border border-hairline px-[10px] py-[8px]">
              <div class="min-w-0">
                <p class="m-0 text-[11px] font-600 text-1">{{ t('project.inspector.control.bodyTitle') }}</p>
                <p class="m-0 mt-[2px] text-[11px] text-3">{{ t('project.inspector.control.bodyCount', { count: bodyCount }) }}</p>
              </div>
            </div>
          </template>
          <p v-else class="m-0 mt-[10px] text-[11px] leading-[1.6] text-3">
            {{ t('project.inspector.control.ifNote') }}
          </p>
        </section>

        <!-- 输出：节点卡运行按钮的查看入口（画布节点不再展示输入，输出统一在右侧看） -->
        <section :class="BLOCK_CLASS">
          <div class="flex items-center justify-between gap-[8px]">
            <h4 :class="BLOCK_TITLE_CLASS">{{ t('project.inspector.blockOutput') }}</h4>
            <UiIconButton
              v-if="step?.output != null && hasTableData(step.output)"
              icon="grid-2"
              size="xs"
              :title="t('common.jsonTable.tableView')"
              @click="openTable(state?.name ?? '', step.output)"
            />
          </div>
          <div v-if="step && step.status === 'success' && step.output != null" :class="JSON_BOX_CLASS">
            <JsonTree :data="step.output" :expand-depth="2" />
          </div>
          <div v-else-if="step && step.status === 'success'" :class="OUTPUT_EMPTY_CLASS">
            {{ t('project.inspector.noData') }}
          </div>
          <div v-else-if="step && step.status === 'running'" :class="[OUTPUT_EMPTY_CLASS, 'text-2']">
            <UiIcon name="spinner" class="animate-spin" />
            {{ t('project.inspector.runningOutput') }}
          </div>
          <div v-else :class="OUTPUT_EMPTY_CLASS">
            {{ t('project.inspector.noOutput') }}
          </div>
        </section>

        <!-- 失败详情：验收要求「错误详情可查」 -->
        <section v-if="step && (step.status === 'failed' || step.status === 'skipped')" :class="BLOCK_CLASS">
          <h4 :class="BLOCK_TITLE_CLASS">{{ t('project.inspector.failDetail') }}</h4>
          <UiInlineError
            icon="exclamation-circle"
            :message="step.error || t('project.inspector.runFailed')"
            :detail="step.stack"
          />

          <h4 :class="BLOCK_TITLE_CLASS">{{ t('project.inspector.contextSnapshot') }}</h4>
          <div v-if="isPlainObject(step.inputs)" :class="JSON_BOX_CLASS">
            <JsonTree :data="step.inputs" :expand-depth="2" />
          </div>
          <p v-else :class="MUTED_CLASS">{{ t('project.inspector.noInputs') }}</p>
        </section>

        <section :class="BLOCK_CLASS">
          <h4 :class="BLOCK_TITLE_CLASS">{{ t('project.inspector.reference') }}</h4>
          <dl class="m-0 grid grid-cols-[76px_minmax(0,1fr)] gap-x-[10px] gap-y-[6px] text-[11px] [&_dd]:m-0 [&_dd]:text-2 [&_dt]:whitespace-nowrap [&_dt]:text-3">
            <dt>{{ state.kind === 'project' ? t('project.inspector.refProject') : t('project.inspector.refWorkflow') }}</dt>
            <dd
              class="truncate font-[var(--font-mono)]"
              :title="String(state.kind === 'project' ? state.projectId : state.workflowId)"
            >
              {{ state.kind === 'project' ? state.projectId : state.workflowId }}
            </dd>
            <dt>{{ t('project.inspector.refNodeKey') }}</dt>
            <dd class="truncate font-[var(--font-mono)]" :title="state.nodeKey">{{ state.nodeKey }}</dd>
            <dt>{{ t('project.inspector.refVersion') }}</dt>
            <dd>
              {{ state.kind === 'workflow' ? t('project.inspector.followDraftFull') : t('project.inspector.projectFollowsOwnStatus') }}
            </dd>
            <dt>{{ t('project.inspector.refUpdated') }}</dt>
            <dd>{{ state.workflow ? formatRelative(state.workflow.updatedAt) : '—' }}</dd>
          </dl>
        </section>

        <section :class="BLOCK_CLASS">
          <h4 :class="BLOCK_TITLE_CLASS">{{ t('project.inspector.portsTitle') }}</h4>
          <div class="flex flex-col gap-[4px]">
            <div class="grid grid-cols-[34px_minmax(0,1fr)_auto] items-center gap-[8px] rounded-[var(--r-chip)] bg-subtle px-[8px] py-[5px] text-[11px]">
              <span class="text-[11px] text-3">{{ t('project.inspector.portIn') }}</span>
              <span class="overflow-hidden text-ellipsis whitespace-nowrap text-1">{{ t('project.inspector.portIn') }}</span>
              <span class="font-[var(--font-mono)] text-[11px] text-3">{{ PORT_TYPE_LABEL.any }}</span>
            </div>
            <div
              v-for="port in state.ports.outputs"
              :key="port.key"
              class="grid grid-cols-[34px_minmax(0,1fr)_auto] items-center gap-[8px] rounded-[var(--r-chip)] bg-subtle px-[8px] py-[5px] text-[11px]"
            >
              <span class="text-[11px] text-3">{{ t('project.inspector.portOut') }}</span>
              <span class="overflow-hidden text-ellipsis whitespace-nowrap text-1">{{ port.label }}</span>
              <span class="flex flex-none items-center gap-[4px]">
                <UiBadge v-if="port.custom" tone="warning" size="sm">{{ t('project.inspector.portCustom') }}</UiBadge>
                <span class="font-[var(--font-mono)] text-[11px] text-3">{{ PORT_TYPE_LABEL[port.dataType] }}</span>
              </span>
            </div>
          </div>
          <p :class="[MUTED_CLASS, 'leading-[1.5]']">
            {{ t('project.inspector.portsNote') }}
          </p>
        </section>

        <section v-if="step && step.logs.length" :class="BLOCK_CLASS">
          <h4 :class="BLOCK_TITLE_CLASS">{{ t('project.inspector.stepLogs') }}</h4>
          <div class="max-h-[200px] overflow-auto font-[var(--font-mono)] text-[11px] leading-[1.6]">
            <div v-for="(line, index) in step.logs" :key="index" class="break-words py-[1px] text-2">{{ line }}</div>
          </div>
        </section>

        <section v-if="nodeIssues.length" :class="BLOCK_CLASS">
          <h4 :class="BLOCK_TITLE_CLASS">{{ t('project.inspector.issuesTitle') }}</h4>
          <div
            v-for="issue in nodeIssues"
            :key="issue.message"
            class="flex w-full gap-[7px] border rounded-[var(--r-chip)] px-[9px] py-[8px] text-left text-[11px] leading-[1.45] [font-family:inherit]"
            :class="issue.level === 'error'
              ? '!border-[var(--state-danger)] bg-[var(--state-danger-soft)] text-1'
              : '!border-[var(--state-warning)] bg-[var(--state-warning-soft)] text-1'"
          >
            <UiIcon :name="issue.level === 'error' ? 'times-circle' : 'exclamation-triangle'" />
            <span class="min-w-0 break-words">{{ issue.message }}</span>
          </div>
        </section>
      </template>

      <!-- ============ 项目设置 ============ -->
      <template v-else>
        <section :class="BLOCK_CLASS">
          <div class="flex items-center justify-between gap-[8px]">
            <h3 class="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-[13px] font-600 text-1">{{ t('project.inspector.settingsTitle') }}</h3>
            <UiBadge size="sm" :tone="store.status === 'published' ? 'inverse' : 'muted'">
              {{ projectStatusLabel }}
            </UiBadge>
          </div>
          <p :class="[MUTED_CLASS, 'leading-[1.5]']">
            {{ t('project.inspector.overview', { nodes: store.canvas.nodes.length, edges: store.canvas.edges.length }) }}
            <template v-if="runId">{{ t('project.inspector.recentRun', { id: runId }) }}</template>
          </p>
        </section>

        <section :class="BLOCK_CLASS">
          <UiField :label="t('project.inspector.nameLabel')">
            <UiInput v-model="nameDraft" block @enter="saveName" @blur="saveName" />
          </UiField>
          <UiField :label="t('project.inspector.descLabel')" :hint="t('project.inspector.descHint')">
            <UiInput
              v-model="descDraft"
              block
              :placeholder="t('project.inspector.descPlaceholder')"
              @enter="saveDescription"
              @blur="saveDescription"
            />
          </UiField>
        </section>

        <section :class="BLOCK_CLASS">
          <h4 :class="BLOCK_TITLE_CLASS">{{ t('project.inspector.triggerTitle') }}</h4>
          <UiSegmented
            v-model="trigger"
            size="sm"
            block
            :items="[
              { value: 'manual', label: t('project.inspector.triggerManual') },
              { value: 'cron', label: t('project.inspector.triggerCron') }
            ]"
          />
          <p v-if="scheduleHint" :class="[MUTED_CLASS, 'leading-[1.5]']">{{ scheduleHint }}</p>

          <template v-if="trigger === 'cron'">
            <!-- 排期显式开关：定义了 cron 不等于自动运行，打开才进调度队列 -->
            <div class="mb-[10px] flex items-center justify-between gap-[10px] rounded-[var(--r-field)] border border-hairline px-[12px] py-[8px]">
              <div class="min-w-0">
                <p class="m-0 text-[12px] font-500 text-1">{{ t('project.inspector.scheduleEnable') }}</p>
                <p class="m-0 mt-[2px] text-[10.5px] leading-[1.45] text-3">{{ t('project.inspector.scheduleEnableHint') }}</p>
              </div>
              <UiToggle
                :model-value="scheduleEnabled"
                :label="t('project.inspector.scheduleEnable')"
                @update:model-value="setScheduleEnabled"
              />
            </div>
            <!-- 可视化生成器：分/时/日/月/周 逐项配置，产出的仍是标准 5 段表达式 -->
            <UiField :label="t('project.inspector.cronBuilderLabel')" :hint="t('project.inspector.cronBuilderHint')">
              <UiCronBuilder :model-value="cronDraft" @update:model-value="onCronInput" />
            </UiField>

            <UiField :label="t('project.inspector.cronExprLabel')" :hint="t('project.inspector.cronExprHint')">
              <UiInput
                :model-value="cronDraft"
                mono
                block
                placeholder="0 9 * * 1-5"
                @update:model-value="onCronInput"
              />
            </UiField>

            <UiField :label="t('project.inspector.templatesLabel')" :hint="t('project.inspector.templatesHint')">
              <UiSelect
                :model-value="''"
                block
                :placeholder="t('project.inspector.chooseTemplate')"
                :options="templateOptions"
                @update:model-value="applyTemplate"
              />
            </UiField>

            <div class="my-[10px] flex flex-col gap-[6px]">
              <template v-if="preview?.valid">
                <div class="grid grid-cols-[62px_minmax(0,1fr)] items-baseline gap-[8px] text-[11px]">
                  <span class="whitespace-nowrap text-3">{{ t('project.inspector.triggerDescLabel') }}</span>
                  <span class="break-words text-2">{{ cronText }}</span>
                </div>
                <div class="grid grid-cols-[62px_minmax(0,1fr)] items-baseline gap-[8px] text-[11px]">
                  <span class="whitespace-nowrap text-3">{{ t('project.inspector.upcomingLabel') }}</span>
                  <span class="break-words font-[var(--font-mono)] text-2">
                    {{ preview.times.map((time) => formatTime(time).slice(5, 16)).join(' · ') }}
                  </span>
                </div>
              </template>
              <div
                v-else-if="preview && !preview.valid"
                class="flex w-full gap-[7px] border rounded-[var(--r-chip)] px-[9px] py-[8px] text-left text-[11px] leading-[1.45] !border-[var(--state-danger)] bg-[var(--state-danger-soft)] text-1 [font-family:inherit]"
              >
                <UiIcon name="times-circle" />
                <span class="min-w-0 break-words">{{ preview.error }}</span>
              </div>
            </div>

            <UiField :label="t('project.inspector.timezoneLabel')" :hint="t('project.inspector.timezoneHint')">
              <UiInput
                :model-value="tzDraft"
                mono
                block
                :placeholder="t('project.inspector.systemTimezone')"
                @update:model-value="onTimezoneInput"
                @blur="onTimezoneInput(tzDraft)"
              />
            </UiField>

            <div class="grid grid-cols-[62px_minmax(0,1fr)] items-baseline gap-[8px] text-[11px]">
              <span class="whitespace-nowrap text-3">{{ t('project.inspector.nextRunLabel') }}</span>
              <span class="break-words font-[var(--font-mono)] text-2">
                <template v-if="nextRun">
                  {{ formatTime(nextRun) }}（{{ formatRelative(nextRun) }}）
                </template>
                <template v-else>{{ t('project.inspector.notScheduled') }}</template>
              </span>
            </div>
            <div v-if="lastRun" class="grid grid-cols-[62px_minmax(0,1fr)] items-baseline gap-[8px] text-[11px]">
              <span class="whitespace-nowrap text-3">{{ t('project.inspector.lastRunLabel') }}</span>
              <span class="break-words font-[var(--font-mono)] text-2">
                {{ formatTime(lastRun) }}（{{ formatRelative(lastRun) }}）
              </span>
            </div>
          </template>
        </section>

        <section :class="BLOCK_CLASS">
          <h4 :class="BLOCK_TITLE_CLASS">{{ t('project.inspector.quotaTitle') }}</h4>
          <div class="flex flex-col gap-[8px]">
            <UiField :label="t('project.inspector.memoryLabel')" inline>
              <UiInput
                size="sm"
                type="number"
                :model-value="String(quota.maxMemoryMB)"
                @update:model-value="setQuota('maxMemoryMB', Number($event))"
              />
            </UiField>
            <UiField :label="t('project.inspector.browsersLabel')" inline>
              <UiInput
                size="sm"
                type="number"
                :model-value="String(quota.maxBrowsers)"
                @update:model-value="setQuota('maxBrowsers', Number($event))"
              />
            </UiField>
            <UiField :label="t('project.inspector.pagesLabel')" inline>
              <UiInput
                size="sm"
                type="number"
                :model-value="String(quota.maxPages)"
                @update:model-value="setQuota('maxPages', Number($event))"
              />
            </UiField>
          </div>
          <p :class="[MUTED_CLASS, 'leading-[1.5]']">{{ t('project.inspector.quotaNote') }}</p>
        </section>

        <section :class="BLOCK_CLASS">
          <h4 :class="BLOCK_TITLE_CLASS">{{ t('project.inspector.retryTitle') }}</h4>
          <div class="flex flex-col gap-[8px]">
            <UiField :label="t('project.inspector.retryCountLabel')" inline>
              <UiInput
                size="sm"
                type="number"
                :model-value="String(retryPolicy.count)"
                @update:model-value="setRetryCount(Number($event))"
              />
            </UiField>
            <UiField :label="t('project.inspector.retryIntervalLabel')" inline>
              <UiInput
                size="sm"
                type="number"
                :model-value="String(retryPolicy.intervalMs)"
                @update:model-value="setRetryIntervalMs(Number($event))"
              />
            </UiField>
            <UiField :label="t('project.inspector.minIntervalLabel')" inline>
              <UiInput
                size="sm"
                type="number"
                :model-value="String(minIntervalSec)"
                @update:model-value="setMinIntervalSec(Number($event))"
              />
            </UiField>
            <UiField :label="t('project.inspector.failurePolicyLabel')" inline>
              <UiSegmented
                size="sm"
                :model-value="failurePolicy"
                :items="failurePolicyOptions"
                @update:model-value="setFailurePolicy(String($event))"
              />
            </UiField>
          </div>
          <p :class="[MUTED_CLASS, 'leading-[1.5]']">{{ t('project.inspector.failurePolicyNote') }}</p>
          <p :class="[MUTED_CLASS, 'leading-[1.5]']">{{ t('project.inspector.retryNote') }}</p>
        </section>

        <section :class="BLOCK_CLASS">
          <h4 :class="BLOCK_TITLE_CLASS">{{ t('project.inspector.checklistTitle') }}</h4>
          <div v-if="store.issues.length" class="flex flex-col gap-[6px]">
            <UiButton
              v-for="issue in store.issues"
              :key="issue.message"
              variant="bare"
              class="flex w-full cursor-pointer gap-[7px] border rounded-[var(--r-chip)] px-[9px] py-[8px] text-left text-[11px] leading-[1.45] hover:!border-[var(--text-tertiary)]"
              :class="issue.level === 'error'
                ? '!border-[var(--state-danger)] bg-[var(--state-danger-soft)] text-1'
                : '!border-[var(--state-warning)] bg-[var(--state-warning-soft)] text-1'"
              @click="issue.nodeKey && emit('select', issue.nodeKey)"
            >
              <UiIcon :name="issue.level === 'error' ? 'times-circle' : 'exclamation-triangle'" />
              <span class="min-w-0 break-words">{{ issue.message }}</span>
            </UiButton>
          </div>
          <UiEmpty
            v-else
            compact
            icon="check-circle"
            :title="t('project.inspector.checkOk')"
            :description="t('project.inspector.checkOkDesc')"
          />
        </section>
      </template>
    </div>

    <JsonTableDialog
      :open="tableOpen"
      :title="tableTitle"
      :data="tableData"
      @close="tableOpen = false"
    />
  </aside>
</template>
