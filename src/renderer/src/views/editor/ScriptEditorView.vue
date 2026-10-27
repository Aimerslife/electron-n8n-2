<script setup lang="ts">
/**
 * M8 数据加工流编辑器。
 * 布局：左 Monaco（沙盒脚本）/ 右可拖拽面板（样例输入 · 运行输出 · 运行日志）。
 * 交互：代码防抖自动保存；测试运行走引擎沙盒，结果按 runId 订阅事件流回填。
 */
import type { NodeStatus, RunEvent, Workflow, WorkflowGraph, WorkflowNode } from '@shared/types'
import { createNodeFromSpec } from '@shared/node-spec'
import ContextBar from '@/components/shell/ContextBar.vue'
import ExprRefPreview from '@/components/editor/ExprRefPreview.vue'
import MonacoEditor from '@/components/common/MonacoEditor.vue'
import { SCRIPT_EXPR_MIME } from '@/lib/expr-drop'
import SplitHandle from '@/components/shell/SplitHandle.vue'
import RenameWorkflowDialog from '@/components/workflow/RenameWorkflowDialog.vue'
import UiButton from '@/ui/UiButton.vue'
import UiChip from '@/ui/UiChip.vue'
import UiInput from '@/ui/UiInput.vue'
import UiSelect from '@/ui/UiSelect.vue'
import UiBadge from '@/ui/UiBadge.vue'
import UiSegmented from '@/ui/UiSegmented.vue'
import UiStatusDot from '@/ui/UiStatusDot.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiEmpty from '@/ui/UiEmpty.vue'
import UiDialog from '@/ui/UiDialog.vue'
import UiIcon from '@/ui/UiIcon.vue'
import { useI18n } from 'vue-i18n'
import { useRunStore } from '@/stores/run'
import { useWorkflowStore } from '@/stores/workflow'
import { useUiStore } from '@/stores/ui'
import { api } from '@/lib/api'
import { deepClone } from '@/lib/clone'
import { formatDuration, formatRelative } from '@/lib/format'
import { findWorkflowContext, loadInputPort } from '@/lib/upstream-refs'

/** 流程节点条的状态描边：静态类名表，避免 `st-${status}` 拼接（UnoCSS 扫不到） */
const NODE_STATUS_BORDER: Partial<Record<NodeStatus, string>> = {
  running: '!border-[var(--state-running)]',
  success: '!border-[var(--state-success)]',
  failed: '!border-[var(--state-danger)]'
}

function statusBorder(status: NodeStatus | undefined): string {
  return status ? NODE_STATUS_BORDER[status] ?? '' : ''
}

const props = defineProps<{ workflow: Workflow }>()
const { t } = useI18n()
const router = useRouter()
const route = useRoute()
const store = useWorkflowStore()
const run = useRunStore()
const ui = useUiStore()

/* ---------------- 图状态（本地编辑 + 防抖落库） ---------------- */
// 注意：props.workflow 来自 Pinia，是响应式 Proxy，必须用 deepClone（structuredClone 会抛 DataCloneError）
const graph = ref<WorkflowGraph>(deepClone(props.workflow.draft))
const activeNodeId = ref<string>(graph.value.nodes[0]?.id ?? '')
const name = ref(props.workflow.name)
const renameOpen = ref(false)
const dirty = ref(false)
const lastSavedAt = ref<string | null>(props.workflow.updatedAt)
const publishing = ref(false)
const sourceOpen = ref(false)
const sourceCode = ref('')
const panelWidth = ref(360)
const panelTab = ref<'input' | 'output' | 'logs'>('output')
const sampleInput = ref('{\n  "items": [1, 2, 3],\n  "site": "example.com"\n}')
const inputError = ref('')

const activeNode = computed(() =>
  graph.value.nodes.find((node) => node.id === activeNodeId.value) ?? null
)

const code = computed({
  get: () => String(activeNode.value?.config.code ?? ''),
  set: (value: string) => {
    if (!activeNode.value) return
    activeNode.value.config.code = value
    dirty.value = true
    scheduleSave()
  }
})

const timeoutMs = computed({
  get: () => Number(activeNode.value?.config.timeoutMs ?? 10000),
  set: (value: number) => {
    if (!activeNode.value) return
    activeNode.value.config.timeoutMs = value
    dirty.value = true
    scheduleSave()
  }
})

/** 内存上限（MB）：0 = 不限制；老节点没有该字段时按 0 处理，保持原有行为 */
const memoryMb = computed({
  get: () => Number(activeNode.value?.config.memoryMb ?? 0),
  set: (value: number) => {
    if (!activeNode.value) return
    activeNode.value.config.memoryMb = Math.max(0, Math.floor(value) || 0)
    dirty.value = true
    scheduleSave()
  }
})

/* ---------------- 数据源读取（加工节点的内置环节） ---------------- */

const dataSourceOptions = ref<Array<{ value: string; label: string }>>([])

async function refreshDataSources(): Promise<void> {
  try {
    const items = await api.datasource.list()
    dataSourceOptions.value = items.map((item) => ({ value: item.id, label: `${item.name}（${item.type}）` }))
  } catch {
    dataSourceOptions.value = []
  }
}

/** 数据源是可选项：下拉里留一条「不使用」，避免必须先建节点才能清空 */
const dataSourceSelectOptions = computed(() => [
  { value: '', label: t('editor.script.dataSourceNone') },
  ...dataSourceOptions.value
])

const dataSourceId = computed({
  get: () => String(activeNode.value?.config.dataSourceId ?? ''),
  set: (value: string) => {
    if (!activeNode.value) return
    activeNode.value.config.dataSourceId = value
    dirty.value = true
    scheduleSave()
  }
})

const maxRows = computed({
  get: () => Number(activeNode.value?.config.maxRows ?? 0),
  set: (value: number) => {
    if (!activeNode.value) return
    activeNode.value.config.maxRows = value
    dirty.value = true
    scheduleSave()
  }
})

let saveTimer: number | undefined

function scheduleSave(): void {
  window.clearTimeout(saveTimer)
  saveTimer = window.setTimeout(() => void save(), 700)
}

async function save(): Promise<void> {
  if (!activeNode.value) return
  try {
    await store.saveGraph(props.workflow.id, graph.value)
    lastSavedAt.value = new Date().toISOString()
    dirty.value = false
  } catch (error) {
    ui.toast(t('editor.script.saveFailed'), 'danger', error instanceof Error ? error.message : String(error))
  }
}

onBeforeUnmount(() => window.clearTimeout(saveTimer))

/* ---------------- 节点增删 ---------------- */
/** 上一个节点的输出端口：数据源输出 data，加工节点输出 result */
function sourceHandleOf(node: WorkflowNode): string {
  return node.type === 'datasource.read' ? 'data' : 'result'
}

function addNode(): void {
  const last = graph.value.nodes[graph.value.nodes.length - 1]
  const created = createNodeFromSpec('script.js', {
    x: 60,
    y: 60 + graph.value.nodes.length * 120
  })
  graph.value.nodes.push(created as WorkflowNode)
  if (last) {
    graph.value.edges.push({
      id: `e_${last.id}_${created.id}`,
      source: last.id,
      sourceHandle: sourceHandleOf(last),
      target: created.id,
      targetHandle: 'input'
    })
  }
  activeNodeId.value = created.id
  dirty.value = true
  void save()
}

/**
 * 旧图兼容：早期的「数据源读取」是独立节点，现在读取内置在 JS 加工节点里。
 * 挂载时把旧节点的配置搬到下游脚本节点并删掉旧节点，
 * 避免老流程在新编辑器里留下一个没有任何意义的空节点。
 */
function migrateLegacyDataSourceNodes(): void {
  let changed = false
  for (const legacy of [...graph.value.nodes]) {
    if (legacy.type !== 'datasource.read') continue
    const edge = graph.value.edges.find((item) => item.source === legacy.id)
    const target = edge ? graph.value.nodes.find((node) => node.id === edge.target) : null
    if (!target || target.type !== 'script.js' || target.config.dataSourceId) continue
    target.config.dataSourceId = legacy.config.dataSourceId ?? ''
    target.config.maxRows = legacy.config.maxRows ?? 0
    graph.value.nodes = graph.value.nodes.filter((node) => node.id !== legacy.id)
    graph.value.edges = graph.value.edges.filter(
      (item) => item.source !== legacy.id && item.target !== legacy.id
    )
    changed = true
  }
  if (!changed) return
  activeNodeId.value = graph.value.nodes[0]?.id ?? ''
  dirty.value = true
  void save()
}

function removeNode(id: string): void {
  graph.value.nodes = graph.value.nodes.filter((node) => node.id !== id)
  graph.value.edges = graph.value.edges.filter((edge) => edge.source !== id && edge.target !== id)
  activeNodeId.value = graph.value.nodes[0]?.id ?? ''
  dirty.value = true
  void save()
}

/* ---------------- 测试运行 ---------------- */
interface ConsoleLine {
  level: 'log' | 'warn' | 'error'
  message: string
  ts: string
}

const activeRunId = ref<string | null>(null)
const running = ref(false)
const consoleLines = ref<ConsoleLine[]>([])
const runStatus = ref<'idle' | 'running' | 'success' | 'failed' | 'stopped'>('idle')
const resultValue = ref<unknown>(null)
const runError = ref<string | null>(null)
const runDuration = ref<number | null>(null)

/**
 * 超限输出：引擎只回 `{ _truncated, bytes, preview }`，preview 是原始 JSON 文本。
 * 直接按文本渲染，不要再 JSON.stringify —— 否则整段会被再转义一层，满屏 `\"`。
 */
const truncatedOutput = computed<{ bytes: number; preview: string } | null>(() => {
  const value = resultValue.value
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if (record._truncated !== true) return null
  return { bytes: Number(record.bytes ?? 0), preview: String(record.preview ?? '') }
})

function formatBytes(bytes: number): string {
  if (!bytes) return t('editor.script.unknownSize')
  return bytes >= 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
    : `${Math.round(bytes / 1024)} KB`
}

/* ---------------- 数据流向视图 ---------------- */

const flowOpen = ref(false)

interface FlowStepView {
  id: string
  name: string
  index: number
  status: NodeStatus | 'idle'
  hasOutput: boolean
  sizeText: string
  shapeText: string
  /** 上游接到本节点的端口名（result / data） */
  incoming: string | null
  /** 本步输出原值（超限时是 preview 文本），用于预览与相邻步对比 */
  value: unknown
  /** 相对上一步的形状变化：项数 / 字段增减 / 类型变化 */
  deltaText: string
}

type ShapeKind = 'array' | 'object' | 'scalar' | 'none'

/** 输出的结构画像：数组看项数与首元素 key，对象看 key 集合 */
function shapeOf(value: unknown): { kind: ShapeKind; count: number; keys: string[] } {
  if (Array.isArray(value)) {
    const first = value.find((item) => item && typeof item === 'object')
    return {
      kind: 'array',
      count: value.length,
      keys: first ? Object.keys(first as Record<string, unknown>) : []
    }
  }
  if (value && typeof value === 'object') {
    const keys = Object.keys(value as Record<string, unknown>)
    return { kind: 'object', count: keys.length, keys }
  }
  if (value === undefined) return { kind: 'none', count: 0, keys: [] }
  return { kind: 'scalar', count: 1, keys: [] }
}

const KIND_LABEL_KEY: Record<ShapeKind, string> = {
  array: 'editor.script.flowKindArray',
  object: 'editor.script.flowKindObject',
  scalar: 'editor.script.flowKindScalar',
  none: 'editor.script.flowKindNone'
}

/** 相邻两步的形状差异：这是「数据被加工成了什么」最直观的信号 */
function describeDelta(previous: unknown, current: unknown): string {
  const before = shapeOf(previous)
  const after = shapeOf(current)
  if (before.kind === 'none' || after.kind === 'none') return ''
  if (before.kind !== after.kind) {
    return t('editor.script.flowDeltaKind', {
      from: t(KIND_LABEL_KEY[before.kind]),
      to: t(KIND_LABEL_KEY[after.kind])
    })
  }
  const parts: string[] = []
  if (after.count !== before.count) {
    parts.push(t('editor.script.flowDeltaCount', { from: before.count, to: after.count }))
  }
  const added = after.keys.filter((key) => !before.keys.includes(key)).length
  const removed = before.keys.filter((key) => !after.keys.includes(key)).length
  if (added || removed) parts.push(t('editor.script.flowDeltaKeys', { added, removed }))
  return parts.join(' · ')
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? ''
  } catch {
    return ''
  }
}

/** 输出的「形状」摘要：一眼看出这一步是数组还是对象、有哪些字段 */
function describeShape(value: unknown): string {
  if (Array.isArray(value)) {
    const first = value[0]
    const keys =
      first && typeof first === 'object'
        ? Object.keys(first as Record<string, unknown>).slice(0, 4).join('、')
        : ''
    return keys
      ? t('editor.script.flowShapeArrayKeys', { count: value.length, keys })
      : t('editor.script.flowShapeArray', { count: value.length })
  }
  if (value && typeof value === 'object') {
    const keys = Object.keys(value as Record<string, unknown>).slice(0, 4)
    return keys.length
      ? t('editor.script.flowShapeObject', { keys: keys.join('、') })
      : t('editor.script.flowShapeEmptyObject')
  }
  if (value === null) return 'null'
  return typeof value
}

/**
 * 数据流：每个节点在上一次运行里产出了什么（体积 + 形状）。
 * 数据来自 run store 里按 `runId:nodeKey` 缓存的 node:success 载荷，
 * 所以没运行过时节点是「尚无输出」，运行过一次后就能看到每步的变化。
 */
const flowSteps = computed<FlowStepView[]>(() => {
  const edges = graph.value.edges
  const steps: FlowStepView[] = []
  graph.value.nodes.forEach((node, index) => {
    const payload = activeRunId.value ? run.nodeOutputs[`${activeRunId.value}:${node.id}`] : undefined
    const record = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null
    const truncated = record?._truncated === true
    const value = truncated ? record?.preview : record && 'result' in record ? record.result : payload
    const json = safeJson(value)
    const incomingEdge = edges.find((edge) => edge.target === node.id)
    const previous = steps[index - 1]
    steps.push({
      id: node.id,
      name: node.name,
      index,
      status: activeRunId.value ? run.statusOf(activeRunId.value, node.id) : 'idle',
      hasOutput: payload !== undefined && payload !== null,
      sizeText: truncated
        ? formatBytes(Number(record?.bytes ?? 0))
        : json
          ? formatBytes(json.length)
          : '',
      shapeText: truncated
        ? t('editor.script.flowTruncated')
        : payload === undefined
          ? ''
          : describeShape(value),
      incoming: incomingEdge ? incomingEdge.sourceHandle ?? 'input' : null,
      value,
      // 上一步没产出时不比较：那种「变化」只是缺数据，不是加工效果
      deltaText:
        previous?.hasOutput && payload !== undefined ? describeDelta(previous.value, value) : ''
    })
  })
  return steps
})

/** 当前在数据流弹窗里选中的步骤（默认跟随编辑器里选中的节点） */
const flowSelectedId = ref('')

function openFlow(): void {
  flowSelectedId.value = activeNodeId.value || graph.value.nodes[0]?.id || ''
  flowOpen.value = true
}

const selectedFlowStep = computed(
  () => flowSteps.value.find((step) => step.id === flowSelectedId.value) ?? null
)

/** 该步输出预览：超限时 value 已经是 preview 文本，直接按文本展示 */
const selectedFlowPreview = computed(() => {
  const step = selectedFlowStep.value
  if (!step || !step.hasOutput) return ''
  const text = typeof step.value === 'string' ? step.value : safeJson(step.value)
  if (!text) return ''
  return text.length > 2400 ? `${text.slice(0, 2400)}…` : text
})

const runEvents = computed(() =>
  run.timeline.filter((event) => event.runId === activeRunId.value)
)

const nodeStatuses = computed(() => {
  const map: Record<string, NodeStatus> = {}
  if (!activeRunId.value) return map
  for (const node of graph.value.nodes) {
    map[node.id] = run.statusOf(activeRunId.value, node.id)
  }
  return map
})

function applyRunEvent(event: RunEvent): void {
  if (event.type === 'log' && event.message) {
    consoleLines.value.push({ level: 'log', message: event.message, ts: event.ts })
  }
  if (event.type === 'node:success' && event.payload) {
    const payload = event.payload as Record<string, unknown>
    resultValue.value = payload.result ?? payload
  }
  if (event.type === 'node:failed' && event.message) {
    consoleLines.value.push({ level: 'error', message: event.message, ts: event.ts })
  }
  if (event.type === 'run:end') {
    running.value = false
    runDuration.value = event.durationMs ?? null
    runStatus.value =
      event.status === 'success' || event.status === 'failed' || event.status === 'stopped'
        ? event.status
        : 'stopped'
    if (event.message) runError.value = event.message
  }
}

/**
 * 事件游标：只处理还没消费过的事件。
 *
 * 不能只处理「最后一条」——一次快速运行（<10ms）里 start / log / success / end 会同时到达，
 * 只取末条会漏掉 node:success，表现为「运行结束但输出为空」。
 * 也不能 watch 事件数量：换一次运行后数量恰好相同（同样是 4 条）时 watcher 不触发，
 * 界面就永远停在「运行中」。所以按 runId 重置游标、按增量逐条消费。
 */
let processedRunId: string | null = null
let processedCount = 0

watch(
  runEvents,
  (events) => {
    if (activeRunId.value !== processedRunId) {
      processedRunId = activeRunId.value
      processedCount = 0
    }
    for (const event of events.slice(processedCount)) applyRunEvent(event)
    processedCount = events.length
  },
  { immediate: true }
)

/** 本次测试运行注入 input 的来源：有编排数据时优先上游，样例输入只是替身 */
const inputSource = ref<'upstream' | 'sample' | null>(null)

/**
 * 解析上游节点在最近一次项目测试运行里的输出，作为脚本的真实测试输入。
 * 与 HTTP 编辑器同源同语义（loadInputPort → 上游完整输出）：数据加工流的 input
 * 本该是上游喂进来的数据（http 节点的 status/body/raw…），否则 input.raw 这类
 * 引用在单测里永远是 undefined，脚本调好了一上项目又对不上。
 */
async function resolveTestInput(): Promise<{
  hasInput: boolean
  input?: unknown
  inputFallback?: unknown
}> {
  const context =
    backProjectId.value && nodeCtxKey.value
      ? { projectId: backProjectId.value, nodeKey: nodeCtxKey.value }
      : await findWorkflowContext(props.workflow.id)
  if (!context) return { hasInput: false }
  const result = await loadInputPort(context.projectId, context.nodeKey)
  if (result.status !== 'ok') return { hasInput: false }
  return { hasInput: true, input: result.input, inputFallback: result.fullOutput }
}

/** 挂载时探测一次上游数据可用性，让输入面板在运行前就说清楚 input 会来自哪 */
onMounted(() => {
  migrateLegacyDataSourceNodes()
  void refreshInputSource()
  void refreshDataSources()
})

async function refreshInputSource(): Promise<void> {
  inputSource.value = (await resolveTestInput()).hasInput ? 'upstream' : 'sample'
}

/**
 * 测试运行 = 执行到「当前选中的加工节点」为止（含其全部上游）。
 *
 * 用引擎的 stopAtNodeKey 裁图，而不是跑完整条链：调第 2 步时不必把第 3、4 步
 * 也拖下水（它们的失败会掩盖当前这步的结果，也白花时间）。
 * 选中最后一个节点时，行为与「运行整条链」完全一致。
 */
async function testRun(): Promise<void> {
  inputError.value = ''

  await save()

  // 优先上游真实数据；取不到（未被编排引用 / 项目还没跑过）退回样例输入
  const upstream = await resolveTestInput()
  inputSource.value = upstream.hasInput ? 'upstream' : 'sample'
  let parsedInput: unknown = null
  if (!upstream.hasInput && sampleInput.value.trim()) {
    try {
      parsedInput = JSON.parse(sampleInput.value)
    } catch {
      inputError.value = t('editor.script.invalidSampleJson')
      panelTab.value = 'input'
      return
    }
  }

  consoleLines.value = []
  resultValue.value = null
  runError.value = null
  runDuration.value = null
  runStatus.value = 'running'
  running.value = true

  try {
    const runId = await run.start({
      workflowId: props.workflow.id,
      isTest: true,
      trigger: 'manual',
      // 只执行到当前节点（含上游）：下游节点不参与本次运行
      stopAtNodeKey: activeNodeId.value || undefined,
      ...(upstream.hasInput
        ? { input: upstream.input, inputFallback: upstream.inputFallback }
        : { input: parsedInput })
    })
    activeRunId.value = runId
    panelTab.value = 'output'
  } catch (error) {
    running.value = false
    runStatus.value = 'failed'
    runError.value = error instanceof Error ? error.message : String(error)
  }
}

/* ---------------- 发布 / 源码 ---------------- */
async function publish(): Promise<void> {
  publishing.value = true
  try {
    await save()
    const version = await api.workflow.publish(props.workflow.id)
    ui.toast(
      t('editor.script.published', { version: version.version }),
      'success',
      t('editor.script.publishHint')
    )
  } catch (error) {
    ui.toast(t('editor.script.publishFailed'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    publishing.value = false
  }
}

async function openSource(): Promise<void> {
  const result = await api.run.previewScript(props.workflow.id)
  sourceCode.value = result.code
  sourceOpen.value = true
}

type RunUiStatus = 'idle' | 'running' | 'success' | 'failed' | 'stopped'

const RUN_TONE: Record<RunUiStatus, 'success' | 'danger' | 'running' | 'muted'> = {
  idle: 'muted',
  running: 'running',
  success: 'success',
  failed: 'danger',
  stopped: 'muted'
}

/* ---------------- 上游数据拖拽（编排上下文） ---------------- */

const codeEditor = ref<{ insertAt: (x: number, y: number, text: string) => boolean } | null>(null)

function isExprDrag(event: DragEvent): boolean {
  return !!event.dataTransfer?.types.includes(SCRIPT_EXPR_MIME)
}

function onCodeDragOver(event: DragEvent): void {
  if (!isExprDrag(event)) return
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
}

/** capture 拦截：插 `input.a.b` 引用，并阻止 Monaco 默认把 {{…}} 当纯文本插入 */
function onCodeDrop(event: DragEvent): void {
  if (!isExprDrag(event)) return
  const dt = event.dataTransfer!
  const expr = dt.getData(SCRIPT_EXPR_MIME)
  if (!expr) return
  event.preventDefault()
  event.stopPropagation()
  codeEditor.value?.insertAt(event.clientX, event.clientY, expr)
}

/*
 * 编排上下文（?project=<id> 进入）：返回应回到该项目的编排画布（上一步），而不是空间面板。
 * 面包屑首项随之切换，保证导航链路一致。
 */
const backProjectId = computed(() => {
  const projectId = route.query.project
  return typeof projectId === 'string' && projectId ? projectId : null
})
/** 编排上下文里本工作流对应的项目节点 key（input 端口 = 脚本里的 input 变量） */
const nodeCtxKey = computed(() => {
  const nodeKey = route.query.node
  return typeof nodeKey === 'string' && nodeKey ? nodeKey : null
})
const backTo = computed(() => (backProjectId.value ? `/project/${backProjectId.value}` : '/workspace'))
</script>

<template>
  <div class="flex flex-1 min-h-0 flex-col">
    <ContextBar
      :title="name"
      :breadcrumb="[
        { label: backProjectId ? t('editor.script.breadcrumbProject') : t('editor.common.breadcrumbWorkspace'), to: backTo },
        { label: t('workspace.types.script.label') }
      ]"
      compact
      back
      @back="router.push(backTo)"
    >
      <template #title-actions>
        <UiIconButton icon="pencil" size="sm" :title="t('common.rename')" @click="renameOpen = true" />
      </template>

      <div class="flex items-center gap-[10px]">
        <UiChip size="sm" icon="code">{{ t('workspace.types.script.label') }}</UiChip>
        <span v-if="dirty" class="text-[11px] text-3">{{ t('editor.common.unsaved') }}</span>
        <span v-else class="font-[var(--font-mono)] text-[11px] text-3">
          {{ t('editor.common.saved', { time: formatRelative(lastSavedAt) }) }}
        </span>
      </div>
      <template #actions>
        <UiIconButton icon="file-edit" :title="t('editor.script.sourceAction')" @click="openSource" />
        <UiButton variant="secondary" size="sm" icon="box" :loading="publishing" @click="publish">
          {{ t('editor.common.publish') }}
        </UiButton>
        <UiButton variant="primary" size="sm" icon="play" :loading="running"
          :title="t('editor.script.testRunHint')" @click="testRun">
          {{ t('editor.common.testRun') }}
        </UiButton>
      </template>
    </ContextBar>

    <div class="flex flex-1 min-h-0 flex-col">
      <!-- 流程节点条 -->
      <div class="flex h-[44px] flex-none items-center gap-[6px] border-b border-hairline bg-surface px-[12px]">
        <span class="section-label">{{ t('editor.script.flowLabel') }}</span>
        <UiButton variant="ghost" size="x-sm" icon="share-alt" :title="t('editor.script.flowHint')"
          @click="openFlow">
          {{ t('editor.script.flowButton') }}
        </UiButton>
        <UiButton
          v-for="(node, index) in graph.nodes"
          :key="node.id"
          variant="bare"
          class="inline-flex h-[24px] cursor-pointer items-center gap-[6px] border border-hairline rounded-[var(--r-chip)] bg-surface px-[8px] text-[11px] text-2 transition-colors duration-[var(--t-fast)] hover:border-[var(--text-tertiary)] hover:text-1"
          :class="[
            node.id === activeNodeId && '!bg-[var(--surface-inverse)] !border-transparent !text-[var(--text-inverse)]',
            statusBorder(nodeStatuses[node.id])
          ]"
          @click="activeNodeId = node.id"
        >
          <span class="font-[var(--font-mono)] text-[10px] opacity-60">{{ index + 1 }}</span>
          <span class="max-w-[160px] overflow-hidden text-ellipsis whitespace-nowrap">{{ node.name }}</span>
          <UiStatusDot v-if="activeRunId" :status="nodeStatuses[node.id] ?? 'pending'" :size="6" />
        </UiButton>
        <UiIconButton icon="plus" size="sm" :title="t('editor.script.addNode')" @click="addNode" />
        <span class="flex-1" />
        <UiIconButton
          v-if="graph.nodes.length > 1 && activeNode"
          icon="trash"
          size="sm"
          :title="t('editor.script.deleteNode')"
          @click="removeNode(activeNode.id)"
        />
      </div>

      <!-- 编辑区 -->
      <div class="flex flex-1 min-h-0">
        <div class="flex flex-1 min-w-0 min-h-0 flex-col">
          <div class="flex h-[32px] flex-none items-center gap-[10px] border-b bg-surface px-[12px] [border-bottom-color:var(--border-subtle)]">
            <span class="text-[11px] font-500 text-1">{{ activeNode?.name ?? t('editor.script.noNode') }}</span>
            <span class="section-label">{{ t('editor.script.inputHint') }}</span>
          </div>

          <!-- 数据源读取内置在加工节点里：随节点配置，脚本里以 source 访问 -->
          <div
            v-if="activeNode && activeNode.type !== 'datasource.read'"
            class="flex h-[36px] flex-none items-center gap-[8px] border-b bg-surface px-[12px] [border-bottom-color:var(--border-subtle)]"
          >
            <UiIcon name="database" class="flex-none text-3" />
            <span class="section-label">{{ t('editor.script.dataSourceLabel') }}</span>
            <UiSelect
              size="sm"
              style="width: 200px"
              :model-value="dataSourceId"
              :options="dataSourceSelectOptions"
              :placeholder="t('editor.script.dataSourceNone')"
              @update:model-value="dataSourceId = $event"
            />
            <UiInput
              size="sm"
              type="number"
              style="width: 84px"
              :model-value="maxRows"
              :disabled="!dataSourceId"
              @update:model-value="maxRows = Number($event)"
            />
            <span class="section-label">{{ t('editor.script.maxRowsLabel') }}</span>
            <span class="flex-1" />
            <span v-if="!dataSourceOptions.length" class="section-label">
              {{ t('editor.script.dataSourceEmpty') }}
            </span>
            <span v-else-if="dataSourceId" class="section-label">
              {{ t('editor.script.sourceUsage') }}
              <code class="rounded-[4px] bg-subtle px-[4px] py-[1px] font-[var(--font-mono)] text-2">source</code>
            </span>
          </div>

          <div
            class="flex-1 min-h-0"
            @dragover.capture="onCodeDragOver"
            @drop.capture="onCodeDrop"
          >
            <!-- 旧版独立数据源节点：已废弃，仅提示迁移，不再提供配置表单 -->
            <div v-if="activeNode?.type === 'datasource.read'" class="flex h-full flex-col items-start gap-[10px] p-[16px]">
              <p class="m-0 max-w-[520px] text-[11px] leading-[1.6] text-3">
                {{ t('editor.script.legacyTitle') }}
              </p>
              <UiButton variant="secondary" size="sm" icon="trash" @click="removeNode(activeNode.id)">
                {{ t('editor.script.legacyDelete') }}
              </UiButton>
            </div>
            <!-- JS 加工节点：Monaco 编辑器 -->
            <MonacoEditor
              v-else-if="activeNode"
              ref="codeEditor"
              v-model="code"
              language="javascript"
              :minimap="false"
            />
            <UiEmpty v-else compact icon="code" :title="t('editor.script.noEditableNode')" />
          </div>
          <!-- 脚本里的 input.x 引用：下方小字显示该变量的类型与实际数据，可复制 -->
          <ExprRefPreview
            v-if="activeNode?.type !== 'datasource.read'"
            bare
            :value="code"
            :workflow-id="workflow.id"
            :project-id="backProjectId ?? undefined"
            :node-key="nodeCtxKey ?? undefined"
          />
          <div class="flex h-[32px] flex-none items-center gap-[10px] border-t border-hairline bg-surface px-[12px]">
            <label v-if="activeNode?.type !== 'datasource.read'" class="inline-flex items-center gap-[8px]">
              <span class="section-label">{{ t('editor.script.timeoutMs') }}</span>
              <UiInput
                size="sm"
                type="number"
                :model-value="timeoutMs"
                style="width: 110px"
                @update:model-value="timeoutMs = Number($event)"
              />
            </label>
            <label v-if="activeNode?.type !== 'datasource.read'" class="inline-flex items-center gap-[8px]"
              :title="t('editor.script.memoryHint')">
              <span class="section-label">{{ t('editor.script.memoryMb') }}</span>
              <UiInput
                size="sm"
                type="number"
                :model-value="memoryMb"
                style="width: 100px"
                @update:model-value="memoryMb = Number($event)"
              />
            </label>
            <span class="flex-1" />
            <span class="section-label">
              {{ t('editor.script.graphSummary', { nodes: graph.nodes.length, connections: graph.edges.length }) }}
            </span>
          </div>
        </div>

        <SplitHandle v-model="panelWidth" :min="300" :max="620" reverse />

        <!-- 右面板 -->
        <aside class="flex flex-none min-w-0 flex-col border-l border-hairline surface-panel" :style="{ width: `${panelWidth}px` }">
          <div class="flex h-[40px] flex-none items-center border-b border-hairline px-[10px]">
            <UiSegmented
              v-model="panelTab"
              size="sm"
              :items="[
                { value: 'input', label: t('editor.script.tabs.input') },
                { value: 'output', label: t('editor.script.tabs.output') },
                { value: 'logs', label: t('editor.script.tabs.logs'), count: consoleLines.length }
              ]"
            />
          </div>

          <div class="flex-1 min-h-0 p-[12px] scroll-area">
            <!-- 输入 -->
            <div v-if="panelTab === 'input'" class="flex flex-col gap-[10px]">
              <p v-if="inputSource === 'upstream'" class="m-0 text-[11px] leading-[1.6] text-3">
                {{ t('editor.script.upstreamReady') }}
              </p>
              <p v-else-if="inputSource === 'sample'" class="m-0 text-[11px] leading-[1.6] text-3">
                {{ t('editor.script.upstreamMissing') }}
              </p>
              <p v-else class="m-0 text-[11px] leading-[1.6] text-3">
                {{ t('editor.script.upstreamNone') }}
              </p>
              <UiInput v-model="sampleInput" multiline :rows="12" mono block />
              <p v-if="inputError" class="m-0 text-[11px] text-[var(--state-danger)]">{{ inputError }}</p>
            </div>

            <!-- 输出 -->
            <div v-else-if="panelTab === 'output'" class="flex flex-col gap-[10px]">
              <div class="flex items-center justify-between gap-[8px]">
                <UiBadge size="sm" :tone="RUN_TONE[runStatus]">
                  <UiStatusDot :status="runStatus" :size="6" />
                  {{ t(`editor.script.status.${runStatus}`) }}
                </UiBadge>
                <span v-if="runDuration !== null" class="font-[var(--font-mono)] text-3">{{ formatDuration(runDuration) }}</span>
              </div>

              <div v-if="runError" class="flex gap-[8px] border rounded-[var(--r-card)] bg-[var(--state-danger-soft)] p-[10px] text-[11px] text-1 [border-color:var(--state-danger)]">
                <UiIcon name="times-circle" />
                <pre class="m-0 whitespace-pre-wrap break-words font-[var(--font-mono)] text-[11px] leading-[1.6]">{{ runError }}</pre>
              </div>

              <template v-if="truncatedOutput">
                <div class="flex items-center gap-[6px] text-[11px] text-3">
                  <UiIcon name="exclamation-circle" class="flex-none" />
                  {{ t('editor.script.outputTruncated', { size: formatBytes(truncatedOutput.bytes) }) }}
                </div>
                <pre class="m-0 whitespace-pre-wrap break-words rounded-[var(--r-card)] bg-[var(--surface-sunken)] p-[12px] font-[var(--font-mono)] text-[11.5px] leading-[1.6] text-2">{{ truncatedOutput.preview }}</pre>
              </template>

              <pre v-else-if="resultValue !== null" class="m-0 whitespace-pre-wrap break-words rounded-[var(--r-card)] bg-[var(--surface-sunken)] p-[12px] font-[var(--font-mono)] text-[11.5px] leading-[1.6] text-2">{{ JSON.stringify(resultValue, null, 2) }}</pre>

              <UiEmpty
                v-else-if="runStatus === 'idle'"
                compact
                icon="play"
                :title="t('editor.script.emptyOutputTitle')"
                :description="t('editor.script.emptyOutputDesc')"
              />
            </div>

            <!-- 日志 -->
            <div v-else class="flex flex-col gap-[10px]">
              <div v-if="consoleLines.length" class="flex flex-col gap-[2px] font-[var(--font-mono)] text-[11.5px] leading-[1.6]">
                <div
                  v-for="(line, index) in consoleLines"
                  :key="index"
                  class="flex gap-[8px] rounded-[4px] px-[4px] py-[2px]"
                  :class="line.level === 'warn'
                    ? 'bg-[var(--state-warning-soft)] text-[var(--state-warning)]'
                    : line.level === 'error'
                      ? 'bg-[var(--state-danger-soft)] text-[var(--state-danger)]'
                      : ''"
                >
                  <span class="flex-none text-3">{{ line.ts.slice(11, 19) }}</span>
                  <span
                    class="min-w-0 break-words"
                    :class="line.level === 'warn'
                      ? 'text-[var(--state-warning)]'
                      : line.level === 'error'
                        ? 'text-[var(--state-danger)]'
                        : 'text-2'"
                  >{{ line.message }}</span>
                </div>
              </div>
              <UiEmpty
                v-else
                compact
                icon="code"
                :title="t('editor.script.emptyLogsTitle')"
                :description="t('editor.script.emptyLogsDesc')"
              />
            </div>
          </div>
        </aside>
      </div>
    </div>

    <UiDialog
      :open="sourceOpen"
      :title="t('editor.script.sourceTitle')"
      :description="t('editor.script.sourceDesc')"
      :width="760"
      @close="sourceOpen = false"
    >
      <div class="h-[460px] overflow-hidden border border-hairline rounded-[var(--r-card)]">
        <MonacoEditor v-model="sourceCode" language="typescript" readonly :minimap="true" />
      </div>
      <template #footer>
        <UiButton
          variant="primary"
          icon="copy"
          @click="api.clipboard.writeText(sourceCode); ui.toast(t('editor.script.copied'), 'success')"
        >
          {{ t('editor.script.copyAll') }}
        </UiButton>
      </template>
    </UiDialog>

    <UiDialog
      :open="flowOpen"
      :title="t('editor.script.flowTitle')"
      :description="t('editor.script.flowDesc')"
      :width="920"
      @close="flowOpen = false"
    >
      <div class="flow-board">
        <template v-for="(step, index) in flowSteps" :key="step.id">
          <button
            type="button"
            class="flow-card"
            :class="{ 'is-active': step.id === flowSelectedId }"
            @click="flowSelectedId = step.id"
          >
            <div class="flex items-center gap-[5px]">
              <span class="flow-index mono">{{ index + 1 }}</span>
              <span class="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap text-[11px] font-500 text-1">
                {{ step.name }}
              </span>
              <UiStatusDot :status="step.status" :size="5" />
            </div>
            <div class="mt-[6px] flex flex-col gap-[1px] text-[10.5px] leading-[1.45] text-3">
              <span v-if="step.hasOutput">{{ t('editor.script.flowOutput', { size: step.sizeText }) }}</span>
              <span v-else>{{ t('editor.script.flowNoOutput') }}</span>
              <span v-if="step.shapeText" class="mono">{{ step.shapeText }}</span>
            </div>
            <!-- 与上一步的差异：项数变化 / 字段增减 / 类型变化 -->
            <div v-if="step.deltaText" class="flow-delta mono">{{ step.deltaText }}</div>
          </button>

          <div v-if="index < flowSteps.length - 1" class="flow-link">
            <span class="mono">{{ flowSteps[index + 1]?.incoming ?? '—' }} → input</span>
            <span class="flow-line" />
            <UiIcon name="arrow-right" />
          </div>
        </template>
      </div>

      <p v-if="flowSteps.length < 2" class="m-0 mt-[8px] text-[11px] leading-[1.6] text-3">
        {{ t('editor.script.flowEmpty') }}
      </p>

      <!-- 选中某一步后的产物预览：不用来回切编辑器就能确认这一步到底输出了什么 -->
      <div v-if="selectedFlowStep" class="mt-[10px] flex flex-col gap-[6px]">
        <div class="flex items-center justify-between gap-[8px]">
          <span class="text-[11px] font-500 text-1">
            {{ t('editor.script.flowPreviewTitle') }} · {{ selectedFlowStep.name }}
          </span>
          <div class="flex items-center gap-[8px]">
            <span class="font-[var(--font-mono)] text-[10.5px] text-3">{{ selectedFlowStep.sizeText }}</span>
            <UiButton variant="ghost" size="x-sm" icon="pencil"
              @click="activeNodeId = selectedFlowStep?.id ?? ''; flowOpen = false">
              {{ t('editor.script.flowOpenNode') }}
            </UiButton>
          </div>
        </div>
        <pre
          v-if="selectedFlowPreview"
          class="m-0 max-h-[220px] overflow-auto whitespace-pre-wrap break-words border border-hairline rounded-[var(--r-card)] bg-[var(--surface-sunken)] p-[10px] font-[var(--font-mono)] text-[11px] leading-[1.6] text-2"
        >{{ selectedFlowPreview }}</pre>
        <p v-else class="m-0 text-[11px] text-3">{{ t('editor.script.flowPreviewEmpty') }}</p>
      </div>
    </UiDialog>

    <RenameWorkflowDialog
      :open="renameOpen"
      :workflow="workflow"
      @update:open="renameOpen = $event"
      @renamed="name = $event"
    />
  </div>
</template>

<style scoped>
/* 数据流：横向链路 + 端口标注，溢出时横向滚动（节点多也不会换行打乱阅读顺序） */
.flow-board {
  display: flex;
  align-items: stretch;
  gap: 0;
  overflow-x: auto;
  padding: 4px 2px 10px;
}

.flow-card {
  flex: none;
  width: 168px;
  padding: 8px 10px;
  border: 1px solid var(--border-default);
  border-radius: var(--r-card);
  background: var(--surface-panel);
  text-align: left;
  cursor: pointer;
  transition: border-color var(--t-fast) var(--ease), box-shadow var(--t-fast) var(--ease);
}

.flow-card:hover {
  border-color: var(--border-strong);
}

.flow-card.is-active {
  border-color: var(--surface-inverse);
  box-shadow: 0 0 0 1px var(--surface-inverse);
}

/* 相邻步的形状差异：贴一条分隔线，避免和上面两行输出信息混在一起 */
.flow-delta {
  margin-top: 6px;
  padding-top: 5px;
  border-top: 1px dashed var(--border-subtle);
  font-size: 9.5px;
  line-height: 1.45;
  color: var(--text-secondary);
  word-break: break-word;
}

.flow-index {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 14px;
  height: 14px;
  border-radius: var(--r-circle);
  background: var(--surface-chip);
  color: var(--text-secondary);
  font-size: 9px;
}

.flow-link {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 3px;
  flex: none;
  width: 84px;
  padding: 0 6px;
  color: var(--text-tertiary);
  font-size: 9.5px;
}

.flow-line {
  width: 100%;
  height: 1px;
  background: var(--border-default);
}
</style>
