<script setup lang="ts">
/**
 * 循环体编辑器：循环节点的「内部子画布」。
 *
 * 打开方式：编排画布上循环节点卡的铅笔按钮（或检查器入口）。
 * 布局三段：
 *  - 顶栏：返回 + 面包屑 + 「执行到循环节点」（跑完上游，右侧数据面板就有料了）
 *  - 左列：工作流库（与外层同一个 ProjectPalette，点击/拖入都落到循环体）
 *  - 中间：循环体子画布（Vue Flow + 节点卡，连线规则与外层完全一致）
 *  - 右栏：上游数据预览 —— 上游喂给循环节点的完整输出 + 迭代项求值结果，
 *    这就是「内部编辑时看到上游的数据」：改表达式之前先看清数据长什么样。
 *
 * 循环体内每个节点对每一项数据执行一遍；某项失败时按「继续执行」开关决定跳过或中断。
 */
import { computed, inject, markRaw, onMounted, onUnmounted, provide, ref, watch, type Ref } from 'vue'
import { useRouter } from 'vue-router'
import { MarkerType, VueFlow, useVueFlow, type Connection, type Edge, type Node } from '@vue-flow/core'
import { useI18n } from 'vue-i18n'
import type { LoopItemSelection, NodeStatus, ProjectCanvasNode, RunEvent, RunNodeEvent, WorkflowType } from '@shared/types'
import { checkConnection } from '@shared/port'
import { useProjectStore, type ProjectNodeState } from '@/stores/project'
import { useRunStore } from '@/stores/run'
import { api, ev, onEvent } from '@/lib/api'
import { useWorkflowStore } from '@/stores/workflow'
import { nodeRunKey, type NodeRunResult, type StepRunState } from '@/lib/project-run'
import { compactJsonForDisplay, unwrapJsonForDisplay } from '@/lib/preview'
import { evalItemsExpr, firstIterationItem } from '@/lib/items-expr'
import { stripSidecar } from '@/lib/upstream-refs'
import JsonTree from '@/components/common/JsonTree.vue'
import UiBadge from '@/ui/UiBadge.vue'
import UiButton from '@/ui/UiButton.vue'
import UiDialog from '@/ui/UiDialog.vue'
import UiField from '@/ui/UiField.vue'
import UiIcon from '@/ui/UiIcon.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiInput from '@/ui/UiInput.vue'
import UiEmpty from '@/ui/UiEmpty.vue'
import MonacoEditor from '@/components/common/MonacoEditor.vue'
import ProjectPalette from './ProjectPalette.vue'
import ProjectNodeCard from './ProjectNodeCard.vue'
import ProjectEdge from './ProjectEdge.vue'

const props = defineProps<{
  /** 循环节点的 nodeKey（外层画布上的） */
  forKey: string
  /** 外层画布的环节数据：上游输出与迭代项求值都从这里取 */
  steps: StepRunState[]
}>()

const emit = defineEmits<{ close: [] }>()

const store = useProjectStore()
const runStore = useRunStore()
const workflowStore = useWorkflowStore()
const router = useRouter()
const { t } = useI18n()
const nodeTypes = { prj: markRaw(ProjectNodeCard) }
const edgeTypes = { prj: markRaw(ProjectEdge) }
const { screenToFlowCoordinate, zoomIn, zoomOut, fitView } = useVueFlow()
const ui = inject<{ toast: (title: string, tone?: string, detail?: string) => void } | null>('ui-store', null)
/** 外层画布的「执行到此节点」：body 内节点卡的运行按钮走这里，给出引导提示 */
const runFromNode = inject<
  ((nodeKey: string, loopItem?: LoopItemSelection) => Promise<NodeRunResult>) | null
>(nodeRunKey, null)

/** 只跑选中的一项：把循环节点 key + 索引随测试运行载荷送进引擎 */
function runToFor(index?: number): void {
  if (!runFromNode) {
    ui?.toast(t('editor.body.needCanvasRun'), 'warning')
    return
  }
  void runFromNode(props.forKey, index === undefined ? undefined : { nodeKey: props.forKey, index })
}

const owner = computed(() => store.canvas.nodes.find((node) => node.nodeKey === props.forKey) ?? null)
const control = computed(() => owner.value?.control ?? null)
const body = computed(() => control.value?.body ?? { nodes: [], edges: [] })

/** 循环体内部节点的解析状态：store 按 `循环节点key//内部key` 存 */
const bodyStates = computed<Record<string, ProjectNodeState>>(() => {
  const map: Record<string, ProjectNodeState> = {}
  for (const [key, state] of Object.entries(store.nodeStates)) {
    if (key.startsWith(`${props.forKey}//`)) map[key.slice(props.forKey.length + 2)] = state
  }
  return map
})

/* ---------------- 子画布图谱同步（与 ProjectCanvas 同一套模式） ---------------- */

const flowNodes = ref([]) as Ref<Node[]>
const flowEdges = ref([]) as Ref<Edge[]>

function fallbackState(node: ProjectCanvasNode): ProjectNodeState {
  return {
    nodeKey: node.nodeKey,
    kind: node.kind,
    workflowId: node.workflowId,
    projectId: node.projectId,
    workflow: null,
    name: t('editor.body.loading'),
    type: null,
    ports: { inputs: [{ key: 'input', label: t('project.canvas.inputPort'), dataType: 'any' }], outputs: [] },
    control: null
  }
}

const structureKey = computed(
  () =>
    body.value.nodes
      .map((node) => {
        const state = bodyStates.value[node.nodeKey]
        const ports = (state?.ports.outputs ?? []).map((port) => port.key).join('+')
        return `${node.nodeKey}:${node.position.x},${node.position.y}:${node.workflowId ?? ''}:${state?.name ?? ''}:${ports}`
      })
      .join('|') +
    '#' +
    body.value.edges.map((edge) => `${edge.id}:${edge.source}.${edge.sourceHandle ?? ''}>${edge.target}`).join('|')
)

function syncFlow(): void {
  flowNodes.value = body.value.nodes.map((node, index) => ({
    id: node.nodeKey,
    type: 'prj',
    position: { x: node.position.x, y: node.position.y },
    data: {
      state: bodyStates.value[node.nodeKey] ?? fallbackState(node),
      index,
      status: 'pending' as NodeStatus,
      error: null,
      active: false,
      inBody: true
    }
  }))
  flowEdges.value = body.value.edges.map((edge) => ({
    id: edge.id,
    type: 'prj',
    source: edge.source,
    sourceHandle: edge.sourceHandle ?? undefined,
    target: edge.target,
    targetHandle: edge.targetHandle ?? undefined,
    animated: false,
    markerEnd: MarkerType.ArrowClosed,
    style: { strokeWidth: 1.5, stroke: 'var(--text-tertiary)' }
  }))
}

watch(structureKey, syncFlow, { immediate: true })

/* ---------------- 连线 / 拖动 / 拖入 ---------------- */

const rejection = ref<string | null>(null)

function isValidConnection(connection: Connection): boolean {
  const check = checkConnection(connection, [], store.outPort, store.inPort)
  const reason = check.ok ? null : check.reason
  if (rejection.value !== reason) rejection.value = reason
  return check.ok
}

function onConnect(connection: Connection): void {
  const check = checkConnection(connection, body.value.edges, store.outPort, store.inPort)
  if (!check.ok) {
    rejection.value = check.reason
    return
  }
  rejection.value = null
  store.connectBody(props.forKey, connection)
}

function onNodeDragStop(payload: { node: Node }): void {
  store.moveBodyNode(props.forKey, payload.node.id, {
    x: Math.round(payload.node.position.x),
    y: Math.round(payload.node.position.y)
  })
}

function onDragOver(event: DragEvent): void {
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
}

function onDrop(event: DragEvent): void {
  event.preventDefault()
  const point = screenToFlowCoordinate({ x: event.clientX, y: event.clientY })
  const position = { x: Math.round(point.x), y: Math.round(point.y) }
  const projectId = event.dataTransfer?.getData('application/flowpilot-project')
  const workflowId = event.dataTransfer?.getData('application/flowpilot-workflow')
  if (!projectId && !workflowId) return
  store.addBodyNode(props.forKey, projectId ? { projectId } : { workflowId }, position)
}

function addToBody(id: string): void {
  const center = { x: 120 + (body.value.nodes.length % 4) * 36, y: 80 + (body.value.nodes.length % 4) * 36 }
  store.addBodyNode(props.forKey, { workflowId: id }, center)
}

function addProjectToBody(id: string): void {
  const center = { x: 120 + (body.value.nodes.length % 4) * 36, y: 80 + (body.value.nodes.length % 4) * 36 }
  store.addBodyNode(props.forKey, { projectId: id }, center)
}

/* ---------------- 循环体内新建工作流 ---------------- */

/** 新建对话框：选类型 + 名称（可留空自动命名），创建后直接加入循环体 */
const createOpen = ref(false)
const creating = ref(false)
const createType = ref<WorkflowType>('http')
const createName = ref('')

const TYPE_META = computed<Record<WorkflowType, { label: string }>>(() => ({
  page: { label: t('project.workflowTypes.page') },
  http: { label: t('project.workflowTypes.http') },
  script: { label: t('project.workflowTypes.script') }
}))

function openCreate(): void {
  createType.value = 'http'
  createName.value = ''
  createOpen.value = true
}

async function submitCreate(): Promise<void> {
  creating.value = true
  try {
    const created = await workflowStore.create({
      name: createName.value.trim() || `${TYPE_META.value[createType.value].label} ${body.value.nodes.length + 1}`,
      type: createType.value,
      description: null
    })
    createOpen.value = false
    // palette 列表来自 store.workflows：先刷新再入循环体
    await store.refreshWorkflows()
    addToBody(created.id)
    ui?.toast(t('project.view.toasts.created', { name: created.name }), 'success', t('project.view.toasts.createdDetail'))
  } catch (error) {
    ui?.toast(t('project.view.toasts.createFailed'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    creating.value = false
  }
}

/* ---------------- 点击卡片进编辑页 ---------------- */

/** 循环体内工作流卡：点卡片上的编辑图标进入该工作流编辑页（卡片本身只负责拖拽 / 连线，点了不跳转） */
function openWorkflowNode(nodeKey: string): void {
  // 节点卡传入的 state.nodeKey 是复合键（for//inner），bodyStates 的键已剥掉前缀，先归一再查
  const prefix = `${props.forKey}//`
  const innerKey = nodeKey.startsWith(prefix) ? nodeKey.slice(prefix.length) : nodeKey
  const state = bodyStates.value[innerKey]
  if (!state || state.kind !== 'workflow' || !state.workflowId) return
  void router.push({
    path: `/workflow/${state.workflowId}`,
    query: { project: store.project?.id, node: `${props.forKey}//${innerKey}` }
  })
}
/** 注入给节点卡：只有循环体子画布提供了这个回调，卡片才显示编辑图标 */
provide('project:edit-node', openWorkflowNode)

/* ---------------- 上游数据预览 ---------------- */

/** 进入循环节点时的上下文快照 = 上游喂进来的完整输出 */
const upstreamOutput = computed(() => props.steps.find((step) => step.nodeKey === props.forKey)?.inputs ?? null)
/** 循环节点求值结果：跑过时是 { items, count }（或失败原因） */
const loopOutput = computed(() => props.steps.find((step) => step.nodeKey === props.forKey)?.output ?? null)

/* ---------------- 运行记录：内部节点输出 ---------------- */

/**
 * 最近一次运行的节点输出（context.nodeOutputs）。
 * 键是画布 nodeKey：循环体内部节点是 `循环节点//内部节点` 复合键，循环节点本身是普通键。
 */
const runOutputs = ref<Record<string, unknown>>({})
/** 同一份运行记录的节点事件：复合键缺失时（旧运行记录 / 主进程未重启）用事件里的输出兜底 */
const runEvents = ref<RunNodeEvent[]>([])

async function loadRunOutputs(runIdOverride?: string): Promise<void> {
  const projectId = store.project?.id
  if (!runIdOverride && !projectId) return
  const project = projectId ? await api.project.get(projectId).catch(() => null) : null
  // 输出预览按本次 runId 取；其余入口仍退回项目最近一次测试 / 正式运行
  const fallback = runStore.finished.find((item) => item.projectId === projectId)
  const runId = runIdOverride ?? project?.lastTestRunId ?? fallback?.runId ?? null
  if (!runId) {
    runOutputs.value = {}
    runEvents.value = []
    return
  }
  const detail = await api.log.detail(runId).catch(() => null)
  runOutputs.value =
    (detail?.record.context as { nodeOutputs?: Record<string, unknown> } | null)?.nodeOutputs ?? {}
  runEvents.value = detail?.events ?? []
}

onMounted(() => void loadRunOutputs())
watch(() => props.forKey, () => void loadRunOutputs())
/** 运行结束 / 换了最近一次测试运行后，内部节点输出才有新值 */
watch(
  () => store.project?.lastTestRunId,
  () => void loadRunOutputs()
)
watch(
  () => props.steps.find((step) => step.nodeKey === props.forKey)?.status,
  (status, prev) => {
    if (status !== prev && (status === 'success' || status === 'failed' || status === 'running')) {
      void loadRunOutputs()
    }
  }
)

/** 事件兜底：内部节点的事件是引擎子图原样上报的（nodeKey 不带循环前缀） */
function outputOfEvent(nodeKey: string): { value: unknown; hasRun: boolean } {
  for (let index = runEvents.value.length - 1; index >= 0; index -= 1) {
    const event = runEvents.value[index]
    if (event.nodeKey !== nodeKey || event.event !== 'success') continue
    return { value: event.payload ?? null, hasRun: true }
  }
  return { value: undefined, hasRun: false }
}

/** 取画布 key 的最近一次输出：复合键优先（完整数据），否则退回事件快照（可能被截断） */
function outputOf(runKey: string, eventKey: string): { value: unknown; hasRun: boolean } {
  if (runKey in runOutputs.value) {
    return { value: stripSidecar(runOutputs.value[runKey]), hasRun: true }
  }
  const fromEvents = outputOfEvent(eventKey)
  return { value: stripSidecar(fromEvents.value), hasRun: fromEvents.hasRun }
}

/**
 * 循环节点收到的上游数据 = 循环体外的「全局数据」。
 * 优先用本次环节快照（step.inputs 是 `{ input: 上游输出 }` 外壳），
 * 快照没有（重开页面后运行状态是回填的）时按运行记录里的上游节点输出还原。
 */
const loopEntry = computed<{ value: unknown; hasRun: boolean }>(() => {
  const shell = props.steps.find((step) => step.nodeKey === props.forKey)?.inputs
  if (shell !== null && shell !== undefined && typeof shell === 'object') {
    const record = shell as { input?: unknown }
    const value = 'input' in record ? record.input : shell
    if (value !== undefined) return { value, hasRun: true }
  } else if (shell !== undefined) {
    return { value: shell, hasRun: true }
  }
  for (const edge of store.canvas.edges) {
    if (edge.target !== props.forKey) continue
    const resolved = outputOf(edge.source, edge.source)
    if (resolved.hasRun) return resolved
  }
  return { value: undefined, hasRun: false }
})

/** 上游输出预览：环节快照优先，没有就退回运行记录里的循环入口数据（字符串 JSON 先解包，展示无转义） */
const upstreamJson = computed(() => {
  const value = upstreamOutput.value ?? (loopEntry.value.hasRun ? loopEntry.value.value : null)
  return value === null ? null : compactJsonForDisplay(JSON.stringify(unwrapJsonForDisplay(value), null, 2))
})
const loopJson = computed(() =>
  loopOutput.value === null
    ? null
    : compactJsonForDisplay(JSON.stringify(unwrapJsonForDisplay(loopOutput.value), null, 2))
)
/** 迭代数组求值预览：引擎对 items 表达式做的事就是「在 input 上取一段数据」。
 * 渲染端 CSP 禁 eval/new Function，走 lib/items-expr 的轻量路径求值（run.a.b、input.list[0]），
 * 覆盖数据选取类表达式；函数调用/运算等复杂形态回退显示上次运行的迭代结果。 */
const evaluatedItems = computed<unknown[] | null>(() => {
  const expr = control.value?.items?.trim() || 'input'
  if (!loopEntry.value.hasRun) return null
  const value = evalItemsExpr(expr, loopEntry.value.value)
  return Array.isArray(value) ? value : null
})
interface LoopItemPreview {
  /** 原始轮次（0 基）：引擎按它取项，也是 $index 的值 */
  index: number
  value: unknown
}

const itemCount = computed(() => {
  if (evaluatedItems.value) return evaluatedItems.value.length
  const out = loopOutput.value as {
    done?: { items?: unknown[]; count?: number }
    items?: unknown[]
    count?: number
  } | null
  const rounds = out?.done?.items
  if (Array.isArray(rounds)) return rounds.length
  const items = out?.items
  return Array.isArray(items) ? items.length : (typeof out?.count === 'number' ? out.count : null)
})

/**
 * 单次运行候选：优先编辑器实时求值，回退上次运行的迭代汇总。
 * 循环节点落库输出是 { done: { items: [{ index, output }] } }，必须保留原始 index ——
 * 上次只跑了第 3 项时列表里只有一项，点它仍要跑第 3 项而不是第 1 项。
 */
const previewItems = computed<LoopItemPreview[]>(() => {
  if (evaluatedItems.value?.length) {
    return evaluatedItems.value.map((value, index) => ({ index, value }))
  }
  const out = loopOutput.value as {
    done?: { items?: Array<{ index?: number; output?: unknown }> }
    items?: unknown[]
  } | null
  const rounds = out?.done?.items
  if (Array.isArray(rounds) && rounds.length) {
    return rounds.map((round, i) => ({
      index: typeof round.index === 'number' ? round.index : i,
      value: round.output
    }))
  }
  return Array.isArray(out?.items)
    ? out.items.map((value, index) => ({ index, value }))
    : []
})
const selectedItemIndex = ref(0)
watch(previewItems, (items) => {
  if (!items.some((item) => item.index === selectedItemIndex.value)) {
    selectedItemIndex.value = items[0]?.index ?? 0
  }
})

/* ---------------- 节点详情：点击画布节点，右侧查看 / 直接编辑 ---------------- */

const panelTab = ref<'upstream' | 'loop' | 'node'>('upstream')

/** 当前选中的 body 内节点 key */
const selectedKey = ref<string | null>(null)
const selectedState = computed(() =>
  selectedKey.value ? (bodyStates.value[selectedKey.value] ?? null) : null
)

/* ---------------- 前面节点的数据：选中节点时看它拿到的上游输出 ---------------- */

interface IncomingDatum {
  key: string
  name: string
  /** 数据来历：循环体内上游 / 首节点迭代项 / 循环入口 */
  note: string
  output: unknown
  hasRun: boolean
}

const incomingOpen = ref(true)

/**
 * 选中节点的「前面节点的数据」：
 *  - 循环体内有入边 → 直接上游节点（子画布里的前序步骤）的最近一次输出；
 *  - 首节点 → 引擎喂的 input 是当前迭代项；
 *  - 每个节点都额外带上「循环入口」（循环节点自己的上游 = 循环体外的全局数据），
 *    这样循环前面那个提取节点的数据在循环体内任意节点都查得到。
 */
const incomingData = computed<IncomingDatum[]>(() => {
  const key = selectedKey.value
  if (!key) return []
  const sources = body.value.edges.filter((edge) => edge.target === key).map((edge) => edge.source)
  const list: IncomingDatum[] = []

  // 首节点：迭代项 = 引擎真正喂给它的 input，即 items 表达式求值结果的第一项
  if (!sources.length) {
    const first = firstIterationItem(control.value?.items, loopEntry.value.value)
    if (first !== undefined) {
      list.push({
        key: `${props.forKey}//@item`,
        name: t('editor.body.itemFirst'),
        note: t('editor.body.noteFirstInput'),
        output: stripSidecar(first),
        hasRun: true
      })
    }
  }

  for (const source of sources) {
    const resolved = outputOf(`${props.forKey}//${source}`, source)
    list.push({
      key: `${props.forKey}//${source}`,
      name: bodyStates.value[source]?.name ?? source,
      note: t('editor.body.noteBodyUpstream'),
      output: resolved.value,
      hasRun: resolved.hasRun
    })
  }

  if (loopEntry.value.hasRun) {
    list.push({
      key: props.forKey,
      name: t('editor.body.loopEntryName'),
      note: t('editor.body.noteLoopEntry'),
      output: stripSidecar(loopEntry.value.value),
      hasRun: true
    })
  }
  return list
})

const detailLoading = ref(false)
const detailName = ref('')
const detailType = ref<WorkflowType | null>(null)
/** script 工作流：draft 第一个 script.js 节点的代码（可直接编辑保存） */
const scriptCode = ref('')
/** 已保存基线：scriptCode 与它的差值 = 就地编辑器的「未保存」脏标记 */
const savedScriptCode = ref('')
/** 就地编辑器有未保存改动（加载/保存后两边同步，切节点自动归零） */
const scriptDirty = computed(() => detailType.value === 'script' && scriptCode.value !== savedScriptCode.value)
const savingScript = ref(false)

/* 独立脚本编辑界面：右栏 textarea 适合小改，写整段脚本用 Monaco（与数据加工流同一套配置） */
const studioOpen = ref(false)
const studioCode = ref('')
/** 编辑器里的内容与已保存内容不一致 */
const studioDirty = computed(() => studioOpen.value && studioCode.value !== scriptCode.value)

function openScriptStudio(): void {
  studioCode.value = scriptCode.value
  studioOpen.value = true
}

/** 关掉独立编辑器：未保存的改动直接丢弃（按钮上已写明「放弃修改」） */
function closeScriptStudio(): void {
  studioOpen.value = false
  studioPreviewOpen.value = false
  studioPreviewPhase.value = 'idle'
  studioPreviewValue.value = null
  studioPreviewError.value = ''
}

async function saveScriptStudio(): Promise<void> {
  const ok = await persistScript(studioCode.value)
  if (ok) studioCode.value = scriptCode.value
}

/* ---------------- 完整编辑器底部：第 1 轮输出预览 ---------------- */

type StudioPreviewPhase = 'idle' | 'running' | 'success' | 'failed'

const studioPreviewOpen = ref(false)
const studioPreviewPhase = ref<StudioPreviewPhase>('idle')
const studioPreviewValue = ref<unknown>(null)
const studioPreviewError = ref('')
/** 本次预览的目标内部节点 key（完整编辑器只会预览当前选中节点） */
const studioPreviewTarget = ref<string | null>(null)
/** 已受理的运行：run:end 按 runId 精确匹配，避免误收画布上其它运行的结果 */
const studioPreviewRunId = ref<string | null>(null)
const studioPreviewing = computed(() => studioPreviewPhase.value === 'running')
/** 极快脚本可能在 startFull 应答返回前就跑完：暂存终态，应答到达后再配对 */
const previewEnds = new Map<string, RunEvent>()
let offPreviewRunEvent: (() => void) | null = null

function handlePreviewRunEvent(event: RunEvent): void {
  if (event.type !== 'run:end') return
  previewEnds.set(event.runId, event)
  if (previewEnds.size > 20) {
    const oldest = previewEnds.keys().next().value
    if (oldest) previewEnds.delete(oldest)
  }
  if (studioPreviewRunId.value !== event.runId) return
  previewEnds.delete(event.runId)
  studioPreviewRunId.value = null
  void finishStudioPreview(event)
}

onMounted(() => {
  offPreviewRunEvent = onEvent(ev.runEvent, handlePreviewRunEvent)
})
onUnmounted(() => {
  offPreviewRunEvent?.()
  offPreviewRunEvent = null
  previewEnds.clear()
})

/** 终态到达后读取该 runId 的完整输出；复合键与「前面节点的数据」同一套 */
async function finishStudioPreview(event: RunEvent): Promise<void> {
  const targetKey = studioPreviewTarget.value
  studioPreviewTarget.value = null
  await loadRunOutputs(event.runId)
  const failed = event.status !== 'success'
  if (failed) {
    studioPreviewPhase.value = 'failed'
    studioPreviewError.value = event.message ?? t('editor.body.outputPreviewFailed')
  }
  if (!targetKey) return
  const result = outputOf(`${props.forKey}//${targetKey}`, targetKey)
  if (result.hasRun) {
    studioPreviewValue.value = result.value
    if (!failed) studioPreviewPhase.value = 'success'
  } else if (!failed) {
    studioPreviewPhase.value = 'failed'
    studioPreviewError.value = t('editor.body.outputPreviewNoOutput')
  }
}

/**
 * 预览当前脚本节点第 1 轮的输出：先落盘当前编辑内容，再把运行裁到
 * 「循环节点 // 当前节点」，同时把循环收窄到第 0 项，后续节点与迭代都不跑。
 */
async function previewStudioOutput(): Promise<void> {
  if (!runFromNode) {
    ui?.toast(t('editor.body.needCanvasRun'), 'warning')
    return
  }
  const targetKey = selectedKey.value
  if (!targetKey) {
    ui?.toast(t('editor.body.outputPreviewNeedNode'), 'warning')
    return
  }
  if (studioPreviewing.value) return
  if (studioDirty.value) {
    const saved = await persistScript(studioCode.value)
    if (!saved) {
      ui?.toast(t('editor.body.outputPreviewSaveFailed'), 'danger')
      return
    }
  }

  studioPreviewOpen.value = true
  studioPreviewPhase.value = 'running'
  studioPreviewValue.value = null
  studioPreviewError.value = ''
  studioPreviewTarget.value = targetKey
  try {
    const result = await runFromNode(`${props.forKey}//${targetKey}`, { nodeKey: props.forKey, index: 0 })
    if (!result.ok || !result.runId) {
      studioPreviewPhase.value = 'failed'
      studioPreviewError.value = result.error ?? t('editor.body.outputPreviewFailed')
      studioPreviewTarget.value = null
      return
    }
    studioPreviewRunId.value = result.runId
    const ended = previewEnds.get(result.runId)
    if (ended) {
      previewEnds.delete(result.runId)
      studioPreviewRunId.value = null
      void finishStudioPreview(ended)
    }
  } catch (error) {
    studioPreviewPhase.value = 'failed'
    studioPreviewError.value = error instanceof Error ? error.message : String(error)
    studioPreviewTarget.value = null
  }
}

async function selectNode(key: string): Promise<void> {
  selectedKey.value = key
  panelTab.value = 'node'
  // 独立编辑器占着整屏，选中别的节点时先让位
  studioOpen.value = false
  const state = bodyStates.value[key]
  if (!state?.workflowId) {
    detailType.value = null
    detailName.value = ''
    return
  }
  detailLoading.value = true
  try {
    const wf = await api.workflow.get(state.workflowId)
    if (!wf) throw new Error(t('editor.body.workflowMissing'))
    detailName.value = wf.name
    detailType.value = wf.type
    const scriptNode = (wf.draft?.nodes ?? []).find((node) => node.type === 'script.js')
    scriptCode.value = scriptNode ? String(scriptNode.config?.code ?? '') : ''
    savedScriptCode.value = scriptCode.value
  } catch (error) {
    ui?.toast(t('editor.body.loadDetailFailed'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    detailLoading.value = false
  }
}

/** 保存脚本：把编辑后的代码写回该工作流 draft 的第一个 script.js 节点 */
async function saveScript(): Promise<void> {
  await persistScript(scriptCode.value)
}

/** 写回脚本代码；成功时同步面板里的副本，返回是否成功 */
async function persistScript(code: string): Promise<boolean> {
  const workflowId = selectedState.value?.workflowId
  if (!workflowId || savingScript.value) return false
  savingScript.value = true
  try {
    const wf = await api.workflow.get(workflowId)
    if (!wf) throw new Error(t('editor.body.workflowMissing'))
    const draft = structuredClone(wf.draft)
    const scriptNode = (draft.nodes ?? []).find((node) => node.type === 'script.js')
    if (!scriptNode) throw new Error(t('editor.body.noScriptNode'))
    scriptNode.config = { ...scriptNode.config, code }
    await api.workflow.saveGraph(workflowId, draft)
    scriptCode.value = code
    savedScriptCode.value = code
    ui?.toast(t('editor.body.scriptSaved'), 'success')
    return true
  } catch (error) {
    ui?.toast(t('editor.body.scriptSaveFailed'), 'danger', error instanceof Error ? error.message : String(error))
    return false
  } finally {
    savingScript.value = false
  }
}

/** 打开该节点的工作流编辑器（非 script 类型在循环体里只读详情，编辑进编辑器） */
function openWorkflowEditor(): void {
  const state = selectedState.value
  if (!state?.workflowId) return
  const projectId = String(router.currentRoute.value.query.project ?? '')
  router.push(`/workflow/${state.workflowId}?project=${projectId}&node=${props.forKey}//${selectedKey.value}`)
}
</script>

<template>
  <div class="absolute inset-0 z-30 flex min-h-0 flex-col bg-[var(--surface-app)]">
    <header class="flex h-[34px] flex-none items-center gap-[8px] border-b border-hairline bg-surface px-[var(--pad-panel-sm)]">
      <UiIconButton icon="chevron-left" size="sm" :title="t('editor.body.backToCanvas')" @click="emit('close')" />
      <UiIcon name="sync" class="text-[12px] text-3" />
      <span class="text-[11px] font-600 text-1">{{ control?.name || t('editor.body.defaultLoopName') }}</span>
      <span class="text-[11px] text-3">{{ t('editor.body.loopLabel') }}</span>
      <UiBadge size="sm" tone="neutral">{{ t('editor.body.innerSteps', { count: body.nodes.length }) }}</UiBadge>
      <span class="flex-1" />
      <span
        v-if="rejection"
        class="inline-flex max-w-[420px] items-center gap-[5px] overflow-hidden text-ellipsis whitespace-nowrap rounded-full bg-[var(--state-warning-tint)] px-[8px] py-[2px] text-[11px] text-[var(--state-warning-text)]"
      >
        <UiIcon name="exclamation-triangle" />
        {{ rejection }}
      </span>
      <UiButton variant="secondary" size="sm" icon="play" :title="t('editor.body.runToLoopHint')" @click="runToFor()" >
        {{ t('editor.body.runToLoop') }}
      </UiButton>
      <UiIconButton icon="search-minus" size="sm" :title="t('project.canvas.zoomOut')" @click="zoomOut()" />
      <UiIconButton icon="search-plus" size="sm" :title="t('project.canvas.zoomIn')" @click="zoomIn()" />
      <UiIconButton icon="expand" size="sm" :title="t('project.canvas.fitView')" @click="fitView({ padding: 0.2 })" />
    </header>

    <div class="flex flex-1 min-h-0">
      <aside class="flex w-[236px] flex-none flex-col border-r border-hairline bg-surface">
        <ProjectPalette
          class="flex-1"
          :workflows="store.workflows"
          :projects="store.projects"
          :current-project-id="store.project?.id"
          @add="addToBody"
          @add-project="addProjectToBody"
          @create="openCreate"
        />
      </aside>

      <!-- 循环体内新建工作流：创建后直接加入循环体（不必先关编辑器绕道空间面板） -->
      <UiDialog
        :open="createOpen"
        :title="t('project.view.createTitle')"
        :description="t('project.view.createDesc')"
        @close="createOpen = false"
      >
        <div class="flex flex-col gap-[16px]">
          <UiField :label="t('datasource.form.type')" required>
            <div class="grid grid-cols-3 gap-[8px]">
              <UiButton
                v-for="(meta, key) in TYPE_META"
                :key="key"
                variant="bare"
                class="flex cursor-pointer flex-col items-start gap-[4px] border border-hairline rounded-[var(--r-card)] bg-surface p-[var(--pad-panel-sm)] text-left transition-colors duration-[var(--t-fast)] hover:border-[var(--text-tertiary)]"
                :class="createType === key && '!border-[var(--surface-inverse)] text-1 [box-shadow:0_0_0_1px_var(--surface-inverse)]'"
                @click="createType = key as WorkflowType"
              >
                <span class="text-[11px] font-600">{{ meta.label }}</span>
              </UiButton>
            </div>
          </UiField>

          <UiField :label="t('datasource.form.name')" :hint="t('project.view.controlNameHint')">
            <UiInput v-model="createName" block :placeholder="t('project.view.controlNamePlaceholder')" @enter="submitCreate" />
          </UiField>
        </div>

        <template #footer>
          <UiButton variant="secondary" @click="createOpen = false">{{ t('common.cancel') }}</UiButton>
          <UiButton variant="primary" :loading="creating" @click="submitCreate">
            {{ t('project.view.addToCanvas') }}
          </UiButton>
        </template>
      </UiDialog>

      <div
        class="dot-grid relative flex-1 min-w-0 min-h-0 bg-[var(--surface-sunken)] [&_.vue-flow__edge-labels]:z-[1]"
        @dragover="onDragOver"
        @drop="onDrop"
      >
        <VueFlow
          v-if="body.nodes.length"
          :nodes="flowNodes"
          :edges="flowEdges"
          :node-types="nodeTypes"
          :edge-types="edgeTypes"
          :min-zoom="0.25"
          :max-zoom="1.8"
          :default-viewport="{ x: 40, y: 32, zoom: 0.9 }"
          :nodes-draggable="true"
          :nodes-connectable="true"
          :elements-selectable="false"
          :delete-key-code="null"
          :is-valid-connection="isValidConnection"
          only-render-visible-elements
          fit-view-on-init
          @connect="onConnect"
          @connect-start="rejection = null"
          @node-click="(payload) => selectNode(String(payload.node.id))"
          @node-drag-stop="onNodeDragStop"
        />
        <UiEmpty
          v-else
          compact
          icon="th-large"
          :title="t('editor.body.emptyTitle')"
          :description="t('editor.body.emptyDesc')"
        />
      </div>

      <!-- 上游数据预览：内部编辑时看到上游的数据 -->
      <aside class="flex w-[300px] flex-none flex-col border-l border-hairline bg-surface">
        <div class="flex flex-none items-center gap-[4px] border-b border-hairline px-[var(--pad-panel-sm)] py-[7px]">
          <button
            class="cursor-pointer rounded-[var(--r-chip)] px-[8px] py-[3px] text-[11px] font-600 transition-colors duration-[var(--t-fast)]"
            :class="panelTab === 'upstream' ? 'bg-subtle text-1' : 'text-3 hover:text-2'"
            @click="panelTab = 'upstream'"
          >
            {{ t('editor.body.tabUpstream') }}
          </button>
          <button
            class="cursor-pointer rounded-[var(--r-chip)] px-[8px] py-[3px] text-[11px] font-600 transition-colors duration-[var(--t-fast)]"
            :class="panelTab === 'loop' ? 'bg-subtle text-1' : 'text-3 hover:text-2'"
            @click="panelTab = 'loop'"
          >
            {{ t('editor.body.tabItems') }}
            <UiBadge v-if="itemCount !== null" size="sm" tone="neutral">{{ itemCount }}</UiBadge>
          </button>
          <button
            class="cursor-pointer rounded-[var(--r-chip)] px-[8px] py-[3px] text-[11px] font-600 transition-colors duration-[var(--t-fast)]"
            :class="panelTab === 'node' ? 'bg-subtle text-1' : 'text-3 hover:text-2'"
            @click="panelTab = 'node'"
          >
            {{ t('editor.body.tabNode') }}
          </button>
        </div>

        <div v-if="panelTab === 'upstream'" class="flex min-h-0 flex-1 flex-col">
          <p class="m-0 flex-none px-[var(--pad-panel-sm)] pt-[8px] text-[11px] leading-[1.5] text-3">
            {{ t('editor.body.upstreamHint') }}
          </p>
          <pre v-if="upstreamJson" class="m-0 min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words p-[var(--pad-panel-sm)] font-[var(--font-mono)] text-[11px] leading-[1.6] text-2">{{ upstreamJson }}</pre>
          <p v-else class="m-0 px-[var(--pad-panel-sm)] py-[16px] text-[11px] leading-[1.6] text-3">
            {{ t('editor.body.upstreamEmpty') }}
          </p>
        </div>

        <div v-else-if="panelTab === 'loop'" class="flex min-h-0 flex-1 flex-col">
          <p class="m-0 flex-none px-[var(--pad-panel-sm)] pt-[8px] text-[11px] leading-[1.5] text-3">
            <template v-if="evaluatedItems">
              {{ t('editor.body.itemsPreviewExpr', { expr: control?.items || 'input', count: evaluatedItems.length }) }}
            </template>
            <template v-else>
              {{ t('editor.body.itemsFallback') }}
            </template>
          </p>

          <!-- 单次运行：选中一项只跑这一项，循环前的链照常执行以拿到新鲜上游数据 -->
          <div v-if="previewItems.length" class="flex flex-none flex-col gap-[6px] px-[var(--pad-panel-sm)] pt-[8px]">
            <div class="flex items-center gap-[6px]">
              <span class="text-[11px] font-500 text-2">{{ t('editor.body.singleRunTitle') }}</span>
              <UiBadge size="sm" tone="neutral">{{ previewItems.length }}</UiBadge>
              <span class="flex-1" />
              <UiButton
                variant="secondary"
                size="x-sm"
                icon="play"
                :title="t('editor.body.singleRunHint')"
                @click="runToFor(selectedItemIndex)"
              >
                {{ t('editor.body.singleRun') }}
              </UiButton>
            </div>
            <div class="flex max-h-[132px] min-h-0 flex-col gap-[4px] overflow-auto scroll-area">
              <button
                v-for="item in previewItems"
                :key="item.index"
                type="button"
                class="flex cursor-pointer items-center gap-[8px] rounded-[var(--r-field)] border px-[8px] py-[4px] text-left text-[11px] transition-colors duration-[var(--t-fast)]"
                :class="selectedItemIndex === item.index
                  ? 'border-[var(--surface-inverse)] bg-subtle text-1'
                  : 'border-hairline text-2 hover:border-[var(--text-tertiary)]'"
                @click="selectedItemIndex = item.index"
              >
                <span class="flex-none font-[var(--font-mono)] text-3">#{{ item.index }}</span>
                <span class="min-w-0 flex-1 truncate font-[var(--font-mono)]">
                  {{ compactJsonForDisplay(JSON.stringify(unwrapJsonForDisplay(item.value))) }}
                </span>
              </button>
            </div>
            <p class="m-0 text-[11px] leading-[1.5] text-3">{{ t('editor.body.singleRunNote') }}</p>
          </div>

          <pre v-if="evaluatedItems" class="m-0 min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words p-[var(--pad-panel-sm)] font-[var(--font-mono)] text-[11px] leading-[1.6] text-2">{{ compactJsonForDisplay(JSON.stringify(unwrapJsonForDisplay(evaluatedItems), null, 2)) }}</pre>
          <pre v-else-if="loopJson" class="m-0 min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words p-[var(--pad-panel-sm)] font-[var(--font-mono)] text-[11px] leading-[1.6] text-2">{{ loopJson }}</pre>
          <p v-else class="m-0 px-[var(--pad-panel-sm)] py-[16px] text-[11px] leading-[1.6] text-3">
            {{ t('editor.body.itemsEmpty') }}
          </p>
        </div>

        <!-- 节点详情：点击画布节点后展示，脚本工作流可直接改脚本 -->
        <div v-else class="flex min-h-0 flex-1 flex-col">
          <template v-if="!selectedKey || !selectedState?.workflowId">
            <p class="m-0 px-[var(--pad-panel-sm)] py-[16px] text-[11px] leading-[1.6] text-3">
              {{ t('editor.body.nodeDetailHint') }}
            </p>
          </template>
          <template v-else>
            <div class="flex flex-none items-center gap-[8px] px-[var(--pad-panel-sm)] pt-[var(--pad-panel-sm)]">
              <b class="min-w-0 truncate text-[13px] font-600 text-1">{{ detailName }}</b>
              <UiBadge size="sm" tone="neutral">{{ selectedState.type ?? t('editor.body.unknownType') }}</UiBadge>
              <span class="flex-1" />
              <UiIconButton
                v-if="detailType !== 'script'"
                icon="pencil"
                size="sm"
                :icon-size="13"
                :title="t('editor.body.openWorkflowEditor')"
                @click="openWorkflowEditor"
              />
            </div>
            <p class="m-0 flex-none px-[var(--pad-panel-sm)] pt-[4px] text-[11px] leading-[1.5] text-3">
              {{ t('editor.body.portsLine', {
                inputs: selectedState.ports.inputs.map((p) => p.key).join(' / ') || '—',
                outputs: selectedState.ports.outputs.map((p) => p.key).join(' / ') || '—'
              }) }}
            </p>

            <!-- 前面节点的数据：循环体内 = 子画布前序节点的输出；首节点 = 迭代项 + 循环入口的完整上游 -->
            <div v-if="!detailLoading" class="flex flex-none flex-col gap-[var(--pad-chip)] px-[var(--pad-panel-sm)] pt-[var(--pad-panel-sm)]">
              <div class="flex items-center gap-[var(--pad-chip)]">
                <span class="text-[11px] font-500 text-2">{{ t('editor.body.incomingTitle') }}</span>
                <UiBadge v-if="incomingData.length" size="sm" tone="neutral">{{ incomingData.length }}</UiBadge>
                <span class="flex-1" />
                <UiButton variant="bare" size="x-sm" @click="incomingOpen = !incomingOpen">
                  {{ incomingOpen ? t('editor.body.collapse') : t('editor.body.expand') }}
                </UiButton>
              </div>
              <div v-if="incomingOpen" class="flex max-h-[190px] min-h-0 flex-col gap-[var(--pad-chip)] overflow-auto scroll-area">
                <div
                  v-for="item in incomingData"
                  :key="item.key"
                  class="overflow-hidden rounded-[var(--r-card)] border border-hairline"
                >
                  <div class="flex items-center gap-[var(--pad-chip)] border-b border-hairline bg-[var(--surface-sunken)] px-[8px] py-[4px]">
                    <span class="min-w-0 truncate text-[11px] font-600 text-1">{{ item.name }}</span>
                    <span class="flex-none text-[11px] text-3">{{ item.note }}</span>
                    <span class="flex-1" />
                    <span class="flex-none text-[11px]" :class="item.hasRun ? 'text-[var(--state-success)]' : 'text-3'">
                      {{ item.hasRun ? t('editor.body.runTag') : t('editor.body.noRunTag') }}
                    </span>
                  </div>
                  <div class="px-[8px] py-[5px]">
                    <JsonTree v-if="item.hasRun" :data="item.output" :expand-depth="2" />
                    <span v-else class="text-[11px] text-3">
                      {{ t('editor.body.outputMissing') }}
                    </span>
                  </div>
                </div>
                <p v-if="!incomingData.length" class="m-0 text-[11px] leading-[1.5] text-3">
                  {{ t('editor.body.incomingEmpty') }}
                </p>
              </div>
            </div>

            <div v-if="detailLoading" class="flex-1 px-[var(--pad-panel-sm)] pt-[var(--pad-row)] text-[11px] text-3">{{ t('editor.body.loading') }}</div>

            <!-- 脚本工作流：Monaco 就地编辑脚本体（撑满面板宽度与剩余高度），Ctrl+S 保存 -->
            <div
              v-else-if="detailType === 'script'"
              class="flex min-h-0 flex-1 flex-col gap-[8px] px-[var(--pad-panel-sm)] pt-[var(--pad-panel-sm)]"
              @keydown.ctrl.s.prevent="saveScript"
              @keydown.meta.s.prevent="saveScript"
            >
              <div class="flex flex-none items-center gap-[var(--pad-chip)]">
                <span class="text-[11px] font-500 text-2">{{ t('editor.body.scriptBody') }}</span>
                <UiBadge v-if="scriptDirty" size="sm" tone="warning">{{ t('editor.body.unsaved') }}</UiBadge>
                <span class="flex-1" />
                <span class="text-[11px] text-3">{{ t('editor.body.saveHint') }}</span>
              </div>
              <div class="min-h-0 flex-1 overflow-hidden rounded-[var(--r-field)] border border-hairline">
                <MonacoEditor v-model="scriptCode" language="javascript" syntax="color" :minimap="false" />
              </div>
              <p class="m-0 flex-none text-[11px] leading-[1.5] text-3">
                {{ t('editor.body.scriptVarsHint') }}
              </p>
              <div class="flex flex-none items-center gap-[var(--pad-chip)]">
                <UiButton size="sm" :disabled="savingScript || !scriptDirty" @click="saveScript">
                  {{ savingScript ? t('editor.body.saving') : t('editor.body.saveScript') }}
                </UiButton>
                <!-- 整段脚本写起来还是整屏 Monaco 舒服：独立界面，配置与数据加工流一致 -->
                <UiButton variant="secondary" size="sm" icon="code" @click="openScriptStudio">
                  {{ t('editor.body.codeEditor') }}
                </UiButton>
              </div>
            </div>

            <!-- page / http：只读详情 + 编辑入口 -->
            <p v-else class="m-0 px-[var(--pad-panel-sm)] py-[var(--pad-row)] text-[11px] leading-[1.6] text-3">
              {{ t('editor.body.readonlyHint') }}
            </p>
          </template>
        </div>
      </aside>
    </div>

    <!-- 独立脚本编辑界面：整屏 Monaco，配置与数据加工流的 script.js 节点一致 -->
    <div
      v-if="studioOpen"
      class="absolute inset-0 z-40 flex min-h-0 flex-col bg-[var(--surface-app)]"
      @keydown.ctrl.s.prevent="saveScriptStudio"
      @keydown.meta.s.prevent="saveScriptStudio"
    >
      <header class="flex h-[34px] flex-none items-center gap-[8px] border-b border-hairline bg-surface px-[var(--pad-panel-sm)]">
        <UiIconButton icon="chevron-left" size="sm" :title="t('editor.body.backToBody')" @click="closeScriptStudio" />
        <UiIcon name="code" class="text-[12px] text-3" />
        <span class="max-w-[280px] truncate text-[11px] font-600 text-1">{{ detailName }}</span>
        <span class="text-[11px] text-3">script.js</span>
        <UiBadge v-if="studioDirty" size="sm" tone="warning">{{ t('editor.body.unsaved') }}</UiBadge>
        <span class="flex-1" />
        <span class="text-[11px] text-3">{{ t('editor.body.saveHint') }}</span>
        <UiButton variant="secondary" size="sm" :disabled="savingScript" @click="closeScriptStudio">
          {{ t('editor.body.discard') }}
        </UiButton>
        <UiButton size="sm" :disabled="savingScript || !studioDirty" @click="saveScriptStudio">
          {{ savingScript ? t('editor.body.saving') : t('editor.body.saveScript') }}
        </UiButton>
      </header>

      <div class="min-h-0 flex-1">
        <MonacoEditor v-model="studioCode" language="javascript" syntax="color" :minimap="false" />
      </div>

      <!-- 完整编辑器下方：当前脚本节点第 1 轮输出预览（后续节点与迭代都不执行） -->
      <div v-if="studioPreviewOpen" class="flex h-[190px] flex-none flex-col border-t border-hairline bg-surface">
        <div class="flex h-[26px] flex-none items-center gap-[var(--pad-chip)] border-b border-hairline px-[var(--pad-panel-md)] text-[11px]">
          <span class="font-600 text-1">{{ t('editor.body.outputPreviewDone') }}</span>
          <UiBadge v-if="studioPreviewing" size="sm" tone="running">{{ t('editor.body.outputPreviewRunning') }}</UiBadge>
          <UiBadge v-else-if="studioPreviewPhase === 'success'" size="sm" tone="success">OK</UiBadge>
          <UiBadge v-else-if="studioPreviewPhase === 'failed'" size="sm" tone="danger">{{ t('editor.body.outputPreviewFailed') }}</UiBadge>
          <span class="flex-1" />
          <span class="truncate text-3">{{ t('editor.body.outputPreviewHint') }}</span>
        </div>
        <div class="min-h-0 flex-1 overflow-auto scroll-area px-[var(--pad-panel-md)] py-[var(--pad-row)]">
          <div v-if="studioPreviewing" class="flex h-full items-center justify-center gap-[8px] text-3">
            <UiIcon name="spinner" class="animate-spin text-[14px]" />
            <span>{{ t('editor.body.outputPreviewRunning') }}</span>
          </div>
          <p v-else-if="studioPreviewError" class="m-0 text-[11px] leading-[1.6] text-[var(--state-danger-text)]">{{ studioPreviewError }}</p>
          <JsonTree v-if="!studioPreviewing && studioPreviewValue !== null" :data="studioPreviewValue" :expand-depth="2" />
          <p v-else-if="!studioPreviewing && !studioPreviewError" class="m-0 text-[11px] leading-[1.6] text-3">{{ t('editor.body.outputPreviewEmpty') }}</p>
        </div>
      </div>

      <div class="flex h-[26px] flex-none items-center gap-[var(--pad-panel-sm)] border-t border-hairline bg-surface px-[var(--pad-panel-md)] text-[11px] text-3">
        <span class="truncate">{{ t('editor.body.studioVarsHint') }}</span>
        <span class="flex-1" />
        <UiButton variant="secondary" size="x-sm" icon="play" :loading="studioPreviewing"
          :disabled="studioPreviewing || savingScript || !runFromNode"
          :title="t('editor.body.outputPreviewHint')" @click="previewStudioOutput">
          {{ t('editor.body.outputPreview') }}
        </UiButton>
        <span>{{ t('editor.body.lineCount', { count: studioCode.split('\n').length }) }}</span>
      </div>
    </div>
  </div>
</template>
