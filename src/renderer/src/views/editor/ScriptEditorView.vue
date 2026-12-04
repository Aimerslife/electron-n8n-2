<script setup lang="ts">
/**
 * M8 数据加工流编辑器。
 * 布局：左 Monaco（沙盒脚本）/ 右可拖拽面板（样例输入 · 运行输出 · 运行日志）。
 * 交互：代码防抖自动保存；测试运行走引擎沙盒，结果按 runId 订阅事件流回填。
 */
import type { NodeStatus, Workflow, WorkflowGraph, WorkflowNode } from '@shared/types'
import { createNodeFromSpec } from '@shared/node-spec'
import ContextBar from '@/components/shell/ContextBar.vue'
import ExprRefPreview from '@/components/editor/ExprRefPreview.vue'
import MonacoEditor from '@/components/common/MonacoEditor.vue'
import { SCRIPT_EXPR_MIME } from '@/lib/expr-drop'
import SplitHandle from '@/components/shell/SplitHandle.vue'
import RenameWorkflowDialog from '@/components/workflow/RenameWorkflowDialog.vue'
import AiAssistantPanel from '@/components/workflow/AiAssistantPanel.vue'
import UiButton from '@/ui/UiButton.vue'
import UiInput from '@/ui/UiInput.vue'
import UiSelect from '@/ui/UiSelect.vue'
import UiField from '@/ui/UiField.vue'
import UiBadge from '@/ui/UiBadge.vue'
import UiSegmented from '@/ui/UiSegmented.vue'
import UiStatusDot from '@/ui/UiStatusDot.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiEmpty from '@/ui/UiEmpty.vue'
import UiDialog from '@/ui/UiDialog.vue'
import UiIcon from '@/ui/UiIcon.vue'
import UiResultPreview from '@/ui/UiResultPreview.vue'
import type { Crumb } from '@/ui/breadcrumb'
import { useRunStore } from '@/stores/run'
import { useWorkflowStore } from '@/stores/workflow'
import { useUiStore } from '@/stores/ui'
import { api } from '@/lib/api'
import { deepClone } from '@/lib/clone'
import { formatDuration, formatRelative } from '@/lib/format'
import { findWorkflowContext, loadInputPort } from '@/lib/upstream-refs'
import { compactJsonForDisplay, unwrapJsonForDisplay } from '@/lib/preview'
import { useI18n } from 'vue-i18n'

/** 流程节点条的状态描边：静态类名表，避免 `st-${status}` 拼接（UnoCSS 扫不到） */
const NODE_STATUS_BORDER: Partial<Record<NodeStatus, string>> = {
  running: '!border-[var(--state-running)]',
  success: '!border-[var(--state-success)]',
  failed: '!border-[var(--state-danger)]'
}

function statusBorder(status: NodeStatus | undefined): string {
  return status ? NODE_STATUS_BORDER[status] ?? '' : ''
}

const { t } = useI18n()

/** 输出 JSON 展示文本：字符串形式的 JSON 解包成对象再展示（去掉 \"{…}\" 转义层），
 *  长 base64 截断成占位符（图片本体由 UiResultPreview 渲染预览） */
function prettyOutput(value: unknown): string {
  return compactJsonForDisplay(JSON.stringify(unwrapJsonForDisplay(value), null, 2))
}

const props = defineProps<{ workflow: Workflow }>()

/** 选中节点上报给外层容器：右侧「本节点收取」面板按点中的卡片切换数据 */
const emit = defineEmits<{ 'select-node': [{ id: string; name: string } | null] }>()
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
/** AI 助手侧栏：问答 / 修改画布 / 失败诊断 */
const aiOpen = ref(false)
const dirty = ref(false)
const lastSavedAt = ref<string | null>(props.workflow.updatedAt)
const sourceOpen = ref(false)
const sourceCode = ref('')
const panelWidth = ref(360)
const panelTab = ref<'input' | 'output' | 'logs'>('output')
const sampleInput = ref('{\n  "items": [1, 2, 3],\n  "site": "example.com"\n}')
const inputError = ref('')

const activeNode = computed(() =>
  graph.value.nodes.find((node) => node.id === activeNodeId.value) ?? null
)

watch(
  activeNode,
  (node) => emit('select-node', node ? { id: node.id, name: node.name } : null),
  { immediate: true }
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

/* ---------------- HTML 转图片节点配置 ---------------- */

const h2pHtml = computed({
  get: () => String(activeNode.value?.config.html ?? ''),
  set: (value: string) => {
    if (!activeNode.value) return
    activeNode.value.config.html = value
    dirty.value = true
    scheduleSave()
  }
})

const h2pWidth = computed({
  get: () => Number(activeNode.value?.config.width ?? 1280),
  set: (value: number) => {
    if (!activeNode.value) return
    activeNode.value.config.width = value
    dirty.value = true
    scheduleSave()
  }
})

const h2pScale = computed({
  get: () => Number(activeNode.value?.config.scale ?? 2),
  set: (value: number) => {
    if (!activeNode.value) return
    activeNode.value.config.scale = value
    dirty.value = true
    scheduleSave()
  }
})

const h2pBackground = computed({
  get: () => String(activeNode.value?.config.background ?? '#ffffff'),
  set: (value: string) => {
    if (!activeNode.value) return
    activeNode.value.config.background = value
    dirty.value = true
    scheduleSave()
  }
})

/* ---------------- 数据源读取节点配置 ---------------- */

const dataSourceOptions = ref<Array<{ value: string; label: string }>>([])

async function refreshDataSources(): Promise<void> {
  try {
    const items = await api.datasource.list()
    dataSourceOptions.value = items.map((item) => ({ value: item.id, label: `${item.name}（${item.type}）` }))
  } catch {
    dataSourceOptions.value = []
  }
}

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

/**
 * AI 助手「应用到画布」：替换草稿后立即落库（script 编辑器无撤销栈）；
 * 选中节点随新图做存在性回落，保证 save() 的 activeNode 前置检查通过。
 */
/**
 * AI 助手「应用变更」：把文本回答里的代码块写进当前脚本源码。
 * 当前选中的不是脚本节点时自动切到第一个脚本节点；code 的 setter 会标脏并防抖落库。
 */
function applyAiCode(nextCode: string): void {
  let node = activeNode.value
  if (node?.type !== 'script.js') {
    node = graph.value.nodes.find((item) => item.type === 'script.js') ?? null
  }
  if (!node) {
    ui.toast(t('aiWorkflow.noScriptNode'), 'warning')
    return
  }
  if (node.id !== activeNodeId.value) activeNodeId.value = node.id
  code.value = nextCode
  ui.toast(t('aiWorkflow.codeApplied'), 'success')
}

function applyAiGraph(next: WorkflowGraph): void {
  graph.value = next
  if (!graph.value.nodes.some((node) => node.id === activeNodeId.value)) {
    activeNodeId.value = graph.value.nodes[0]?.id ?? ''
  }
  dirty.value = true
  void save()
}

/* ---------------- 节点增删 ---------------- */
/** 上一个节点的输出端口：数据源输出 data，转图节点输出 image，加工节点输出 result */
function sourceHandleOf(node: WorkflowNode): string {
  if (node.type === 'datasource.read') return 'data'
  if (node.type === 'render.html2png') return 'image'
  return 'result'
}

/** 节点卡宽度（210）加间距：接在上一节点右侧的水平步进 */
const NODE_STEP_X = 280
const NODE_STEP_Y = 130

/** 新节点落在上一个节点右侧；该格已被占就向下错开一行 */
function nextPosition(): { x: number; y: number } {
  const last = graph.value.nodes[graph.value.nodes.length - 1]
  if (!last) return { x: 60, y: 60 }
  const occupied = (point: { x: number; y: number }): boolean =>
    graph.value.nodes.some(
      (node) =>
        Math.abs(node.position.x - point.x) < NODE_STEP_X / 2 &&
        Math.abs(node.position.y - point.y) < NODE_STEP_Y - 30
    )
  let position = { x: last.position.x + NODE_STEP_X, y: last.position.y }
  while (occupied(position)) position = { x: position.x, y: position.y + NODE_STEP_Y }
  return position
}

/**
 * 新节点默认名：同类型计数起步，与流程条现有名字冲突时递增。
 * createNodeFromSpec 回填的 spec.label 所有同类节点同名（全是「JS 脚本」），
 * 流程条上多个脚本无法区分 —— 编号默认名 + 双击重命名配合解决。
 */
function defaultNodeName(type: string, prefix: string): string {
  const names = new Set(graph.value.nodes.map((node) => node.name))
  let n = graph.value.nodes.filter((node) => node.type === type).length + 1
  while (names.has(`${prefix} ${n}`)) n += 1
  return `${prefix} ${n}`
}

function addNode(): void {
  const last = graph.value.nodes[graph.value.nodes.length - 1]
  const created = createNodeFromSpec('script.js', nextPosition())
  created.name = defaultNodeName('script.js', t('editor.script.nodeNameScript'))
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

/** HTML 转图片节点：接在链尾，把上游（通常是 JS 加工节点）产出的 HTML 渲染成 PNG 报告图 */
function addHtml2pngNode(): void {
  const created = createNodeFromSpec('render.html2png', nextPosition())
  created.name = defaultNodeName('render.html2png', t('editor.script.nodeNameHtml2png'))
  graph.value.nodes.push(created as WorkflowNode)
  const last = graph.value.nodes[graph.value.nodes.length - 2]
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

/** 数据源读取节点：作为流程起点，把外部数据喂给下游加工节点 */
function addDataSourceNode(): void {
  const created = createNodeFromSpec('datasource.read', { x: 60, y: 60 })
  created.name = defaultNodeName('datasource.read', t('editor.script.nodeNameDatasource'))
  const first = graph.value.nodes[0]
  graph.value.nodes.unshift(created as WorkflowNode)
  if (first) {
    graph.value.edges.push({
      id: `e_${created.id}_${first.id}`,
      source: created.id,
      sourceHandle: 'data',
      target: first.id,
      targetHandle: 'input'
    })
  }
  activeNodeId.value = created.id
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

/* ---------------- 节点重命名 ---------------- */
// 名字只改 WorkflowNode.name（显示层）：日志来源标注、错误定位 nodeName、
// 「本节点收取」面板标题都消费它；节点 id 与连线引用不动，改名字段对运行零影响。
const renamingNodeId = ref<string | null>(null)
const renameDraft = ref('')
/** 进入编辑态时置位：只让函数 ref 首次挂载执行聚焦全选，后续 patch 跳过 */
const renamingFocusPending = ref(false)

/**
 * 函数 ref：内联输入框首次挂载即聚焦并全选，可直接打字覆盖原名。
 * 注意 Vue 3 的函数 ref 在每次组件更新（输入触发 v-model → patch）时都会重新调用，
 * 若无条件 select 会把刚输入的词全选、下一字符覆盖全部 —— 用 pending 标记只放行一次。
 */
function captureRenameInput(el: unknown): void {
  if (!(el instanceof HTMLInputElement) || !renamingFocusPending.value) return
  renamingFocusPending.value = false
  el.focus()
  el.select()
}

function startRename(node: WorkflowNode): void {
  renamingNodeId.value = node.id
  renameDraft.value = node.name
  renamingFocusPending.value = true
}

function commitRename(): void {
  const node = graph.value.nodes.find((item) => item.id === renamingNodeId.value)
  renamingNodeId.value = null
  if (!node) return
  const next = renameDraft.value.trim()
  if (!next || next === node.name) return
  node.name = next
  dirty.value = true
  scheduleSave()
  // activeNode computed 在 name 变化时引用不变，watch 不触发 —— 手动补发，
  // 让右侧「本节点收取」面板的标题立即跟随新名字
  if (activeNode.value?.id === node.id) {
    emit('select-node', { id: node.id, name: node.name })
  }
}

function cancelRename(): void {
  renamingNodeId.value = null
}

/* ---------------- 测试运行 ---------------- */
interface ConsoleLine {
  level: 'log' | 'warn' | 'error'
  message: string
  ts: string
  /** 产生这条日志的节点名，整条流的日志混在一起时靠它区分来源 */
  source?: string
}

interface StepOutput {
  nodeId: string
  nodeName: string
  value: unknown
}

const activeRunId = ref<string | null>(null)
const running = ref(false)
/** 停止请求进行中：避免重复点击，按钮显示“正在停止…” */
const stopping = ref(false)
const consoleLines = ref<ConsoleLine[]>([])
const runStatus = ref<'idle' | 'running' | 'paused' | 'success' | 'failed' | 'stopped'>('idle')
/** 当前测试运行是否处于暂停态（引擎在节点边界挂起） */
const runPaused = computed(() => runStatus.value === 'paused')
const resultValue = ref<unknown>(null)
/** 每个节点执行成功后的独立输出：整条流按步展示，用户能直接看到「每一步跑的是哪个节点的代码」 */
const stepOutputs = ref<StepOutput[]>([])
const runError = ref<string | null>(null)
const runDuration = ref<number | null>(null)

const runEvents = computed(() =>
  run.timeline.filter((event) => event.runId === activeRunId.value)
)

/**
 * 末步输出：单节点测试只关心当前节点的结果，上游只是为它喂数据，
 * 中间输出不上屏（日志里仍带 [节点名] 来源标注可回溯）。
 */
const lastStepOutput = computed(() => stepOutputs.value[stepOutputs.value.length - 1] ?? null)

const nodeStatuses = computed(() => {
  const map: Record<string, NodeStatus> = {}
  if (!activeRunId.value) return map
  for (const node of graph.value.nodes) {
    map[node.id] = run.statusOf(activeRunId.value, node.id)
  }
  return map
})

// 已消费的事件数。watcher 回调是批处理执行的：整条流跑得快时一批事件同时到达，
// 回调只触发一次 —— 只取「最后一条」会丢掉中间节点的日志与输出，看起来就像只跑了单个节点。
let consumedEventCount = 0

watch(
  () => runEvents.value.length,
  () => {
    const events = runEvents.value
    // timeline 全局只保留末尾 299 条，截断后下标错位；直接从 0 重放会重复，
    // 用「长度回退」检测这种情况（新 run 或截断）
    if (events.length < consumedEventCount) consumedEventCount = 0
    for (let i = consumedEventCount; i < events.length; i++) {
      const last = events[i]
      if (last.type === 'log' && last.message) {
        consoleLines.value.push({
          level: 'log',
          message: last.message,
          ts: last.ts,
          source: last.nodeName ?? undefined
        })
      }
      if (last.type === 'node:success' && last.payload) {
        const payload = last.payload as Record<string, unknown>
        const value = payload.result ?? payload
        resultValue.value = value
        stepOutputs.value.push({
          nodeId: last.nodeKey ?? '',
          nodeName: last.nodeName ?? last.nodeKey ?? t('editor.script.nodeNameFallback'),
          value
        })
      }
      if (last.type === 'node:failed' && last.message) {
        consoleLines.value.push({
          level: 'error',
          message: last.message,
          ts: last.ts,
          source: last.nodeName ?? undefined
        })
      }
      if (last.type === 'run:end') {
        running.value = false
        runDuration.value = last.durationMs ?? null
        runStatus.value =
          last.status === 'success' || last.status === 'failed' || last.status === 'stopped'
            ? last.status
            : 'stopped'
        if (last.message) runError.value = last.message
      }
    }
    consumedEventCount = events.length
  }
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
  void refreshInputSource()
  void refreshDataSources()
})

async function refreshInputSource(): Promise<void> {
  inputSource.value = (await resolveTestInput()).hasInput ? 'upstream' : 'sample'
}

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
  stepOutputs.value = []
  runError.value = null
  runDuration.value = null
  runStatus.value = 'running'
  running.value = true
  consumedEventCount = 0

  try {
    const runId = await run.start({
      workflowId: props.workflow.id,
      isTest: true,
      trigger: 'manual',
      // 单节点测试：只执行到当前编辑的节点（上游自动喂入），后续节点不参与
      stopAtNodeKey: activeNodeId.value ?? undefined,
      ...(upstream.hasInput
        ? { input: upstream.input, inputFallback: upstream.inputFallback }
        : { input: parsedInput })
    })
    consumedEventCount = 0
    activeRunId.value = runId
    panelTab.value = 'output'
  } catch (error) {
    running.value = false
    runStatus.value = 'failed'
    runError.value = error instanceof Error ? error.message : String(error)
  }
}

/** 用运行记录把本地的「运行中 / 已暂停」归位（事件丢失或运行早已结束时兜底） */
async function settleFromRecord(runId: string): Promise<void> {
  if (activeRunId.value !== runId || !running.value) return
  const detail = await api.log.detail(runId).catch(() => null)
  const record = detail?.record
  if (!record || record.status === 'running' || record.status === 'queued') return
  running.value = false
  runDuration.value = record.durationMs ?? null
  runStatus.value =
    record.status === 'success' || record.status === 'failed' || record.status === 'stopped'
      ? record.status
      : 'stopped'
  if (record.error?.message) runError.value = record.error.message
}

/**
 * 兜底：本地还认为在跑、但运行投影里已经没有这条 run（事件丢失 / 收尾太快），
 * 回查记录归位——否则界面永远停在「运行中」，暂停点了也没反应。
 */
watch(
  () => run.instances.some((item) => item.runId === activeRunId.value),
  (alive) => {
    const runId = activeRunId.value
    if (alive || !runId || !running.value) return
    void settleFromRecord(runId)
  }
)

/** 外部入口（运行卡 / MCP）停止本次运行时，立即解除编辑器运行锁 */
watch(
  () => {
    const id = activeRunId.value
    if (!id) return null
    return run.instances.find((item) => item.runId === id)?.status ?? null
  },
  (status) => {
    if (status === 'stopped' && running.value) markStopped()
  }
)

function markStopped(): void {
  if (!running.value) return
  running.value = false
  runStatus.value = 'stopped'
}

/** 暂停 / 恢复当前测试运行：引擎在当前节点执行完毕后的边界挂起，恢复后从下一节点继续 */
async function pauseRun(): Promise<void> {
  if (!activeRunId.value || runStatus.value !== 'running') return
  try {
    const ok = await run.pause(activeRunId.value)
    // 主进程里已无这条运行：归位为真实终态，不要假装暂停成功（否则永远停不下来）
    if (!ok) {
      await settleFromRecord(activeRunId.value)
      return
    }
    runStatus.value = 'paused'
  } catch (error) {
    ui.toast(t('editor.common.pauseFailed'), 'danger', error instanceof Error ? error.message : String(error))
  }
}

async function resumeRun(): Promise<void> {
  if (!activeRunId.value || runStatus.value !== 'paused') return
  try {
    const ok = await run.resume(activeRunId.value)
    if (!ok) {
      await settleFromRecord(activeRunId.value)
      return
    }
    runStatus.value = 'running'
  } catch (error) {
    ui.toast(t('editor.common.resumeFailed'), 'danger', error instanceof Error ? error.message : String(error))
  }
}

/**
 * 停止当前测试运行。主进程受理即归位，不等引擎在当前步骤里慢慢收尾，
 * 否则顶部按钮会一直转圈，用户无法判断流程是否真的停了。
 */
async function stopRun(): Promise<void> {
  const runId = activeRunId.value
  if (!runId || stopping.value) return
  stopping.value = true
  try {
    const ok = await run.stop(runId)
    markStopped()
    ui.toast(
      ok ? t('editor.common.stopRequested') : t('dashboard.alreadyFinished'),
      ok ? 'neutral' : 'warning',
      ok ? t('editor.common.stopRequestedDetail') : undefined
    )
  } catch (error) {
    ui.toast(t('editor.common.stopFailed'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    stopping.value = false
  }
}

/* ---------------- 源码 ---------------- */
async function openSource(): Promise<void> {
  const result = await api.run.previewScript(props.workflow.id)
  sourceCode.value = result.code
  sourceOpen.value = true
}

type RunUiStatus = 'idle' | 'running' | 'paused' | 'success' | 'failed' | 'stopped'

const RUN_TONE: Record<RunUiStatus, 'success' | 'danger' | 'running' | 'muted'> = {
  idle: 'muted',
  running: 'running',
  paused: 'muted',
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

/** capture 拦截：插 `run.a.b` 引用，并阻止 Monaco 默认把 {{…}} 当纯文本插入 */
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
/** 编排上下文里本工作流对应的项目节点 key（上游输出 = 脚本里的 run 变量） */
const nodeCtxKey = computed(() => {
  const nodeKey = route.query.node
  return typeof nodeKey === 'string' && nodeKey ? nodeKey : null
})
const backTo = computed(() => (backProjectId.value ? `/project/${backProjectId.value}` : '/workspace'))

/** 面包屑：空间面板 ›（编排项目）› 数据加工流；末级是当前位置，不可点 */
const breadcrumb = computed<Crumb[]>(() => {
  const crumbs: Crumb[] = [
    { label: t('editor.common.breadcrumbWorkspace'), to: '/workspace', icon: 'home', iconOnly: true }
  ]
  if (backProjectId.value) {
    crumbs.push({ label: t('editor.script.crumbProject'), to: backTo.value })
  }
  crumbs.push({ label: t('editor.script.crumbScript') })
  return crumbs
})
</script>

<template>
  <div class="flex flex-1 min-h-0 flex-col">
    <ContextBar :title="name" :breadcrumb="breadcrumb" compact>
      <template #title-actions>
        <UiIconButton icon="pencil" size="sm" :title="t('editor.common.rename')" @click="renameOpen = true" />
      </template>

      <div class="flex items-center gap-[var(--pad-panel-sm)]">
        <span v-if="dirty" class="text-[11px] text-3">{{ t('editor.common.unsaved') }}</span>
        <span v-else class="font-[var(--font-mono)] text-[11px] text-3">{{ t('editor.common.saved', { time: formatRelative(lastSavedAt) }) }}</span>
      </div>
      <template #actions>
        <UiIconButton icon="file-edit" :title="t('editor.common.sourceTitle')" @click="openSource" />
        <!-- AI 助手：问答 / 修改画布 / 失败诊断，右侧滑出面板 -->
        <UiIconButton icon="sparkles" :title="t('aiWorkflow.entry')" @click="aiOpen = true" />
        <UiIconButton v-if="running && !runPaused" icon="pause" :title="t('editor.script.pause')" @click="pauseRun" />
        <UiIconButton v-if="runPaused" icon="play" :title="t('editor.script.resume')" @click="resumeRun" />
        <UiButton
          variant="primary"
          size="sm"
          :icon="running ? 'stop' : 'play'"
          :loading="stopping"
          :disabled="stopping"
          :title="running ? t('editor.common.stopRunHint') : t('editor.script.testRunHint')"
          @click="running ? stopRun() : testRun()"
        >
          {{ running ? (stopping ? t('editor.common.stopping') : t('editor.common.stopRun')) : t('editor.common.testRun') }}
        </UiButton>
      </template>
    </ContextBar>

    <div class="flex flex-1 min-h-0 flex-col">
      <!-- 流程节点条 -->
      <div class="flex h-[44px] flex-none items-center gap-[var(--pad-chip)] border-b border-hairline bg-surface px-[var(--pad-panel-md)]">
        <span class="section-label">{{ t('editor.script.flowLabel') }}</span>
        <UiButton
          v-for="(node, index) in graph.nodes"
          :key="node.id"
          variant="bare"
          class="inline-flex h-[24px] cursor-pointer items-center gap-[var(--pad-chip)] rounded-[var(--r-chip)] bg-subtle px-[8px] text-[11px] text-2 transition-colors duration-[var(--t-fast)] hover:bg-[var(--surface-hover)] hover:text-1"
          :class="[
            node.id === activeNodeId && '!bg-[var(--surface-inverse)] !border-transparent !text-[var(--text-inverse)]',
            statusBorder(nodeStatuses[node.id])
          ]"
          @click="activeNodeId = node.id"
        >
          <span class="font-[var(--font-mono)] text-[11px] opacity-60">{{ index + 1 }}</span>
          <!-- 双击重命名：内联编辑，回车/失焦确认，ESC 取消 -->
          <input
            v-if="renamingNodeId === node.id"
            :ref="captureRenameInput"
            v-model="renameDraft"
            class="w-[110px] rounded-[var(--r-xs)] border border-[var(--ring-border)] bg-surface px-[4px] py-[1px] font-[var(--font-mono)] text-[11px] text-1 outline-none"
            @click.stop
            @dblclick.stop
            @keydown.enter.prevent="commitRename"
            @keydown.esc.prevent="cancelRename"
            @blur="commitRename"
          />
          <span
            v-else
            class="max-w-[160px] overflow-hidden text-ellipsis whitespace-nowrap"
            :title="t('editor.script.dblclickRename')"
            @dblclick.stop="startRename(node)"
          >{{ node.name }}</span>
          <UiStatusDot v-if="activeRunId" :status="nodeStatuses[node.id] ?? 'pending'" :size="6" />
        </UiButton>
        <UiIconButton icon="database" size="sm" :title="t('editor.script.addDatasource')" @click="addDataSourceNode" />
        <UiIconButton icon="plus" size="sm" :title="t('editor.script.addNode')" @click="addNode" />
        <UiIconButton icon="image" size="sm" :title="t('editor.script.addHtml2png')" @click="addHtml2pngNode" />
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
          <div class="flex h-[32px] flex-none items-center gap-[var(--pad-panel-sm)] border-b bg-surface px-[var(--pad-panel-md)] [border-bottom-color:var(--border-subtle)]">
            <span class="text-[11px] font-500 text-1">{{ activeNode?.name ?? t('editor.script.noNode') }}</span>
            <UiIconButton
              v-if="activeNode"
              icon="pencil"
              size="xs"
              :title="t('editor.script.renameNode')"
              @click="startRename(activeNode)"
            />
            <span v-if="activeNode?.type === 'datasource.read'" class="section-label">{{ t('editor.script.descDatasource') }}</span>
            <span v-else-if="activeNode?.type === 'render.html2png'" class="section-label">{{ t('editor.script.descHtml2png') }}</span>
            <span v-else class="section-label">{{ t('editor.script.descScript') }}</span>
          </div>
          <div
            class="flex-1 min-h-0"
            @dragover.capture="onCodeDragOver"
            @drop.capture="onCodeDrop"
          >
            <!-- 数据源读取节点：数据源选择配置 -->
            <div v-if="activeNode?.type === 'datasource.read'" class="flex h-full flex-col gap-[var(--pad-row)] scroll-area p-[16px]">
              <UiField :label="t('editor.script.fieldDatasource')" required>
                <UiSelect
                  block
                  :model-value="dataSourceId"
                  :options="dataSourceOptions"
                  :placeholder="t('editor.script.placeholderDatasource')"
                  @update:model-value="dataSourceId = $event"
                />
                <p v-if="!dataSourceOptions.length" class="m-0 mt-[4px] text-[11px] leading-[1.5] text-3">
                  {{ t('editor.script.noDatasource') }}
                </p>
              </UiField>
              <UiField :label="t('editor.script.fieldMaxRows')" :hint="t('editor.script.maxRowsHint')">
                <UiInput
                  type="number"
                  block
                  :model-value="maxRows"
                  @update:model-value="maxRows = Number($event)"
                />
              </UiField>
            </div>
            <!-- HTML 转图片节点：渲染配置（HTML 留空 = 自动取上游输出） -->
            <div v-else-if="activeNode?.type === 'render.html2png'" class="flex h-full flex-col gap-[var(--pad-row)] scroll-area p-[16px]">
              <UiField :label="t('editor.script.fieldHtml')" :hint="t('editor.script.htmlHint')">
                <UiInput v-model="h2pHtml" multiline :rows="6" mono block :placeholder="t('editor.script.placeholderHtml')" />
              </UiField>
              <UiField :label="t('editor.script.fieldViewport')">
                <UiInput
                  type="number"
                  block
                  :model-value="h2pWidth"
                  @update:model-value="h2pWidth = Number($event)"
                />
              </UiField>
              <UiField :label="t('editor.script.fieldScale')" :hint="t('editor.script.scaleHint')">
                <UiInput
                  type="number"
                  block
                  :model-value="h2pScale"
                  @update:model-value="h2pScale = Number($event)"
                />
              </UiField>
              <UiField :label="t('editor.script.fieldBackground')">
                <UiInput
                  block
                  :model-value="h2pBackground"
                  @update:model-value="h2pBackground = $event"
                />
              </UiField>
            </div>
            <!-- JS 加工节点：Monaco 编辑器 -->
            <!-- 脚本编辑用语义配色：关键字/字符串/数字/类型各占一色，长时间写 JS 靠色相分辨结构 -->
            <MonacoEditor
              v-else-if="activeNode && activeNode.type === 'script.js'"
              ref="codeEditor"
              v-model="code"
              language="javascript"
              syntax="color"
              :minimap="false"
            />
            <UiEmpty v-else compact icon="code" :title="t('editor.script.noEditableNode')" />
          </div>
          <!-- 脚本里的 run.x / input.x 引用：下方小字显示该变量的类型与实际数据，可复制 -->
          <ExprRefPreview
            v-if="activeNode?.type !== 'datasource.read' && activeNode?.type !== 'render.html2png'"
            bare
            :value="code"
            :workflow-id="workflow.id"
            :project-id="backProjectId ?? undefined"
            :node-key="nodeCtxKey ?? undefined"
          />
          <div class="flex h-[32px] flex-none items-center gap-[var(--pad-panel-sm)] border-t border-hairline bg-surface px-[var(--pad-panel-md)]">
            <label v-if="activeNode?.type !== 'datasource.read' && activeNode?.type !== 'render.html2png'" class="inline-flex items-center gap-[8px]">
              <span class="section-label">{{ t('editor.script.timeoutMs') }}</span>
              <UiInput
                size="sm"
                type="number"
                :model-value="timeoutMs"
                style="width: 110px"
                @update:model-value="timeoutMs = Number($event)"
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
          <div class="flex h-[40px] flex-none items-center border-b border-hairline px-[var(--pad-panel-sm)]">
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

          <div class="flex-1 min-h-0 p-[var(--pad-panel-md)] scroll-area">
            <!-- 输入 -->
            <div v-if="panelTab === 'input'" class="flex flex-col gap-[var(--pad-panel-sm)]">
              <i18n-t v-if="inputSource === 'upstream'" keypath="editor.script.upstreamReady" tag="p" class="m-0 text-[11px] leading-[1.6] text-3">
                <template #real><b class="text-1">{{ t('editor.script.upstreamRealOutput') }}</b></template>
                <template #run><code class="rounded-[var(--r-xs)] bg-subtle px-[4px] py-[1px] font-[var(--font-mono)] text-2">run</code></template>
              </i18n-t>
              <i18n-t v-else-if="inputSource === 'sample'" keypath="editor.script.upstreamMissing" tag="p" class="m-0 text-[11px] leading-[1.6] text-3">
                <template #run><code class="rounded-[var(--r-xs)] bg-subtle px-[4px] py-[1px] font-[var(--font-mono)] text-2">run</code></template>
              </i18n-t>
              <i18n-t v-else keypath="editor.script.upstreamNone" tag="p" class="m-0 text-[11px] leading-[1.6] text-3">
                <template #run><code class="rounded-[var(--r-xs)] bg-subtle px-[4px] py-[1px] font-[var(--font-mono)] text-2">run</code></template>
              </i18n-t>
              <UiInput v-model="sampleInput" multiline :rows="12" mono block />
              <p v-if="inputError" class="m-0 text-[11px] text-[var(--state-danger)]">{{ inputError }}</p>
            </div>

            <!-- 输出 -->
            <div v-else-if="panelTab === 'output'" class="flex h-full min-h-0 flex-col gap-[var(--pad-panel-sm)]">
              <div class="flex items-center justify-between gap-[8px]">
                <UiBadge size="sm" :tone="RUN_TONE[runStatus]">
                  <UiStatusDot :status="runStatus" :size="6" />
                  {{ t('editor.script.status.' + runStatus) }}
                </UiBadge>
                <span v-if="runDuration !== null" class="font-[var(--font-mono)] text-3">{{ formatDuration(runDuration) }}</span>
              </div>

              <div v-if="runError" class="flex gap-[8px] border rounded-[var(--r-card)] bg-[var(--state-danger-tint)] p-[var(--pad-panel-sm)] text-[11px] text-1 [border-color:var(--state-danger)]">
                <UiIcon name="times-circle" />
                <pre class="m-0 whitespace-pre-wrap break-words font-[var(--font-mono)] text-[11px] leading-[1.6]">{{ runError }}</pre>
              </div>

              <!-- 逐步输出：每个节点一段，直接看出整条流每步执行的是哪个节点、拿到什么 -->
              <!-- 当前节点输出：上游只是喂入，中间输出不上屏 -->
              <div v-if="lastStepOutput" class="flex min-h-0 flex-1 flex-col gap-[8px]">
                <p class="m-0 flex-none text-[11px] text-3">
                  {{ t('editor.script.stopAtHint') }}
                </p>
                <UiResultPreview :value="lastStepOutput.value" class="flex-none" />
                <div class="flex min-h-0 flex-1 flex-col gap-[var(--pad-chip)] overflow-hidden border border-hairline rounded-[var(--r-card)] bg-[var(--surface-sunken)] p-[var(--pad-panel-sm)]">
                  <div class="flex flex-none items-center gap-[var(--pad-chip)]">
                    <span class="truncate text-[11px] font-medium text-1">{{ lastStepOutput.nodeName }}</span>
                    <UiBadge size="sm" tone="neutral">{{ t('editor.script.currentBadge') }}</UiBadge>
                  </div>
                  <pre class="m-0 min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words font-[var(--font-mono)] text-[11px] leading-[1.6] text-2">{{ prettyOutput(lastStepOutput.value) }}</pre>
                </div>
              </div>

              <template v-else-if="resultValue !== null">
                <UiResultPreview :value="resultValue" class="flex-none" />
                <pre class="m-0 whitespace-pre-wrap break-words rounded-[var(--r-card)] bg-[var(--surface-sunken)] p-[var(--pad-panel-md)] font-[var(--font-mono)] text-[11.5px] leading-[1.6] text-2">{{ prettyOutput(resultValue) }}</pre>
              </template>

              <UiEmpty
                v-else-if="runStatus === 'idle'"
                compact
                icon="play"
                :title="t('editor.script.emptyOutputTitle')"
                :description="t('editor.script.emptyOutputDesc')"
              />
            </div>

            <!-- 日志 -->
            <div v-else class="flex flex-col gap-[var(--pad-panel-sm)]">
              <div v-if="consoleLines.length" class="flex flex-col gap-[2px] font-[var(--font-mono)] text-[11.5px] leading-[1.6]">
                <div
                  v-for="(line, index) in consoleLines"
                  :key="index"
                  class="flex gap-[8px] rounded-[var(--r-xs)] px-[4px] py-[2px]"
                  :class="line.level === 'warn'
                    ? 'bg-[var(--state-warning-tint)] text-[var(--state-warning)]'
                    : line.level === 'error'
                      ? 'bg-[var(--state-danger-tint)] text-[var(--state-danger)]'
                      : ''"
                >
                  <span class="flex-none text-3">{{ line.ts.slice(11, 19) }}</span>
                  <span v-if="line.source" class="flex-none max-w-[40%] truncate font-[var(--font-mono)] text-[11px] text-3">[{{ line.source }}]</span>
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
      :title="t('editor.common.sourceTitle')"
      :description="t('editor.common.sourceDesc')"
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
          @click="api.clipboard.writeText(sourceCode); ui.toast(t('editor.common.copied'), 'success')"
        >
          {{ t('editor.common.copyAll') }}
        </UiButton>
      </template>
    </UiDialog>

    <RenameWorkflowDialog
      :open="renameOpen"
      :workflow="workflow"
      @update:open="renameOpen = $event"
      @renamed="name = $event"
    />

    <!-- AI 助手侧栏：修改画布立即落库（script 编辑器无撤销栈） -->
    <AiAssistantPanel :open="aiOpen" mode="editor" :workflow-id="workflow.id" :workflow-type="workflow.type"
      :workflow-name="workflow.name" :get-graph="() => graph" :get-selected-node="() => activeNode"
      :can-apply-code="true"
      @close="aiOpen = false" @apply="applyAiGraph" @apply-code="applyAiCode" />
  </div>
</template>
