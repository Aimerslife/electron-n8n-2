<script setup lang="ts">
/**
 * M6 项目编排画布页。
 *
 * 页面职责是「编排 + 观测」，不承载任何执行逻辑：
 *  - 左侧工作流库 → 拖入/点击添加节点，库空或需要新流时可就地新增（选类型 → 创建 → 入画布）；
 *  - 中间画布 → 连线、拆卸、按运行状态着色；
 *  - 右侧检查器 → 节点引用与端口 / 项目设置与校验清单；
 *  - 底部输出面板 → 各环节数据（可拖拽高度，默认在测试运行时自动展开）。
 *
 * 运行数据有两个来源：实时事件流（跑的过程中）与运行记录（跑完后取完整数据）。
 * 这里刻意订阅自己的事件流，而不复用 run store 的 timeline —— timeline 有 300 条上限，
 * 编排运行的内层步骤事件很容易把外层的环节事件挤掉。
 */
import type { NodeStatus, ProjectIssue, RunEvent, RunStatus, WorkflowType } from '@shared/types'
import ContextBar from '@/components/shell/ContextBar.vue'
import SplitHandle from '@/components/shell/SplitHandle.vue'
import ProjectPalette from '@/components/project/ProjectPalette.vue'
import ProjectCanvas from '@/components/project/ProjectCanvas.vue'
import ProjectInspector from '@/components/project/ProjectInspector.vue'
import ProjectOutputPanel from '@/components/project/ProjectOutputPanel.vue'
import UiBadge from '@/ui/UiBadge.vue'
import UiButton from '@/ui/UiButton.vue'
import UiChip from '@/ui/UiChip.vue'
import UiDialog from '@/ui/UiDialog.vue'
import UiEmpty from '@/ui/UiEmpty.vue'
import UiField from '@/ui/UiField.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiIcon from '@/ui/UiIcon.vue'
import UiLoading from '@/ui/UiLoading.vue'
import UiInput from '@/ui/UiInput.vue'
import type { IconName } from '@/ui/icons'
import { useProjectStore } from '@/stores/project'
import { useRunStore } from '@/stores/run'
import { useUiStore } from '@/stores/ui'
import { useWorkflowStore } from '@/stores/workflow'
import { api, ev, onEvent } from '@/lib/api'
import {
  nodeRunKey,
  stepStatesFromDetail,
  stepStatesFromEvents,
  toStepList,
  type StepRunState
} from '@/lib/project-run'
import { formatRelative, formatTime } from '@/lib/format'
import { useI18n } from 'vue-i18n'

type RunUiStatus = 'idle' | 'running' | 'success' | 'failed' | 'stopped'

const route = useRoute()
const router = useRouter()
const store = useProjectStore()
const run = useRunStore()
const ui = useUiStore()
const workflowStore = useWorkflowStore()
const { t } = useI18n()

const projectId = computed(() => String(route.params.id ?? ''))
const loading = ref(true)
const notFound = ref(false)
const selectedKey = ref<string | null>(null)
const inspectorWidth = ref(320)
const outputOpen = ref(false)
const outputHeight = ref(240)

/* ---------------- 运行状态 ---------------- */

const activeRunId = ref<string | null>(null)
/** 本次运行是测试还是正式：只影响文案与项目状态（正式运行不改 draft→tested） */
const activeIsTest = ref(true)
const runStatus = ref<RunUiStatus>('idle')
const runDuration = ref<number | null>(null)
const runError = ref<string | null>(null)
const liveEvents = ref<RunEvent[]>([])
const detailedSteps = ref<StepRunState[] | null>(null)
let offRunEvent: (() => void) | null = null

const canvasNodes = computed(() =>
  store.canvas.nodes.map((node) => ({
    nodeKey: node.nodeKey,
    name: store.stateOf(node.nodeKey)?.name ?? node.nodeKey
  }))
)
const canvasKeys = computed(() => new Set(canvasNodes.value.map((node) => node.nodeKey)))

const steps = computed<StepRunState[]>(() => {
  if (detailedSteps.value) return detailedSteps.value
  if (!activeRunId.value) return toStepList(new Map<string, StepRunState>(), canvasNodes.value)
  const live = stepStatesFromEvents(
    liveEvents.value.filter((event) => event.runId === activeRunId.value),
    canvasKeys.value
  )
  return toStepList(live, canvasNodes.value)
})

const statuses = computed<Record<string, NodeStatus>>(() => {
  const map: Record<string, NodeStatus> = {}
  for (const node of canvasNodes.value) map[node.nodeKey] = 'pending'
  for (const step of steps.value) map[step.nodeKey] = step.status
  return map
})

const errors = computed<Record<string, string | null>>(() => {
  const map: Record<string, string | null> = {}
  for (const step of steps.value) map[step.nodeKey] = step.error
  return map
})

const running = computed(() => runStatus.value === 'running')
const failedSteps = computed(() => steps.value.filter((step) => step.status === 'failed'))

const statusLabel = computed(() => {
  const status = store.status
  return status === 'published'
    ? t('project.inspector.published')
    : status === 'tested'
      ? t('project.inspector.tested')
      : t('project.inspector.draft')
})

/* ---------------- 加载 ---------------- */

async function load(): Promise<void> {
  loading.value = true
  notFound.value = false
  try {
    const project = await store.load(projectId.value)
    if (!project) {
      notFound.value = true
      return
    }
    selectedKey.value = null
    await loadRecordedRun(project.lastTestRunId)
  } finally {
    loading.value = false
  }
}

/** 回填最近一次测试运行：画布重开后输出面板不该是空的 */
async function loadRecordedRun(runId: string | null): Promise<void> {
  resetRunState()
  if (!runId) return
  const detail = await api.log.detail(runId).catch(() => null)
  if (!detail) return
  activeRunId.value = runId
  runStatus.value = normalizeStatus(detail.record.status)
  runDuration.value = detail.record.durationMs
  runError.value = detail.record.error?.message ?? null
  detailedSteps.value = toStepList(
    stepStatesFromDetail(detail.record, detail.events, canvasKeys.value),
    canvasNodes.value
  )
  outputOpen.value = true
}

function normalizeStatus(status: RunStatus): RunUiStatus {
  if (status === 'success' || status === 'failed' || status === 'stopped') return status
  return status === 'running' || status === 'paused' || status === 'queued' ? 'running' : 'idle'
}

function resetRunState(): void {
  activeRunId.value = null
  runStatus.value = 'idle'
  runDuration.value = null
  runError.value = null
  liveEvents.value = []
  detailedSteps.value = null
}

onMounted(async () => {
  offRunEvent = onEvent(ev.runEvent, (event) => {
    if (event.runId !== activeRunId.value) return
    liveEvents.value = [...liveEvents.value.slice(-1500), event]
    if (event.type === 'run:end') void finishRun(event)
  })
  await load()
})

onBeforeUnmount(() => {
  offRunEvent?.()
  offRunEvent = null
})

watch(projectId, () => void load())

// 画布上被删掉的节点不能继续当选中项
watch(
  () => store.canvas.nodes.length,
  () => {
    if (selectedKey.value && !store.canvas.nodes.some((node) => node.nodeKey === selectedKey.value)) {
      selectedKey.value = null
    }
  }
)

async function finishRun(event: RunEvent): Promise<void> {
  runStatus.value =
    event.status === 'success' || event.status === 'failed' || event.status === 'stopped'
      ? event.status
      : 'stopped'
  runDuration.value = event.durationMs ?? null
  runError.value = event.message ?? null

  // 取完整数据（事件里的 payload 是摘要，会被引擎按 2000 字符截断）
  if (activeRunId.value) {
    const detail = await api.log.detail(activeRunId.value).catch(() => null)
    if (detail) {
      detailedSteps.value = toStepList(
        stepStatesFromDetail(detail.record, detail.events, canvasKeys.value),
        canvasNodes.value
      )
    }
  }

  // 项目状态（draft → tested / lastTestRunId）由主进程回填，这里同步一下
  const project = await api.project.get(projectId.value).catch(() => null)
  if (project) store.project = project

  if (runStatus.value === 'success') {
    if (activeIsTest.value) {
      ui.toast(t('project.view.toasts.testRunSuccess'), 'success', t('project.view.toasts.testRunSuccessDetail'))
    } else {
      ui.toast(t('project.view.toasts.formalDone'), 'success', t('project.view.toasts.formalDoneDetail'))
    }
  } else if (runStatus.value === 'failed') {
    ui.toast(
      activeIsTest.value ? t('project.view.toasts.testRunFailed') : t('project.view.toasts.formalRunFailed'),
      'danger',
      runError.value ?? t('project.view.toasts.failDetail')
    )
    if (failedSteps.value.length) selectedKey.value = failedSteps.value[0].nodeKey
  }
}

/* ---------------- 操作 ---------------- */

function select(nodeKey: string): void {
  selectedKey.value = nodeKey || null
}

function addWorkflow(workflowId: string): void {
  const index = store.canvas.nodes.length
  const nodeKey = store.addNode(workflowId, { x: 80 + index * 32, y: 80 + index * 28 })
  if (nodeKey) {
    selectedKey.value = nodeKey
  }
}

/** 画布内按 Del 删除节点块：与右侧检查器的「移除节点」同一套语义（连带删掉相关连线） */
function removeNode(nodeKey: string): void {
  if (!nodeKey) return
  store.removeNode(nodeKey)
  if (selectedKey.value === nodeKey) selectedKey.value = null
  ui.toast(t('project.inspector.nodeRemoved'), 'neutral')
}

/* ---------------- 新增工作流（编排内直建） ---------------- */

const TYPE_META = computed<Record<WorkflowType, { label: string; icon: IconName; hint: string }>>(() => ({
  page: { label: t('project.workflowTypes.page'), icon: 'globe', hint: t('project.view.typeHints.page') },
  http: { label: t('project.workflowTypes.http'), icon: 'arrow-right-arrow-left', hint: t('project.view.typeHints.http') },
  script: { label: t('project.workflowTypes.script'), icon: 'code', hint: t('project.view.typeHints.script') }
}))

const createOpen = ref(false)
const creating = ref(false)
const createForm = ref<{ name: string; type: WorkflowType; description: string }>({
  name: '',
  type: 'http',
  description: ''
})

function openCreate(): void {
  // 编排场景默认请求流：数据流方向一般是 请求 → 加工 → 页面
  createForm.value = { name: '', type: 'http', description: '' }
  createOpen.value = true
}

async function submitCreate(): Promise<void> {
  if (!createForm.value.name.trim()) {
    ui.toast(t('project.view.toasts.nameRequired'), 'warning')
    return
  }
  creating.value = true
  try {
    const created = await workflowStore.create({
      name: createForm.value.name.trim(),
      type: createForm.value.type,
      description: createForm.value.description.trim() || null
    })
    createOpen.value = false
    // addNode 只认工作流库里有的条目，先刷新库再入画布
    await store.refreshWorkflows()
    addWorkflow(created.id)
    ui.toast(t('project.view.toasts.created', { name: created.name }), 'success', t('project.view.toasts.createdDetail'))
  } catch (error) {
    ui.toast(t('project.view.toasts.createFailed'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    creating.value = false
  }
}

/**
 * 测试运行。顶部按钮照旧自动展开底部输出面板（全图运行）；
 * 节点卡上的运行按钮传 stopAtNodeKey —— 只执行到该节点为止（含全部上游），下游不跑。
 * 面板只自动展开、不自动收起：收起必须是用户自己的操作。
 */
async function testRun(openOutput = true, stopAtNodeKey?: string): Promise<void> {
  // 先落盘再运行：保证跑的就是屏幕上看到的这一版
  await store.save()
  await store.refreshValidation()
  if (store.errorCount > 0) {
    const first = store.issues.find((issue) => issue.level === 'error')
    ui.toast(t('project.view.toasts.validationFailed'), 'warning', first?.message ?? t('project.view.toasts.validationDetail'))
    return
  }

  resetRunState()
  activeIsTest.value = true
  runStatus.value = 'running'
  if (openOutput) outputOpen.value = true
  try {
    const runId = await run.start({
      projectId: projectId.value,
      isTest: true,
      trigger: 'manual',
      stopAtNodeKey
    })
    activeRunId.value = runId
  } catch (error) {
    runStatus.value = 'failed'
    runError.value = error instanceof Error ? error.message : String(error)
    ui.toast(t('project.view.toasts.startFailed'), 'danger', runError.value)
  }
}

/**
 * 正式运行（M1「开始」的手动入口）。
 *
 * 与测试运行的差别只在数据源与落库语义：正式运行跑**发布快照**，
 * 并且不改项目状态（draft→tested 只由测试运行决定）。此前只有 cron 能触发正式运行，
 * 用户想立刻跑一次已发布项目只能等排期，是个明显的缺口。
 */
async function formalRun(): Promise<void> {
  if (store.status !== 'published') {
    ui.toast(t('project.view.toasts.notPublished'), 'warning', t('project.view.toasts.notPublishedDetail'))
    return
  }
  await store.save()
  await store.refreshValidation()
  if (store.errorCount > 0) {
    const first = store.issues.find((issue) => issue.level === 'error')
    ui.toast(t('project.view.toasts.validationFailed'), 'warning', first?.message ?? t('project.view.toasts.validationDetail'))
    return
  }
  // 保存这次改动会把已发布项目退回草稿（快照与画布不再一致）：此时不允许按旧快照「正式运行」
  if (store.status !== 'published') {
    ui.toast(t('project.view.toasts.revertedDraft'), 'warning', t('project.view.toasts.revertedDraftDetail'))
    return
  }

  resetRunState()
  activeIsTest.value = false
  runStatus.value = 'running'
  outputOpen.value = true
  try {
    const runId = await run.start({ projectId: projectId.value, isTest: false, trigger: 'manual' })
    activeRunId.value = runId
    ui.toast(t('project.view.toasts.formalStarted'), 'running', t('project.view.toasts.formalStartedDetail'))
  } catch (error) {
    runStatus.value = 'failed'
    runError.value = error instanceof Error ? error.message : String(error)
    ui.toast(t('project.view.toasts.startFailed'), 'danger', runError.value)
  }
}

async function publish(): Promise<void> {
  try {
    await store.publish()
    ui.toast(t('project.view.toasts.published'), 'success', t('project.view.toasts.publishedDetail'))
  } catch (error) {
    ui.toast(t('project.view.toasts.publishFailed'), 'danger', error instanceof Error ? error.message : String(error))
  }
}

function issueSummary(issues: ProjectIssue[]): string {
  return issues.map((issue) => issue.message).join(t('project.view.issueJoin'))
}

/* 节点卡「运行」按钮的落点：选中该节点（右侧检查器切到节点页签），只执行到该节点为止 */
function runFromNode(nodeKey: string): void {
  selectedKey.value = nodeKey
  void testRun(false, nodeKey)
}

provide(nodeRunKey, runFromNode)
</script>

<template>
  <UiLoading v-if="loading" :text="t('project.view.loading')" />

  <UiEmpty v-else-if="notFound" icon="folder" :title="t('project.view.notFoundTitle')"
    :description="t('project.view.notFoundDesc')">
    <UiButton variant="primary" icon="grid-2" @click="router.push('/workspace')">
      {{ t('project.view.backToWorkspace') }}
    </UiButton>
  </UiEmpty>

  <div v-else class="page">
    <ContextBar :title="store.project?.name ?? t('project.view.title')" compact back :breadcrumb="[
      { label: t('editor.common.breadcrumbWorkspace'), to: '/workspace' },
      { label: t('project.view.title') }
    ]" @back="router.push('/workspace')">
      <div class="bar-meta">
        <UiChip size="md" icon="th-large">{{ t('project.view.title') }}</UiChip>
        <UiBadge size="md" :tone="store.status === 'published' ? 'inverse' : 'muted'">
          {{ statusLabel }}
        </UiBadge>
        <button v-if="store.errorCount" class="issue-chip error" :title="issueSummary(store.issues)"
          @click="outputOpen = false">
          <UiIcon name="times-circle" />
          {{ t('project.view.errorCount', { count: store.errorCount }) }}
        </button>
        <span v-else-if="store.warningCount" class="issue-chip warn" :title="issueSummary(store.issues)">
          <UiIcon name="exclamation-triangle" />
          {{ t('project.view.warningCount', { count: store.warningCount }) }}
        </span>
        <span v-else class="issue-chip ok">
          <UiIcon name="check-circle" />
          {{ t('project.view.validOk') }}
        </span>
        <span v-if="store.project?.nextRunAt" class="schedule-chip"
          :title="t('project.view.nextRunTitle', { time: formatTime(store.project.nextRunAt) })">
          <UiIcon name="calendar-clock" />
          {{ t('project.view.nextRunShort', { time: formatTime(store.project.nextRunAt).slice(5, 16) }) }}
        </span>
        <span v-if="store.dirty" class="save-state">{{ t('editor.common.unsaved') }}</span>
        <span v-else class="save-state mono">{{ t('editor.common.saved', { time: formatRelative(store.lastSavedAt) })
          }}</span>
      </div>

      <template #actions>
        <UiIconButton :icon="outputOpen ? 'angle-double-down' : 'angle-double-up'" size="sm" :active="outputOpen"
          :title="t('project.view.outputPanel')" @click="outputOpen = !outputOpen" />
        <UiButton variant="secondary" size="sm" icon="box" :disabled="!store.canPublish" :loading="store.publishing"
          :title="store.canPublish
              ? t('project.view.publishTitle')
              : t('project.view.publishDisabled')
            " @click="publish">
          {{ t('editor.common.publish') }}
        </UiButton>
        <UiButton variant="secondary" size="sm" icon="play-circle" :disabled="store.status !== 'published' || running"
          :title="store.status === 'published'
              ? t('project.view.formalTitle')
              : t('project.view.formalDisabled')
            " @click="formalRun">
          {{ t('project.view.formalRun') }}
        </UiButton>
        <UiButton variant="primary" size="sm" icon="play" :loading="running" @click="testRun()">
          {{ t('editor.common.testRun') }}
        </UiButton>
      </template>
    </ContextBar>

    <div class="body">
      <ProjectPalette :workflows="store.workflows" @add="addWorkflow" @create="openCreate" />

      <div class="center">
        <ProjectCanvas :states="store.nodeStates" :statuses="statuses" :errors="errors" :selected-key="selectedKey"
          @select="select" @remove="removeNode" />

        <template v-if="outputOpen">
          <SplitHandle v-model="outputHeight" orientation="horizontal" :min="150" :max="560" reverse />
          <div class="output" :style="{ height: `${outputHeight}px` }">
            <ProjectOutputPanel :steps="steps" :run-id="activeRunId" :run-status="runStatus" :duration-ms="runDuration"
              :error="runError" @select="select" />
          </div>
        </template>
      </div>

      <SplitHandle v-model="inspectorWidth" :min="280" :max="520" reverse />

      <ProjectInspector :style="{ width: `${inspectorWidth}px` }" :selected-key="selectedKey" :steps="steps"
        :statuses="statuses" :run-id="activeRunId" @select="select" />
    </div>

    <!-- 新增工作流：选一种类型，创建后直接加入画布（不必绕道空间面板） -->
    <UiDialog :open="createOpen" :title="t('project.palette.create')" :description="t('project.view.createDesc')"
      @close="createOpen = false">
      <div class="form">
        <UiField :label="t('datasource.form.type')" required>
          <div class="type-grid">
            <button v-for="(meta, key) in TYPE_META" :key="key" class="type-option"
              :class="{ active: createForm.type === key }" @click="createForm.type = key as WorkflowType">
              <span :class="meta.icon" class="type-icon" />
              <span class="type-label">{{ meta.label }}</span>
              <span class="type-hint">{{ meta.hint }}</span>
            </button>
          </div>
        </UiField>

        <UiField :label="t('datasource.form.name')" required>
          <UiInput v-model="createForm.name" block :placeholder="t('project.view.createNamePlaceholder')"
            @enter="submitCreate" />
        </UiField>

        <UiField :label="t('project.inspector.descLabel')" :hint="t('project.view.descHint')">
          <UiInput v-model="createForm.description" block :placeholder="t('project.view.descPlaceholder')" />
        </UiField>
      </div>

      <template #footer>
        <UiButton variant="secondary" @click="createOpen = false">{{ t('common.cancel') }}</UiButton>
        <UiButton variant="primary" :loading="creating" @click="submitCreate">
          {{ t('project.view.createAndAdd') }}
        </UiButton>
      </template>
    </UiDialog>
  </div>
</template>

<style scoped>
.page {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
}

.bar-meta {
  display: flex;
  align-items: center;
  gap: 8px;
}

.issue-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 25px;
  padding: 0 8px;
  border: none;
  border-radius: var(--r-pill);
  font-family: inherit;
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}

.issue-chip.error {
  background: var(--state-danger-tint);
  color: var(--state-danger-text);
  cursor: pointer;
}

.issue-chip.warn {
  background: var(--state-warning-tint);
  color: var(--state-warning-text);
}

.issue-chip.ok {
  background: var(--surface-chip);
  color: var(--text-tertiary);
}

.save-state {
  font-size: 11px;
  color: var(--text-tertiary);
}

/* 已排期提示：定时项目在工具条上一眼可见「下次什么时候跑」 */
.schedule-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 20px;
  padding: 0 8px;
  border-radius: var(--r-pill);
  background: var(--surface-chip);
  color: var(--text-secondary);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.body {
  display: flex;
  flex: 1;
  min-height: 0;
}

.center {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  min-height: 0;
}

.output {
  flex: none;
  min-height: 0;
  border-top: 1px solid var(--border-default);
}

/* ---- 新增工作流表单（结构与空间面板的新建对话框保持一致） ---- */
.form {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.type-grid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 8px;
}

.type-option {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
  padding: 10px;
  border: 1px solid var(--border-default);
  border-radius: var(--r-card);
  background: var(--surface-panel);
  font-family: inherit;
  text-align: left;
  cursor: pointer;
  transition: border-color var(--t-fast) var(--ease), background var(--t-fast) var(--ease);
}

.type-option:hover {
  border-color: var(--text-tertiary);
}

/* 选项卡片的选中态：Aura 的卡片式单选用「白底 + Ink 描边环」，而不是染实心 */
.type-option.active {
  border-color: var(--surface-inverse);
  background: var(--surface-panel);
  color: var(--text-primary);
  box-shadow: 0 0 0 1px var(--surface-inverse);
}

.type-icon {
  /* 与 WorkspaceView 的类型卡片共用同一档图标尺寸 */
  font-size: var(--icon-lg);
  color: inherit;
}

.type-label {
  font-size: 11px;
  font-weight: 700;
}

.type-hint {
  font-size: 11px;
  line-height: 1.4;
  opacity: 0.65;
}
</style>
