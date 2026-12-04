<script setup lang="ts">
/**
 * M4 页面工作流编辑器。
 *
 * 布局：左「上下文配置」/ 中「内嵌浏览器 +（可选）底部流程图」/ 右「面板列（轨道 + 内容）」。
 * 流程构建方式：在画面中拾取元素 → 浮出动作条 → 直接生成节点（点选元素 → 添加动作）。
 */
import {
  selectorFallbackChain,
  type PickedElement,
  type PopupDismissalRecord,
  type SelectorCandidate
} from '@shared/browser'
import type {
  Credential,
  LoginMode,
  NodeStatus,
  PopupPolicy,
  Workflow,
  WorkflowGraph,
  WorkflowNode
} from '@shared/types'
import { createNodeFromSpec } from '@shared/node-spec'
import { parsePopupSelectors } from '@shared/popup'
import ContextBar from '@/components/shell/ContextBar.vue'
import RenameWorkflowDialog from '@/components/workflow/RenameWorkflowDialog.vue'
import AiAssistantPanel from '@/components/workflow/AiAssistantPanel.vue'
import BrowserCanvas from '@/components/editor/BrowserCanvas.vue'
import DomFlowPanel from '@/components/editor/DomFlowPanel.vue'
import FlowPanel from '@/components/editor/FlowPanel.vue'
import NodeConfigPanel from '@/components/editor/NodeConfigPanel.vue'
import MonacoEditor from '@/components/common/MonacoEditor.vue'
import SplitHandle from '@/components/shell/SplitHandle.vue'
import UiButton from '@/ui/UiButton.vue'
import UiChip from '@/ui/UiChip.vue'
import UiField from '@/ui/UiField.vue'
import UiInput from '@/ui/UiInput.vue'
import UiSegmented from '@/ui/UiSegmented.vue'
import UiSelect from '@/ui/UiSelect.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiToggle from '@/ui/UiToggle.vue'
import UiDialog from '@/ui/UiDialog.vue'
import UiStatusDot from '@/ui/UiStatusDot.vue'
import UiIcon from '@/ui/UiIcon.vue'
import type { IconName } from '@/ui/icons'
import type { Crumb } from '@/ui/breadcrumb'
import { useBrowserStore, VIEWPORT_PRESETS } from '@/stores/browser'
import { useDomInspectorStore } from '@/stores/dom-inspector'
import { useRunStore } from '@/stores/run'
import { useWorkflowStore } from '@/stores/workflow'
import { useUiStore } from '@/stores/ui'
import { useI18n } from 'vue-i18n'
import { api, ev, onEvent } from '@/lib/api'
import { deepClone } from '@/lib/clone'
import { formatDuration, formatRelative } from '@/lib/format'
import { findWorkflowContext, loadInputPort } from '@/lib/upstream-refs'

const props = defineProps<{ workflow: Workflow }>()

/**
 * 把「当前点中的节点」上报给外层容器：右侧「本节点收取」面板按它切换数据。
 * 循环体编辑态下报的是子图节点（与画布上看到的卡片一致）。
 */
const emit = defineEmits<{ 'select-node': [{ id: string; name: string } | null] }>()

const router = useRouter()
const route = useRoute()
const browser = useBrowserStore()
const domInspector = useDomInspectorStore()
const run = useRunStore()
const store = useWorkflowStore()
const ui = useUiStore()

// 模板要用的 store 状态/派生值按 Pinia 官方手势解成 ref：模板里直接写字段名，
// 既省掉「模板访问 store 代理」的一层间接，也让字段的响应式身份在模板中明确（自包一层 ref）。
const { html: domHtml, htmlTruncated: domHtmlTruncated, loadingTree: domTreeLoading,
  treeStale: domTreeStale, treeFramePath: domTreeFramePath, connected: browserConnected } =
  storeToRefs(browser)
const { hasUnseen: domHasUnseen } = storeToRefs(domInspector)

/* ---------------- 图与草稿 ---------------- */
// 注意：props.workflow 来自 Pinia，是响应式 Proxy，必须用 deepClone（structuredClone 会抛 DataCloneError）
const graph = ref<WorkflowGraph>(deepClone(props.workflow.draft))
const name = ref(props.workflow.name)
const renameOpen = ref(false)
/** AI 助手侧栏：问答 / 修改画布 / 失败诊断 */
const aiOpen = ref(false)
const targetUrl = ref(props.workflow.targetUrl ?? '')
const userAgent = ref('')
const loginMode = ref<LoginMode>(props.workflow.loginMode)
/** 绑定的凭证：登录态快照按凭证保存，同一网站的多条工作流共享一份会话 */
const credentialId = ref<string | null>(props.workflow.credentialId)
const credentials = ref<Credential[]>([])
const credentialOpen = ref(false)
const credentialSaving = ref(false)
// 用 ref 而不是 reactive：表单模型是一整块可重置的 draft（openCredentialDialog 会整体重填），
// 脚本内写 credentialDraft.value.x，模板经 setup 代理自动解包仍写 credentialDraft.x。
const credentialDraft = ref({
  name: '',
  site: '',
  username: '',
  password: '',
  loginUrl: '',
  autoLogin: true
})

/* ---------------- 弹窗处理 ---------------- */
/**
 * 浮层策略属于这条页面工作流：同一项目里不同站点的浮层形态各不相同，
 * 挂在项目上会让 A 站的关闭选择器跑到 B 站去点东西。
 *
 * 存进 popupPolicy 而不是直接改 props.workflow：props 是 Pinia 的响应式代理，
 * 直接写会绕过草稿态，用户还没决定保存就已经落库了。
 */
const popupPolicy = ref<PopupPolicy>({
  autoDismiss: props.workflow.popupPolicy.autoDismiss,
  closeSelectors: [...props.workflow.popupPolicy.closeSelectors]
})
/** 输入草稿：敲到一半（多个逗号、少个点）不该立刻写库影响下一次运行 */
const popupSelectorsDraft = ref(popupPolicy.value.closeSelectors.join(', '))

watch(
  () => props.workflow.popupPolicy.closeSelectors,
  (list) => {
    popupSelectorsDraft.value = list.join(', ')
  },
  { immediate: true }
)

function setPopupAutoDismiss(value: boolean): void {
  popupPolicy.value = { ...popupPolicy.value, autoDismiss: value }
  scheduleSave()
  // 浏览器已经开着时不能只改配置：页面早就加载完，必须把新策略推过去
  void browser.applyPopupPolicy({
    autoDismiss: value,
    closeSelectors: popupPolicy.value.closeSelectors
  })
}

function commitPopupSelectors(): void {
  const list = parsePopupSelectors(popupSelectorsDraft.value)
  const current = popupPolicy.value.closeSelectors
  // 内容与顺序都没变就不写库：blur 是高频事件（点一下别处就会触发）
  if (list.length === current.length && list.every((item, index) => item === current[index])) return
  popupPolicy.value = { ...popupPolicy.value, closeSelectors: list }
  popupSelectorsDraft.value = list.join(', ')
  scheduleSave()
  void browser.applyPopupPolicy({ autoDismiss: popupPolicy.value.autoDismiss, closeSelectors: list })
}

/* ---------------- 浮层监测 ---------------- */

/** 最近几条关闭记录，新的在上：排查时只看眼前这几次就够了 */
const popupRecords = computed(() => [...browser.popupLog].reverse().slice(0, 5))

/**
 * 监测状态。
 *
 * 「不知道它有没有在跑」是这个功能的信任基础：开关关着、浏览器没开、正在盯，
 * 三种状态必须能一眼分辨，否则页面上的弹窗被关掉也没人知道是谁干的。
 */
const popupMonitorState = computed<'off' | 'idle' | 'watching'>(() => {
  if (!popupPolicy.value.autoDismiss) return 'off'
  if (!browser.connected) return 'idle'
  return 'watching'
})

function formatPopupTime(ts: number): string {
  const date = new Date(ts)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/**
 * 把监测到的关闭控件路径加进自定义选择器。
 *
 * 只推「控件」而不是整个容器：容器上挂选择器容易把内容区一起点掉，
 * 而监测到的控件是被验证过「点下去浮层真的会消失」的那个元素。
 */
function appendDismissedSelector(record: PopupDismissalRecord): void {
  const selector = record.controlSelector || record.containerSelector
  if (!selector) return
  const current = popupPolicy.value.closeSelectors
  if (current.includes(selector)) return
  const list = [...current, selector].slice(0, 10)
  popupPolicy.value = { ...popupPolicy.value, closeSelectors: list }
  popupSelectorsDraft.value = list.join(', ')
  scheduleSave()
  void browser.applyPopupPolicy({ autoDismiss: popupPolicy.value.autoDismiss, closeSelectors: list })
}

const activeCredential = computed(
  () => credentials.value.find((item) => item.id === credentialId.value) ?? null
)

const credentialOptions = computed(() => [
  { value: '', label: t('editor.page.privateLogin') },
  ...credentials.value.map((item) => ({
    value: item.id,
    label: item.hasStorageState
      ? t('editor.page.credentialWithState', { name: item.name })
      : item.name
  }))
])
const activeNodeId = ref<string>(graph.value.nodes[0]?.id ?? '')
const dirty = ref(false)
const lastSavedAt = ref<string | null>(props.workflow.updatedAt)

/* ---------------- 循环体（flow.loop 的内部子图） ---------------- */
/**
 * flow.loop 的步骤不铺在顶层画布上，而是存在 node.config.body（{ nodes, edges }）里。
 * 打开循环体时把「编辑目标」切到子图：新增、删除、连线、整理全部作用在子图上；
 * 保存仍是整份 draft —— body 本来就是 config 的一部分，不需要额外的保存通道。
 */
const loopNodeId = ref<string | null>(null)

const loopNode = computed<WorkflowNode | null>(() => {
  if (!loopNodeId.value) return null
  return graph.value.nodes.find((node) => node.id === loopNodeId.value) ?? null
})

/** 循环体子图：结构不合法就返回 null（初始化只在用户点开时做，读路径不写数据） */
const loopGraph = computed<WorkflowGraph | null>(() => {
  const body = loopNode.value?.config.body
  if (!body || typeof body !== 'object') return null
  const candidate = body as Partial<WorkflowGraph>
  if (!Array.isArray(candidate.nodes) || !Array.isArray(candidate.edges)) return null
  return candidate as WorkflowGraph
})

/** 当前结构编辑的目标图：循环体编辑态是子图，否则是顶层图 */
const editGraph = computed<WorkflowGraph>(() => loopGraph.value ?? graph.value)

/**
 * 子图坐标退化（脚本生成、早期导入的 body 都是 position 全 0）时，
 * 画布上 9 个节点会完全叠成一张卡，看着就像「里面什么都没有」。
 * 只摊开内存里的坐标、不标脏不落盘：用户真正拖动或增删时才会随整份 draft 保存。
 */
function spreadBodyLayout(nodes: WorkflowNode[]): boolean {
  const seen = new Set<string>()
  let collapsed = false
  for (const node of nodes) {
    const point = node.position
    if (!point || typeof point.x !== 'number' || typeof point.y !== 'number') {
      collapsed = true
      break
    }
    seen.add(`${Math.round(point.x)},${Math.round(point.y)}`)
  }
  if (!collapsed && seen.size === nodes.length) return false
  nodes.forEach((node, index) => {
    node.position = { x: 80, y: 60 + index * 118 }
  })
  return true
}

/** 循环体画布实例：挂载后节点尺寸才测量完，得再框一次视口 */
const loopPanel = ref<InstanceType<typeof FlowPanel> | null>(null)

function fitLoopPanel(): void {
  window.setTimeout(() => loopPanel.value?.fit(), 120)
  window.setTimeout(() => loopPanel.value?.fit(), 420)
}

function openLoopEditor(id: string): void {
  const node = graph.value.nodes.find((item) => item.id === id)
  if (!node) return
  const body = node.config.body as Partial<WorkflowGraph> | undefined
  if (!body || !Array.isArray(body.nodes) || !Array.isArray(body.edges)) {
    node.config.body = { nodes: [], edges: [] }
  }
  loopNodeId.value = id
  const target = node.config.body as WorkflowGraph
  const rearranged = spreadBodyLayout(target.nodes)
  activeNodeId.value = target.nodes[0]?.id ?? ''
  activePanel.value = 'config'
  void nextTick(fitLoopPanel)
  // 排版修复要落盘才有意义（否则每次打开都得重排），但也得让用户知道数据被改过
  if (rearranged) {
    scheduleSave()
    ui.toast(t('editor.page.loop.layoutFixed'), 'neutral')
  }
}

function closeLoopEditor(): void {
  const id = loopNodeId.value
  loopNodeId.value = null
  activeNodeId.value = id ?? graph.value.nodes[0]?.id ?? ''
}

const activeNode = computed(
  () => editGraph.value.nodes.find((node) => node.id === activeNodeId.value) ?? null
)

/** 选中变化即上报（immediate：进编辑器先给首节点，面板不至于空着） */
watch(
  activeNode,
  (node) => emit('select-node', node ? { id: node.id, name: node.name } : null),
  { immediate: true }
)
const candidates = ref<SelectorCandidate[]>([])

/* ---------------- 面板布局 ---------------- */
/** 右栏只保留「结构 / 源码 / 配置」；流程图固定停在下方面板，不再占页签 */
type PanelKey = 'tree' | 'source' | 'config'
const activePanel = ref<PanelKey>('tree')
/** 结构图需要更宽的面板，各面板分别记住自己的宽度 */
const panelWidths: Record<PanelKey, number> = { tree: 460, source: 560, config: 360 }
const panelWidth = ref(panelWidths.tree)
const bottomFlowHeight = ref(230)
const showBottomFlow = ref(true)
const { t } = useI18n()

watch(activePanel, (next, previous) => {
  if (previous) panelWidths[previous] = panelWidth.value
  panelWidth.value = panelWidths[next] ?? panelWidth.value
  if (next === 'tree') domInspector.markSeen()
})

const leftCollapsed = ref(false)
const rightCollapsed = ref(false)
const pickingForNodeId = ref<string | null>(null)

/**
 * 窄窗口（≤1200px）自动收起左侧配置栏。
 * 只在「刚进入窄屏」时收一次 —— 用户手动展开后，拖窗口不应该被反复强制合上。
 */
const narrowQuery = window.matchMedia('(max-width: 1200px)')
if (narrowQuery.matches) leftCollapsed.value = true

function onNarrowChange(event: MediaQueryListEvent): void {
  if (event.matches) leftCollapsed.value = true
}

narrowQuery.addEventListener('change', onNarrowChange)
onBeforeUnmount(() => narrowQuery.removeEventListener('change', onNarrowChange))

// 轨道标签统一 2 字，与左侧主导航轨的节奏保持一致；语言切换要跟着变，所以用 computed
const panels = computed<Array<{ key: PanelKey; label: string; icon: IconName }>>(() => [
  { key: 'tree', label: t('editor.page.panels.tree'), icon: 'list-tree' },
  { key: 'source', label: t('editor.page.panels.source'), icon: 'file-edit' },
  { key: 'config', label: t('editor.page.panels.config'), icon: 'sliders-h' }
])

const sourceCode = ref('')
const sourceOpen = ref(false)

/* ---------------- 保存 ---------------- */
let saveTimer: number | undefined

function scheduleSave(): void {
  dirty.value = true
  window.clearTimeout(saveTimer)
  saveTimer = window.setTimeout(() => void save(), 800)
}

async function save(): Promise<void> {
  try {
    await store.update(props.workflow.id, {
      name: name.value.trim() || props.workflow.name,
      targetUrl: targetUrl.value.trim() || null,
      loginMode: loginMode.value,
      credentialId: credentialId.value,
      popupPolicy: popupPolicy.value,
      draft: graph.value
    })
    lastSavedAt.value = new Date().toISOString()
    dirty.value = false
  } catch (error) {
    ui.toast(t('editor.page.saveFailed'), 'danger', error instanceof Error ? error.message : String(error))
  }
}

onBeforeUnmount(() => {
  window.clearTimeout(saveTimer)
  window.clearTimeout(treeRefreshTimer)
  window.removeEventListener('keydown', onGlobalKey)
  void browser.close()
})

/* ---------------- 节点操作 ---------------- */
/** 节点卡宽度（FlowNodeCard 的 w-[210px]）与右移一格的水平步进 */
const NODE_STEP_X = 210 + 70
/** 同列冲突时的行距 */
const NODE_STEP_Y = 130

/**
 * 新节点默认落位：接在参照节点右侧（锚点左进右出，流程向右生长）；
 * 目标格已被占就向下错开一行，连续添加不会叠成一坨。
 */
function nextPosition(anchor?: { x: number; y: number }): { x: number; y: number } {
  const origin = anchor ?? editGraph.value.nodes[editGraph.value.nodes.length - 1]?.position
  if (!origin) return { x: 60, y: 60 }
  const occupied = (point: { x: number; y: number }): boolean =>
    editGraph.value.nodes.some(
      (node) =>
        Math.abs(node.position.x - point.x) < NODE_STEP_X / 2 &&
        Math.abs(node.position.y - point.y) < NODE_STEP_Y - 30
    )
  let position = { x: origin.x + NODE_STEP_X, y: origin.y }
  while (occupied(position)) position = { x: position.x, y: position.y + NODE_STEP_Y }
  return position
}

/* ---------------- 撤销（画布结构操作） ---------------- */
/** 快照存 JSON 字符串而不是克隆对象：压栈少一次 parse，撤销时才 parse */
const undoStack = ref<string[]>([])
const UNDO_LIMIT = 50
/** 栈内快照总字节预算：大脚本/控制体的图单份可到数百 KB，50 份不设预算会常驻数十 MB。
 * 超预算从最旧开始丢，但至少保留 10 步（撤销深度优先于内存）。 */
const UNDO_MIN_KEEP = 10
const UNDO_BYTES = 4 * 1024 * 1024
let undoBytes = 0
/** 最近一次入栈快照：拖拽后原位放下等「无变化」动作不再产生空撤销步 */
let lastSnapshot = ''

function trackSnapshotBytes(snap: string): void {
  undoBytes += snap.length * 2
}

function evictOverBudget(): void {
  while (
    undoStack.value.length > UNDO_LIMIT ||
    (undoStack.value.length > UNDO_MIN_KEEP && undoBytes > UNDO_BYTES)
  ) {
    const dropped = undoStack.value.shift()
    if (!dropped) break
    undoBytes -= dropped.length * 2
  }
}

/** 任何结构变更（增删节点/连线、拖拽、整理）前记一次快照 */
function pushUndo(): void {
  const snap = JSON.stringify(graph.value)
  if (snap === lastSnapshot) return
  lastSnapshot = snap
  undoStack.value.push(snap)
  trackSnapshotBytes(snap)
  evictOverBudget()
}

/** Ctrl+Z：恢复上一个快照；选中的节点若已随撤销消失则回落到首节点 */
function undo(): void {
  const snap = undoStack.value.pop()
  if (!snap) return
  lastSnapshot = snap
  graph.value = JSON.parse(snap) as WorkflowGraph
  // 快照整体替换后，循环体节点（或它在子图里的选中项）可能已不存在
  if (loopNodeId.value && !graph.value.nodes.some((node) => node.id === loopNodeId.value)) {
    loopNodeId.value = null
  }
  if (!editGraph.value.nodes.some((node) => node.id === activeNodeId.value)) {
    activeNodeId.value = editGraph.value.nodes[0]?.id ?? ''
  }
  scheduleSave()
}

/**
 * AI 助手「应用到画布」：与手动编辑同一条通道 —— 先压撤销栈（Ctrl+Z 可整体回退），
 * 再替换草稿并走自动保存；循环体/选中节点随新图做存在性回落。
 */
function applyAiGraph(next: WorkflowGraph): void {
  pushUndo()
  graph.value = next
  if (loopNodeId.value && !graph.value.nodes.some((node) => node.id === loopNodeId.value)) {
    loopNodeId.value = null
  }
  if (!editGraph.value.nodes.some((node) => node.id === activeNodeId.value)) {
    activeNodeId.value = editGraph.value.nodes[0]?.id ?? ''
  }
  scheduleSave()
}

function appendNode(
  type: string,
  config: Record<string, unknown> = {},
  connect = true
): WorkflowNode {
  pushUndo()
  const previous = editGraph.value.nodes[editGraph.value.nodes.length - 1]
  const created = createNodeFromSpec(type, nextPosition(previous?.position))
  Object.assign(created.config, config)
  editGraph.value.nodes.push(created as WorkflowNode)
  if (connect && previous) {
    editGraph.value.edges.push({
      id: `e_${previous.id}_${created.id}`,
      source: previous.id,
      sourceHandle: previous.outputs[0]?.key ?? null,
      target: created.id,
      targetHandle: created.inputs[0]?.key ?? null
    })
  }
  activeNodeId.value = created.id
  activePanel.value = 'config'
  scheduleSave()
  return created as WorkflowNode
}

/**
 * 工具栏添加节点：接在当前选中节点（没有选中则接在最后一个节点）的右侧，
 * 不自动连线——连线交给用户手动接，避免「加一个就连一个」打断自由排布。
 */
function addNode(payload: { type: string; position?: { x: number; y: number } }): void {
  pushUndo()
  const anchor =
    editGraph.value.nodes.find((node) => node.id === activeNodeId.value) ??
    editGraph.value.nodes[editGraph.value.nodes.length - 1]
  // 空画布才用 FlowPanel 给的视口中心，有节点就贴着节点长
  const created = createNodeFromSpec(
    payload.type,
    anchor ? nextPosition(anchor.position) : (payload.position ?? { x: 60, y: 60 })
  )
  editGraph.value.nodes.push(created as WorkflowNode)
  activeNodeId.value = created.id
  activePanel.value = 'config'
  scheduleSave()
}

/** 粘贴偏移：每次粘贴沿右下多错开一格，连续 Ctrl+V 不会叠在同一个点上 */
const PASTE_OFFSET = 36

function onNodeCopied(nodeName: string): void {
  ui.toast(t('editor.page.nodeCopied', { name: nodeName }), 'neutral')
}

/**
 * 画布粘贴：名称与配置原样复制，只换新 id 并错开位置。
 *
 * 不做自动连线：粘贴出来的节点通常要接到别处（或只是当模板用），
 * 直接连上源节点的上游会凭空多出一条错误链路。
 */
function pasteNode(source: WorkflowNode, round: number): void {
  try {
    const created = createNodeFromSpec(source.type, {
      x: source.position.x + PASTE_OFFSET * round,
      y: source.position.y + PASTE_OFFSET * round
    })
    created.name = source.name
    created.config = deepClone(source.config)
    pushUndo()
    editGraph.value.nodes.push(created as WorkflowNode)
    activeNodeId.value = created.id
    activePanel.value = 'config'
    scheduleSave()
    ui.toast(t('editor.page.nodePasted', { name: created.name }), 'success')
  } catch (error) {
    ui.toast(t('editor.page.pasteFailed'), 'danger', error instanceof Error ? error.message : String(error))
  }
}

/**
 * 画布手动接线。
 * 条件分支有两个出口，靠节点卡上的锚点把下游分开；重复连线直接忽略。
 */
function onConnect(payload: {
  source: string
  sourceHandle: string | null
  target: string | null
  targetHandle: string | null
}): void {
  if (!payload.target) return
  const duplicated = editGraph.value.edges.some(
    (edge) =>
      edge.source === payload.source &&
      edge.target === payload.target &&
      (edge.sourceHandle ?? null) === payload.sourceHandle &&
      (edge.targetHandle ?? null) === payload.targetHandle
  )
  if (duplicated) return
  pushUndo()
  editGraph.value.edges.push({
    id: `e_${payload.source}_${payload.sourceHandle ?? 'out'}_${payload.target}_${payload.targetHandle ?? 'in'}`,
    source: payload.source,
    sourceHandle: payload.sourceHandle,
    target: payload.target,
    targetHandle: payload.targetHandle
  })
  scheduleSave()
}

function removeNode(id: string): void {
  pushUndo()
  // 赋值而不是就地 splice：FlowPanel 的 structureKey 靠数组身份变化触发重绘
  editGraph.value.nodes = editGraph.value.nodes.filter((node) => node.id !== id)
  editGraph.value.edges = editGraph.value.edges.filter((edge) => edge.source !== id && edge.target !== id)
  activeNodeId.value = editGraph.value.nodes[0]?.id ?? ''
  scheduleSave()
}

/** Del 删除选中的连线 */
function removeEdge(id: string): void {
  pushUndo()
  editGraph.value.edges = editGraph.value.edges.filter((edge) => edge.id !== id)
  scheduleSave()
}

function onNodeMoved(): void {
  scheduleSave()
}

function autoLayout(): void {
  pushUndo()
  // 左进右出的横向流程：按入边深度分列，同列多个节点竖向散开
  const known = new Set(editGraph.value.nodes.map((node) => node.id))
  const columns = new Map<string, number>(editGraph.value.nodes.map((node) => [node.id, 0]))
  // 迭代松弛（最多节点数轮）：不用递归，带环的图也会收敛
  for (let round = 0; round < editGraph.value.nodes.length; round += 1) {
    let changed = false
    for (const edge of editGraph.value.edges) {
      if (!known.has(edge.source) || !known.has(edge.target)) continue
      const next = (columns.get(edge.source) ?? 0) + 1
      if (next > (columns.get(edge.target) ?? 0)) {
        columns.set(edge.target, next)
        changed = true
      }
    }
    if (!changed) break
  }

  const rowsInColumn = new Map<number, number>()
  editGraph.value.nodes.forEach((node) => {
    const column = columns.get(node.id) ?? 0
    const row = rowsInColumn.get(column) ?? 0
    rowsInColumn.set(column, row + 1)
    node.position = { x: 60 + column * NODE_STEP_X, y: 60 + row * NODE_STEP_Y }
  })
  scheduleSave()
}

/* ---------------- 拾取 → 生成节点 ---------------- */
const ACTION_TO_NODE: Record<string, string> = {
  click: 'browser.click',
  fill: 'browser.fill',
  extract: 'browser.extract',
  hover: 'browser.hover',
  wait: 'browser.wait',
  exists: 'browser.exists'
}

function actionLabel(kind: string, picked: PickedElement): string {
  const short = picked.text ? ` ${picked.text.slice(0, 16)}` : ''
  switch (kind) {
    case 'click':
      return t('editor.page.pick.click', { target: short })
    case 'fill':
      return t('editor.page.pick.fill', { target: short })
    case 'extract':
      return t('editor.page.pick.extract', { target: short })
    case 'hover':
      return t('editor.page.pick.hover', { target: short })
    case 'exists':
      return t('editor.page.pick.exists', { target: short })
    default:
      return t('editor.page.pick.wait', { target: short })
  }
}

/** 画面拾取 → 生成节点 */
function onCanvasAction(payload: { kind: string; element: PickedElement }): void {
  applyPicked(payload.kind, payload.element.recommended.selector, payload.element.candidates, {
    label: actionLabel(payload.kind, payload.element),
    // 主进程已沿 frameElement 链算好 iframe 归属，直接带进节点配置
    framePath: payload.element.framePath
  })
}

/* ---------------- 独立浏览器窗口 ----------------
 * 进入循环体编辑后内嵌画布被 v-show 隐藏，独立窗口让「看画面 / 拾取」在
 * 任何编辑层级都可用。会话零复制：预览会话与投屏运行的 id 推给独立窗口，
 * 它的 store 镜像同会话（帧流按 id 过滤自动跟上）；拾取动作回传本窗口，
 * 生成逻辑完全复用 onCanvasAction —— 落点就是当前选中节点（含循环体内节点）。
 */

/** 当前该给独立窗口的画面：投屏运行优先（只读镜像），否则跟随预览会话（可交互拾取） */
function currentBrowserSync(): { sessionId: string | null; runId: string | null } {
  return {
    sessionId: browser.mirroring ? null : browser.sessionId,
    runId: browser.mirroring ? browser.mirrorRunId : null
  }
}

/** 打开独立浏览器窗口（单例；已存在则聚焦并同步当前会话） */
async function openDetachedBrowser(): Promise<void> {
  try {
    await api.app.openBrowserWindow(currentBrowserSync())
  } catch (error) {
    ui.toast(t('editor.page.openDetachedFailed'), 'danger', error instanceof Error ? error.message : String(error))
  }
}

// 预览会话 / 投屏运行变化时静默同步独立窗口（未开窗口时主进程只记录快照，下次打开带上）
watch([() => browser.sessionId, () => browser.mirrorRunId], () => {
  void api.app.syncBrowserWindow(currentBrowserSync()).catch(() => undefined)
})

/** 独立窗口的画布动作回传：拾取生成到当前选中节点，非拾取点击反查节点 */
let offPickRelay: (() => void) | null = null
onMounted(() => {
  offPickRelay = onEvent(ev.browserPickAction, (payload) => {
    if (payload.type === 'action') onCanvasAction(payload)
    else void onCanvasLocate({ x: payload.x, y: payload.y })
  })
})
onBeforeUnmount(() => {
  offPickRelay?.()
  offPickRelay = null
})

/** 结构树点选 → 生成节点 */
async function onTreePick(payload: {
  cssPath: string
  describe: string
  kind: 'click' | 'fill' | 'extract' | 'hover' | 'wait' | 'exists'
}): Promise<void> {
  let selector = payload.cssPath
  let list: SelectorCandidate[] = []
  try {
    const generated = await browser.selectorFor(payload.cssPath)
    selector = generated.recommended.selector
    list = generated.candidates
  } catch {
    // 浏览器未启动或无匹配时退回结构树推导的 CSS 路径
  }
  // 结构树只抓主文档：这里显式声明「不在任何 iframe 里」
  applyPicked(payload.kind, selector, list, {
    label: `${actionLabel(payload.kind, { text: '' } as PickedElement)} ${payload.describe}`,
    framePath: []
  })
}

function applyPicked(
  kind: string,
  selector: string,
  list: SelectorCandidate[],
  options: { label?: string; targetNodeId?: string | null; framePath?: string[] } = {}
): void {
  const nodeType = ACTION_TO_NODE[kind] ?? 'browser.click'
  /**
   * 备用候选链（动态匹配）：运行期主选择器失效时按分数从高到低降级，
   * 页面小改版（插兄弟节点、加包裹层、类名重排）不必人工重新拾取。
   */
  const baseConfig: Record<string, unknown> = {
    selector,
    selectorFallbacks: selectorFallbackChain(list, selector)
  }
  /**
   * iframe 归属必须写进节点配置：Playwright 的 locator 不穿透 iframe，
   * 少了这层，元素明明存在也会在运行期报「找不到元素」。
   * 主文档拾取写空串——重新拾取即代表重新指定归属，顺带清掉旧的 iframe 链。
   */
  baseConfig.frameSelector = (options.framePath ?? []).join(' >> ')
  if (nodeType === 'browser.fill') baseConfig.value = ''
  if (nodeType === 'browser.extract') baseConfig.mode = 'text'
  if (nodeType === 'browser.wait') baseConfig.mode = 'selector'
  if (nodeType === 'browser.exists') baseConfig.timeoutMs = 3000

  const targetId = options.targetNodeId ?? pickingForNodeId.value
  const existing = targetId ? graph.value.nodes.find((node) => node.id === targetId) : null

  let node: WorkflowNode
  if (existing) {
    existing.type = nodeType
    existing.config = { ...existing.config, ...baseConfig }
    node = existing
    activeNodeId.value = node.id
  } else {
    node = appendNode(nodeType, baseConfig)
    if (options.label) node.name = options.label
  }

  candidates.value = list
  pickingForNodeId.value = null
  activePanel.value = 'config'
  if (browser.picking) void browser.setPicking(false)
  scheduleSave()
  ui.toast(t('editor.page.addedNode', { name: node.name }), 'success', selector)
}

/** 节点配置里的「拾取」：下一次拾取直接覆盖当前节点的选择器 */
function repickForActiveNode(): void {
  if (!activeNode.value) return
  pickingForNodeId.value = activeNode.value.id
  activePanel.value = 'config'
  void browser.setPicking(true)
}

/**
 * 修复建议（R2 + P2 AI 兜底）：运行失败后对当前节点的失效选择器先做相似元素重拾；
 * 规则式无果且设置页配置了 AI 服务时，主进程抓页面快照交给 LLM 生成候选并回测。
 * 推荐项直接替换节点选择器，候选列表照常展示（来源徽标区分 rules / ai）。
 */
async function suggestFixForActiveNode(): Promise<void> {
  const node = activeNode.value
  const selector = node?.config?.selector
  if (!node || typeof selector !== 'string' || !selector) return
  try {
    const generated = await browser.suggestFix(selector, node.type)
    if (!generated) {
      ui.toast(t('editor.page.fixNone'), 'warning')
      return
    }
    node.config.selector = generated.recommended.selector
    node.config.selectorFallbacks = selectorFallbackChain(
      generated.candidates,
      generated.recommended.selector
    )
    candidates.value = generated.candidates
    scheduleSave()
    // 来源提示区分：AI 兜底成功让用户知道这是模型给出的候选，必要时人工复核
    const key = generated.source === 'ai' ? 'editor.page.fixAppliedAi' : 'editor.page.fixApplied'
    ui.toast(t(key), 'success', generated.recommended.selector)
  } catch (error) {
    ui.toast(t('editor.page.fixFailed'), 'danger', error instanceof Error ? error.message : String(error))
  }
}

/** 焦点在输入类元素里时按键不当作画布快捷键 */
function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  return (
    !!el &&
    (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable)
  )
}

function onGlobalKey(event: KeyboardEvent): void {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
    if (isTypingTarget(event.target) || !undoStack.value.length) return
    event.preventDefault()
    undo()
    return
  }
  if (event.key === 'Escape' && browser.picking) {
    void browser.setPicking(false)
    pickingForNodeId.value = null
  }
}

/* ---------------- 浏览器 ---------------- */
async function openBrowser(): Promise<void> {
  await save()
  try {
    const result = await api.browser.open({
      workflowId: props.workflow.id,
      url: targetUrl.value.trim() || 'about:blank',
      viewport: browser.viewport,
      picking: false,
      userAgent: userAgent.value.trim() || null,
      credentialId: loginMode.value === 'authed' ? credentialId.value : null
    })
    browser.sessionId = result.sessionId
    // 新会话从空记录开始：上一个会话关掉的浮层留着会让人以为这次又关了
    browser.clearPopupLog()
    browser.url = result.url
    browser.title = result.title
    browser.viewport = result.viewport
    if (loginMode.value === 'authed') {
      browser.pushStatus('info', t('editor.page.loginModeHint'))
    }
    await refreshTree()
  } catch (error) {
    ui.toast(t('editor.page.openBrowserFailed'), 'danger', error instanceof Error ? error.message : String(error))
  }
}

/**
 * 重建内嵌浏览器会话。
 *
 * 凭证 / 登录模式 / 快照都是「打开浏览器那一刻」就固定在会话里的，改配置不会影响
 * 已经开着的会话 —— 原来只能退出编辑器再进来。这里原地关掉重开，改动立刻生效。
 */
async function reopenBrowser(): Promise<void> {
  try {
    await browser.close()
    await openBrowser()
  } catch (error) {
    ui.toast(
      t('editor.page.browserReopenFailed'),
      'danger',
      error instanceof Error ? error.message : String(error)
    )
  }
}

/**
 * 抓结构快照。`framePath` 决定抓哪个文档：默认沿用当前快照的文档，
 * 这样「刷新」不会把用户正在看的 iframe 结构弹回主文档。
 */
async function refreshTree(framePath: string[] = browser.treeFramePath): Promise<void> {
  if (!browser.connected) return
  try {
    await browser.loadTree(framePath)
  } catch (error) {
    // 快照抓取是辅助能力：iframe 已被替换/移除时只提示，不影响页面操作
    ui.toast(
      t('editor.page.treeFrameLost'),
      'warning',
      error instanceof Error ? error.message : String(error)
    )
  }
}

watch(activePanel, async (panel) => {
  if (panel === 'tree' && browser.connected && !browser.html) await refreshTree()
  if (panel === 'source') await loadSource()
})

/* ---------------- 结构图 ↔ 浏览器 联动 ---------------- */
let treeRefreshTimer: number | undefined
let lastLocateAt = 0
let lastLocatePath = ''

/** 两条 iframe 选择器链是否指向同一个文档 */
function sameFramePath(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index])
}

/**
 * 让结构快照切到元素所在的文档。
 *
 * 拾取/点击回传的 treePath 是「局部路径」：iframe 里的 `/html[1]/body[1]/div[2]`
 * 和主文档的同名字符串指向完全不同的节点。不先把快照切过去，定位必然落到错节点
 * 或者干脆找不到 —— 这正是「在 iframe 里拾取，右侧结构树不联动」的根因。
 */
async function alignTreeFrame(framePath: string[]): Promise<boolean> {
  if (!browser.connected) return false
  if (browser.html && sameFramePath(framePath, browser.treeFramePath)) return true
  await refreshTree(framePath)
  // await 之后父组件的 html 已经写进 store；等一轮渲染，让面板先解析出新树
  await nextTick()
  return sameFramePath(framePath, browser.treeFramePath)
}

/**
 * 结构块 → 页面：悬停高亮；点选时顺带把元素滚进视口。
 *
 * 快照可能是 iframe 里的文档：treePath 只能在同一个 frame 内解析，所以把
 * `browser.treeFramePath` 一起下传；treePath 优先于 cssPath（重复 class 的行必须靠路径区分）。
 */
function onTreeHover(
  cssPath: string | null,
  scroll?: boolean,
  treePath?: string | null
): void {
  void browser
    .highlight(cssPath, 'hover', scroll === true, treePath ?? null, browser.treeFramePath)
    .catch(() => undefined)
}

/** 页面 → 结构块：普通点击时解析坐标处元素的结构定位键 */
async function onCanvasLocate(point: { x: number; y: number }): Promise<void> {
  if (!browser.connected) return
  const now = performance.now()
  // 双击/连点只解析一次，避免同一坐标反复打 IPC
  if (now - lastLocateAt < 120) return
  lastLocateAt = now
  try {
    const element = await browser.elementAt(point.x, point.y)
    if (!element?.treePath) return
    const key = `${element.framePath.join(' >> ')}|${element.treePath}`
    if (key === lastLocatePath) return
    lastLocatePath = key
    if (!(await alignTreeFrame(element.framePath))) return
    domInspector.requestLocate(element.treePath)
  } catch {
    // 联动是辅助能力：探测失败不能影响页面操作
  }
}

/** 拾取模式：picked 已带 treePath（可能来自 iframe，先对齐文档再定位） */
watch(
  () => browser.picked,
  async (picked) => {
    if (!picked?.treePath) return
    if (!(await alignTreeFrame(picked.framePath))) return
    domInspector.requestLocate(picked.treePath)
  }
)

/** 页面导航后结构快照过期：只在用户已经在用结构图时自动重抓 */
watch(
  () => browser.url,
  () => {
    if (!browser.connected || !browser.html) return
    window.clearTimeout(treeRefreshTimer)
    treeRefreshTimer = window.setTimeout(() => void refreshTree(), 800)
  }
)

async function loadSource(): Promise<void> {
  const result = await api.run.previewScript(props.workflow.id)
  sourceCode.value = result.code
}

watch(loginMode, () => {
  scheduleSave()
  if (!browser.connected) return
  // 登录模式的差异只体现在会话创建时：原地重开，画面立刻按新模式走
  ui.toast(t('editor.page.loginStateSwitched'), 'neutral', t('editor.page.loginStateSwitchedHint'))
  void reopenBrowser()
})

/* ---------------- 凭证（M4.4 / 7.2） ---------------- */
async function loadCredentials(): Promise<void> {
  try {
    credentials.value = await api.credential.list()
  } catch (error) {
    ui.toast(t('editor.page.credentialListFailed'), 'warning', error instanceof Error ? error.message : String(error))
  }
}

function onCredentialChange(value: string): void {
  credentialId.value = value || null
  scheduleSave()
  if (!browser.connected) return
  // 换凭证后旧会话仍绑着老账号：原地重开，新凭证的登录态当场生效
  ui.toast(t('editor.page.credentialSwitched'), 'neutral', t('editor.page.credentialSwitchedHint'))
  void reopenBrowser()
}

/** 正在编辑的凭证 id：null = 新建 */
const credentialEditingId = ref<string | null>(null)

function openCredentialDialog(): void {
  let site: string
  try {
    site = targetUrl.value ? new URL(targetUrl.value).host : ''
  } catch {
    site = ''
  }
  credentialEditingId.value = null
  credentialDraft.value.name = site
    ? t('editor.page.credentialSiteSuffix', { site })
    : t('editor.page.newCredential')
  credentialDraft.value.site = site
  credentialDraft.value.username = ''
  credentialDraft.value.password = ''
  // 登录页地址猜不出来：各站路径差异太大，留空让用户填（留空 = 不自动登录）
  credentialDraft.value.loginUrl = ''
  credentialDraft.value.autoLogin = true
  credentialOpen.value = true
}

/**
 * 编辑已有凭证，主要是补「登录页地址 + 自动重新登录」。
 *
 * 这两项只有建凭证时才问得出来，老凭证想开启自动重登就必须能改 ——
 * 不知道密码也照样能改地址和开关：密码留空即表示不修改。
 */
function openCredentialEdit(): void {
  const target = activeCredential.value
  if (!target) return
  credentialEditingId.value = target.id
  credentialDraft.value.name = target.name
  credentialDraft.value.site = target.site ?? ''
  // 账号跟着密码一起加密，渲染层拿不到明文：留空 = 不修改
  credentialDraft.value.username = ''
  credentialDraft.value.password = ''
  credentialDraft.value.loginUrl = target.loginUrl ?? ''
  credentialDraft.value.autoLogin = target.autoLogin ?? true
  credentialOpen.value = true
}

async function submitCredential(): Promise<void> {
  const name = credentialDraft.value.name.trim()
  if (!name) return
  credentialSaving.value = true
  const editingId = credentialEditingId.value
  try {
    if (editingId) {
      const updated = await api.credential.update({
        id: editingId,
        name,
        site: credentialDraft.value.site.trim() || null,
        loginUrl: credentialDraft.value.loginUrl.trim() || null,
        autoLogin: credentialDraft.value.autoLogin,
        // 敏感字段是脱敏的，回填不了明文：留空必须当作「不修改」而不是「清空」
        ...(credentialDraft.value.username.trim() ? { username: credentialDraft.value.username.trim() } : {}),
        ...(credentialDraft.value.password ? { password: credentialDraft.value.password } : {})
      })
      credentials.value = credentials.value.map((item) => (item.id === updated.id ? updated : item))
      credentialOpen.value = false
      ui.toast(t('editor.page.credentialUpdated'), 'success')
      return
    }

    const created = await api.credential.create({
      name,
      site: credentialDraft.value.site.trim() || null,
      username: credentialDraft.value.username.trim() || null,
      password: credentialDraft.value.password || null,
      loginUrl: credentialDraft.value.loginUrl.trim() || null,
      autoLogin: credentialDraft.value.autoLogin
    })
    credentials.value = [created, ...credentials.value]
    credentialId.value = created.id
    // 绑定凭证通常意味着「要复用登录态」，顺手切到登录模式，少一次点击
    loginMode.value = 'authed'
    scheduleSave()
    credentialOpen.value = false
    ui.toast(
      t('editor.page.credentialCreated'),
      'success',
      created.hasPassword ? t('editor.page.encryptedHint') : t('editor.page.plainHint')
    )
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    ui.toast(
      editingId ? t('editor.page.credentialUpdateFailed') : t('editor.page.credentialCreateFailed'),
      'danger',
      message
    )
  } finally {
    credentialSaving.value = false
  }
}

/**
 * 手动保存登录态。
 *
 * 快照原本只在会话 close() 时落盘，也就是「退出编辑器」才保存 ——
 * 用户登录完想立刻确认「存上了」，不必关浏览器再重进。
 */
const savingLoginState = ref(false)
async function saveLoginState(): Promise<void> {
  const target = activeCredential.value
  if (!target) return
  if (!browser.connected) {
    ui.toast(t('editor.page.saveLoginNeedsBrowser'), 'warning')
    return
  }
  if (loginMode.value !== 'authed') {
    ui.toast(t('editor.page.saveLoginNeedsAuthed'), 'warning')
    return
  }
  savingLoginState.value = true
  try {
    const result = await browser.saveState()
    // 列表无条件重取：hasStorageState 由主进程按快照文件内容算，前端不做乐观更新
    await loadCredentials()
    if (!result.saved) {
      ui.toast(t('editor.page.saveLoginEmpty'), 'warning')
      return
    }
    /**
     * 会话的凭证归属在「打开浏览器」那一刻就固定了。换绑凭证后没有重开会话时，
     * 快照会写到旧凭证名下 —— 静默成功比报错更难排查，必须说清楚。
     */
    if (result.key !== target.id) {
      ui.toast(
        t('editor.page.saveLoginStaleSession'),
        'warning',
        t('editor.page.saveLoginStaleSessionHint')
      )
      return
    }
    ui.toast(
      t('editor.page.saveLoginDone'),
      'success',
      t('editor.page.saveLoginDoneHint', { cookies: result.cookies })
    )
  } catch (error) {
    ui.toast(t('editor.page.saveLoginFailed'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    savingLoginState.value = false
  }
}

async function clearLoginState(): Promise<void> {
  const target = activeCredential.value
  if (!target) return
  // 主进程会关掉复用该凭证的会话：记下清除前是否开着，好在同一个页面里把画面重建出来
  const wasConnected = browser.connected
  try {
    await api.credential.clearState(target.id)
    await loadCredentials()
    /**
     * 只删快照的话，画面会一直停在「登录后」的那一帧，必须退出编辑器再进来才变。
     * 这里当场重开会话：新会话读不到快照，画面立即回到未登录状态。
     */
    if (wasConnected) await reopenBrowser()
    ui.toast(t('editor.page.loginStateCleared'), 'neutral', t('editor.page.loginStateClearedHint'))
  } catch (error) {
    ui.toast(t('editor.page.clearFailed'), 'danger', error instanceof Error ? error.message : String(error))
  }
}

/* ---------------- 测试运行 ---------------- */
const activeRunId = ref<string | null>(null)
const running = ref(false)
/** run:end 里已完成浏览器交接的 run：避免重复接管与重复提示 */
let browserHandledRunId: string | null = null
/** 停止请求进行中：避免重复点击，按钮显示“正在停止…” */
const stopping = ref(false)
const runStatus = ref<'idle' | 'running' | 'paused' | 'success' | 'failed' | 'stopped'>('idle')
const runError = ref<string | null>(null)
const runDuration = ref<number | null>(null)
/**
 * 测试运行是否无头：无头更快、过程画面投到上方实时面板；
 * 关掉则弹出真实浏览器窗口，肉眼跟看每一步操作。
 */
const runHeadless = ref(true)

/** 状态词随语言切换，必须用 computed —— 模块级常量只在启动时求值一次 */
const RUN_LABEL = computed<Record<string, string>>(() => ({
  idle: t('editor.page.status.idle'),
  running: t('editor.page.status.running'),
  paused: t('editor.page.status.paused'),
  success: t('editor.page.status.success'),
  failed: t('editor.page.status.failed'),
  stopped: t('editor.page.status.stopped')
}))

/** 当前测试运行是否处于暂停态（引擎在节点边界挂起，浏览器动作不会被中断到半步） */
const runPaused = computed(() => runStatus.value === 'paused')

const nodeStatuses = computed<Record<string, NodeStatus>>(() => {
  const map: Record<string, NodeStatus> = {}
  if (!activeRunId.value) return map
  /**
   * 循环体打开时要一并纳入 body 节点：子图画布传的就是这份 statuses，
   * 漏掉 body 节点会让循环体内部永远显示 pending，看不到执行进度。
   */
  const nodes = loopGraph.value
    ? [...graph.value.nodes, ...loopGraph.value.nodes]
    : graph.value.nodes
  for (const node of nodes) {
    map[node.id] = run.statusOf(activeRunId.value, node.id)
  }
  return map
})

/**
 * 本次运行各判断节点实际命中的出口。
 * 画布据此着色：存在一个出口命中 → 绿；不存在出口命中 → 红；未执行 → 灰。
 */
const nodeBranches = computed<Record<string, string | null>>(() => {
  const map: Record<string, string | null> = {}
  const runId = activeRunId.value
  if (!runId) return map
  const branchKeys = ['yes', 'no', 'authed', 'guest', 'true', 'false']
  for (const event of run.timeline) {
    if (event.runId !== runId || event.type !== 'node:success' || !event.nodeKey) continue
    const payload = event.payload
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) continue
    const hit = branchKeys.find((key) => key in (payload as Record<string, unknown>))
    if (hit) map[event.nodeKey] = hit
  }
  return map
})

/** 正在执行的节点名：投屏状态条上「画面 + 在做什么」能对上（含循环体内部节点） */
const runningNodeName = computed<string | null>(() => {
  if (!activeRunId.value) return null
  const nodes = loopGraph.value
    ? [...graph.value.nodes, ...loopGraph.value.nodes]
    : graph.value.nodes
  for (const node of nodes) {
    if (nodeStatuses.value[node.id] === 'running') return node.name
  }
  return null
})

type TimelineEvent = (typeof run.timeline)[number]

/**
 * 本 run 的最近一条事件。
 *
 * 全局时间线里可能混入其它运行（定时任务、联调中的另一个窗口）的节点事件，
 * 只认数组尾部的那一条会漏掉自己的 run:end —— 编辑器就永远停在「运行中」，
 * 暂停 / 继续怎么点都没反应。
 */
function latestEventOf(runId: string): TimelineEvent | undefined {
  for (let i = run.timeline.length - 1; i >= 0; i--) {
    if (run.timeline[i].runId === runId) return run.timeline[i]
  }
  return undefined
}

/** 运行失败节点：失败 / 停止后把拾取目标直接落到出问题的那个节点上 */
function failedNodeIdOf(runId: string | null): string | null {
  if (!runId) return null
  for (let i = run.timeline.length - 1; i >= 0; i--) {
    const event = run.timeline[i]
    if (event.runId === runId && event.type === 'node:failed' && event.nodeKey) return event.nodeKey
  }
  return null
}

/** 运行终态归位（时间线与回查记录共用） */
function settleRunEnd(last: {
  status?: string
  durationMs?: number | null
  message?: string
  browserSessionId?: string | null
}): void {
  const status =
    last.status === 'success' || last.status === 'failed' || last.status === 'stopped'
      ? last.status
      : 'stopped'
  running.value = false
  runDuration.value = last.durationMs ?? null
  runStatus.value = status
  if (last.message) runError.value = last.message

  // 测试运行留下的浏览器会话直接接管：成功停在最后一个节点可继续看；
  // 失败 / 停止则立刻进入拾取态，让用户在失败现场重新拾取元素，而不是停在运行镜像里。
  const runId = activeRunId.value
  if (!runId || browserHandledRunId !== runId) {
    if (typeof last.browserSessionId === 'string' && last.browserSessionId) {
      if (runId) browserHandledRunId = runId
      browser.adoptSession(last.browserSessionId)
      if (status === 'failed' || status === 'stopped') {
        const failedNodeId = failedNodeIdOf(runId)
        if (failedNodeId && graph.value.nodes.some((node) => node.id === failedNodeId)) {
          activeNodeId.value = failedNodeId
          pickingForNodeId.value = failedNodeId
        }
        void browser.setPicking(true)
        ui.toast(t('editor.page.pickAfterFailure'), 'neutral', t('editor.page.pickAfterFailureDetail'))
      }
    } else {
      browser.detachRun()
    }
  }
}

/**
 * run:end 可能早于 activeRunId 赋值（start 还没返回事件就到了），
 * 所以同时监听 activeRunId —— 只 watch timeline 会永久错过终态。
 * 用户点停止会先把本地 running 置 false，但浏览器会话交接必须等 run:end，
 * 这里不能因为“本地已归位”就丢掉交接。
 */
watch([() => run.timeline.length, activeRunId], () => {
  const runId = activeRunId.value
  if (!runId) return
  const last = latestEventOf(runId)
  if (last?.type !== 'run:end') return
  if (running.value || browserHandledRunId !== runId) settleRunEnd(last)
})

/**
 * 兜底：本地还认为在跑、但运行投影里已经没有这条 run（事件丢失 / 收尾太快），
 * 直接回查运行记录把状态归位，避免「运行中」永远挂着、暂停按钮点了没反应。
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
    if (status === 'stopped' && running.value) settleRunEnd({ status: 'stopped' })
  }
)

async function settleFromRecord(runId: string): Promise<void> {
  if (activeRunId.value !== runId || !running.value) return
  const detail = await api.log.detail(runId).catch(() => null)
  const record = detail?.record
  if (!record || record.status === 'running' || record.status === 'queued') return
  settleRunEnd({
    status: record.status,
    durationMs: record.durationMs,
    message: record.error?.message
  })
}

/**
 * 测试输入解析：与 HttpEditor / ScriptEditorView 同一套链路 ——
 * 从编排上下文（?project=&node=，无上下文时反查画布引用）取最近一次测试运行里
 * 上游节点的实际输出，作为本次运行的 initialInput。
 * 没有它，依赖 {{run.x}} 的节点（如 flow.loop 的数组表达式）在编辑器里
 * 单独测试时拿不到任何数据，只会报「input 为 null」。
 */
async function resolveTestInput(): Promise<{
  hasInput: boolean
  input?: unknown
  inputFallback?: unknown
}> {
  const context = backProjectId.value && nodeCtxKey.value
    ? { projectId: backProjectId.value, nodeKey: nodeCtxKey.value }
    : await findWorkflowContext(props.workflow.id)
  if (!context) return { hasInput: false }
  const result = await loadInputPort(context.projectId, context.nodeKey)
  if (result.status !== 'ok') return { hasInput: false }
  return { hasInput: true, input: result.input, inputFallback: result.fullOutput }
}

/**
 * 测试运行。
 *
 * 传 `stopAtNodeKey` 即「执行到此」单步调试（M4 P1）：引擎把图裁剪成
 * 「该节点 + 全部上游」，下游不参与本次运行，也不会污染它们的运行状态。
 */
async function testRun(stopAtNodeKey?: string): Promise<void> {
  if (browser.picking) await browser.setPicking(false)
  await save()
  runError.value = null
  runDuration.value = null
  browserHandledRunId = null
  runStatus.value = 'running'
  running.value = true
  try {
    // 编辑器内的会话由主进程按登录态重新建立，避免与预览用会话互相干扰
    await browser.close()
    const testInput = await resolveTestInput()
    const runId = await run.start({
      workflowId: props.workflow.id,
      isTest: true,
      trigger: 'manual',
      stopAtNodeKey,
      headless: runHeadless.value,
      ...(testInput.hasInput
        ? { input: testInput.input, inputFallback: testInput.inputFallback }
        : {})
    })
    activeRunId.value = runId
    // 运行画面投到内嵌舞台：无头模式就在内嵌浏览器上看运行过程（有头模式同样投，两者不冲突）
    browser.attachRun(runId)
    ui.toast(
      stopAtNodeKey ? t('editor.page.stepRunStarted') : t('editor.page.testRunStarted'),
      'running'
    )
  } catch (error) {
    running.value = false
    runStatus.value = 'failed'
    runError.value = error instanceof Error ? error.message : String(error)
  }
}

/**
 * 暂停 / 恢复当前测试运行：引擎在当前节点执行完毕后的边界挂起（浏览器动作
 * 不可中断到半步），暂停期间节点状态不再推进；恢复后从下一个节点继续。
 */
async function pauseRun(): Promise<void> {
  if (!activeRunId.value || runStatus.value !== 'running') return
  try {
    const ok = await run.pause(activeRunId.value)
    // 主进程里已经没有这条运行（其实早就结束了）：归位而不是假装暂停成功，
    // 否则界面停在「已暂停」，点继续又变「运行中」，看起来永远停不下来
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
    settleRunEnd({ status: 'stopped' })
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

function openSourceDialog(): void {
  void loadSource().then(() => (sourceOpen.value = true))
}

/** 跳本次运行的日志页：导航参数放脚本里算，模板只保留一次函数调用 */
function openRunLogs(): void {
  void router.push({
    path: '/logs',
    query: activeRunId.value ? { runId: activeRunId.value } : {}
  })
}

/** 复制整份源码：写剪贴板不改状态，失败也没法回滚，提示按「已复制」给 */
function copySource(): void {
  void api.clipboard.writeText(sourceCode.value)
  ui.toast(t('editor.common.copied'), 'success')
}

/** M4.8「导出为脚本」：由主进程弹保存框并落盘为 .ts */
async function exportScript(): Promise<void> {
  try {
    await save()
    const path = await api.workflow.exportScript(props.workflow.id)
    if (path) ui.toast(t('editor.page.scriptExported'), 'success', path)
  } catch (error) {
    ui.toast(t('editor.page.exportFailed'), 'danger', error instanceof Error ? error.message : String(error))
  }
}

onMounted(() => {
  window.addEventListener('keydown', onGlobalKey)
  void loadCredentials()
  if (targetUrl.value && !browser.connected) {
    // 不自动启动浏览器：headless 启动有成本，交给用户显式触发
  }
})

/*
 * 编排上下文（?project=<id> 进入）：返回应回到该项目的编排画布（上一步），而不是空间面板。
 * 面包屑首项随之切换，保证导航链路一致。
 */
const backProjectId = computed(() => {
  const projectId = route.query.project
  return typeof projectId === 'string' && projectId ? projectId : null
})
const backTo = computed(() => (backProjectId.value ? `/project/${backProjectId.value}` : '/workspace'))

/** 面包屑：空间面板 ›（编排项目）› 页面工作流；末级是当前位置，由 ContextBar 渲染成不可点 */
const breadcrumb = computed<Crumb[]>(() => {
  const crumbs: Crumb[] = [
    { label: t('editor.common.breadcrumbWorkspace'), to: '/workspace', icon: 'home', iconOnly: true }
  ]
  if (backProjectId.value) {
    crumbs.push({ label: t('project.view.title'), to: backTo.value })
  }
  crumbs.push({ label: t('editor.page.kind') })
  return crumbs
})

/** 当前工作流在编排画布上的节点 key：引用预览按它解析 input 端口数据 */
const nodeCtxKey = computed(() => {
  const nodeKey = route.query.node
  return typeof nodeKey === 'string' && nodeKey ? nodeKey : null
})
</script>

<template>
  <div class="page">
    <ContextBar :title="name" :breadcrumb="breadcrumb" compact>
      <template #title-actions>
        <UiIconButton icon="pencil" size="sm" :title="t('editor.common.rename')" @click="renameOpen = true" />
      </template>

      <div class="bar-meta">
        <UiSegmented v-model="loginMode" size="sm" :items="[
          { value: 'guest', label: t('editor.page.loginModes.guest'), icon: 'user-minus' },
          { value: 'authed', label: t('editor.page.loginModes.authed'), icon: 'user' }
        ]" />
        <span v-if="dirty" class="save-state">{{ t('editor.page.saveStateDirty') }}</span>
        <span v-else class="save-state mono">
          {{ t('editor.common.saved', { time: formatRelative(lastSavedAt) }) }}
        </span>
      </div>

      <template #actions>
        <UiIconButton icon="sidebar"
          :title="leftCollapsed ? t('editor.page.collapse.leftShow') : t('editor.page.collapse.leftHide')"
          @click="leftCollapsed = !leftCollapsed" />
        <UiIconButton class="flip" icon="sidebar"
          :title="rightCollapsed ? t('editor.page.collapse.rightShow') : t('editor.page.collapse.rightHide')"
          @click="rightCollapsed = !rightCollapsed" />
        <UiIconButton :icon="showBottomFlow ? 'angle-double-down' : 'angle-double-up'"
          :title="showBottomFlow ? t('editor.page.collapse.flowHide') : t('editor.page.collapse.flowShow')"
          @click="showBottomFlow = !showBottomFlow" />
        <UiIconButton icon="file-edit" :title="t('editor.common.generateSource')" @click="openSourceDialog" />
        <!-- AI 助手：问答 / 修改画布 / 失败诊断，右侧滑出面板 -->
        <UiIconButton icon="sparkles" :title="t('aiWorkflow.entry')" @click="aiOpen = true" />
        <!-- 必须带括号调用：裸引用会把 MouseEvent 传进 stopAtNodeKey，zod 入口直接拒绝 -->
        <div
          class="mr-[var(--pad-chip)] inline-flex select-none items-center gap-[var(--pad-chip)] whitespace-nowrap text-[11px] text-2"
          :title="t('editor.common.browserWindowHint')"
        >
          <UiToggle :model-value="!runHeadless" @update:model-value="runHeadless = !$event" />
          <span>{{ t('editor.common.browserWindow') }}</span>
        </div>
        <!-- 测试运行中可暂停：当前节点跑完即在边界挂起；暂停后变「继续」 -->
        <UiIconButton v-if="running && !runPaused" icon="pause" :title="t('runCard.pause')" @click="pauseRun" />
        <UiIconButton v-if="runPaused" icon="play" :title="t('runCard.resume')" @click="resumeRun" />
        <UiButton variant="primary" size="sm" :icon="running ? 'stop' : 'play'" :loading="stopping"
          :disabled="stopping" :title="running ? t('editor.common.stopRunHint') : t('editor.script.testRunHint')"
          @click="running ? stopRun() : testRun()">
          {{ running ? (stopping ? t('editor.common.stopping') : t('editor.common.stopRun')) : t('editor.common.testRun') }}
        </UiButton>
      </template>
    </ContextBar>

    <div class="body">
      <!-- ① 上下文配置 -->
      <aside v-if="!leftCollapsed" class="context scroll-area">
        <UiField :label="t('editor.page.context.targetUrl')" :hint="t('editor.page.context.targetUrlHint')">
          <UiInput v-model="targetUrl" block mono placeholder="https://" />
        </UiField>

        <UiField :label="t('editor.page.context.loginState')" :hint="loginMode === 'authed'
            ? t('editor.page.context.authedHint')
            : t('editor.page.context.guestHint')
          ">
          <UiChip size="sm" :icon="loginMode === 'authed' ? 'verified' : 'ban'">
            {{ loginMode === 'authed' ? t('editor.page.context.reuseSnapshot') :
              t('editor.page.context.anonymousContext')
            }}
          </UiChip>
        </UiField>

        <UiField v-if="loginMode === 'authed'" :label="t('editor.page.context.credential')"
          :hint="t('editor.page.context.credentialHint')">
          <div class="credential-row">
            <UiSelect block :model-value="credentialId ?? ''" :options="credentialOptions"
              @update:model-value="onCredentialChange" />
            <UiIconButton icon="plus" size="sm" :title="t('editor.page.context.newCredential')"
              @click="openCredentialDialog" />
            <UiIconButton v-if="activeCredential" icon="pencil" size="sm"
              :title="t('editor.page.context.editCredential')" @click="openCredentialEdit" />
          </div>
          <div v-if="activeCredential" class="credential-meta">
            <UiChip size="sm" :icon="activeCredential.hasStorageState ? 'verified' : 'clock'">
              {{
                activeCredential.hasStorageState
                  ? t('editor.page.context.loginSaved')
                  : t('editor.page.context.loginNotSaved')
              }}
            </UiChip>
            <UiButton variant="ghost" size="sm" icon="check" :loading="savingLoginState"
              :disabled="!browser.connected" :title="t('editor.page.context.saveLoginHint')"
              @click="saveLoginState">
              {{ t('editor.page.context.saveLogin') }}
            </UiButton>
            <UiButton v-if="activeCredential.hasStorageState" variant="ghost" size="sm" icon="trash"
              @click="clearLoginState">
              {{ t('editor.page.context.clearLogin') }}
            </UiButton>
          </div>
        </UiField>

        <UiField :label="t('editor.page.context.viewport')">
          <UiSelect block :model-value="String(browser.viewport.width) + 'x' + String(browser.viewport.height)"
            :options="VIEWPORT_PRESETS.map((p) => ({ value: `${p.width}x${p.height}`, label: p.label }))"
            @update:model-value="(value) => {
              const [w, h] = value.split('x').map(Number)
              browser.applyViewport({ width: w, height: h })
            }" />
        </UiField>

        <UiField :label="t('editor.page.context.userAgent')" :hint="t('editor.page.context.userAgentHint')">
          <UiInput v-model="userAgent" block mono placeholder="Mozilla/5.0 …" />
        </UiField>

        <!-- 浮层：升级通知 / 系统错误提示会在任意时刻插进来盖住目标元素 -->
        <section class="popup-config">
          <h4 class="section-label">{{ t('editor.page.context.popupTitle') }}</h4>
          <!-- 标签左、开关右：与下面整宽的输入框共用同一条左基线，开关不至于挤在文字边上 -->
          <div class="info-row font-500">
            <span>{{ t('editor.page.context.popupAutoDismissLabel') }}</span>
            <UiToggle
              :model-value="popupPolicy.autoDismiss"
              :label="t('editor.page.context.popupAutoDismissLabel')"
              @update:model-value="setPopupAutoDismiss"
            />
          </div>
          <UiField :label="t('editor.page.context.popupSelectorsLabel')">
            <UiInput
              :model-value="popupSelectorsDraft"
              block
              mono
              :placeholder="t('editor.page.context.popupSelectorsPlaceholder')"
              @update:model-value="popupSelectorsDraft = $event"
              @blur="commitPopupSelectors"
            />
          </UiField>
          <p class="popup-note">{{ t('editor.page.context.popupNote') }}</p>

          <!-- 监测：自动关闭是静默动作，不显示出来就没人知道它到底跑没跑 -->
          <div class="popup-monitor">
            <div class="monitor-head">
              <span class="monitor-state" :class="`is-${popupMonitorState}`">
                <i class="monitor-dot" />
                <template v-if="popupMonitorState === 'off'">
                  {{ t('editor.page.context.popupMonitorOff') }}
                </template>
                <template v-else-if="popupMonitorState === 'idle'">
                  {{ t('editor.page.context.popupMonitorIdle') }}
                </template>
                <template v-else>
                  {{ t('editor.page.context.popupMonitorWatching') }}
                  <b v-if="browser.popupLog.length">{{ browser.popupLog.length }}</b>
                </template>
              </span>
              <button
                v-if="browser.popupLog.length"
                type="button"
                class="monitor-clear"
                @click="browser.clearPopupLog()"
              >
                {{ t('editor.page.context.popupMonitorClear') }}
              </button>
            </div>

            <ul v-if="popupRecords.length" class="monitor-list">
              <li v-for="record in popupRecords" :key="`${record.ts}-${record.controlSelector}`" class="monitor-item">
                <div class="monitor-line">
                  <code class="monitor-selector" :title="record.containerSelector || record.container">
                    {{ record.containerSelector || record.container }}
                  </code>
                  <time class="monitor-time">{{ formatPopupTime(record.ts) }}</time>
                </div>
                <div class="monitor-meta">
                  <span class="monitor-rule">
                    {{ record.rule === 'custom'
                      ? t('editor.page.context.popupRuleCustom')
                      : t('editor.page.context.popupRuleHeuristic') }}
                  </span>
                  <button type="button" class="monitor-add" @click="appendDismissedSelector(record)">
                    {{ t('editor.page.context.popupMonitorUse') }}
                  </button>
                </div>
              </li>
            </ul>
            <p v-else class="monitor-empty">{{ t('editor.page.context.popupMonitorEmpty') }}</p>
          </div>
        </section>

        <div class="context-actions">
          <UiButton v-if="!browser.connected" variant="primary" block icon="play-circle" :loading="browser.opening"
            @click="openBrowser">
            {{ t('editor.page.context.openBrowser') }}
          </UiButton>
          <template v-else>
            <UiButton variant="secondary" block icon="refresh" @click="browser.reload()">
              {{ t('editor.page.context.refreshPage') }}
            </UiButton>
            <UiButton variant="secondary" block icon="list-tree" @click="refreshTree">
              {{ t('editor.page.context.fetchDom') }}
            </UiButton>
            <UiButton variant="secondary" block icon="external-link" @click="openDetachedBrowser">
              {{ t('editor.page.context.detachedWindow') }}
            </UiButton>
            <UiButton variant="ghost" block icon="power-off" @click="browser.close()">
              {{ t('editor.page.context.closeBrowser') }}
            </UiButton>
          </template>
        </div>

        <section class="draft-info">
          <h4 class="section-label">{{ t('editor.page.context.draftOverview') }}</h4>
          <div class="info-row">
            <span>{{ t('editor.page.context.nodes') }}</span>
            <span class="mono">{{ graph.nodes.length }}</span>
          </div>
          <div class="info-row">
            <span>{{ t('editor.page.context.connections') }}</span>
            <span class="mono">{{ graph.edges.length }}</span>
          </div>
          <div class="info-row">
            <span>{{ t('editor.page.context.lastSaved') }}</span>
            <span class="mono">{{ lastSavedAt ? formatRelative(lastSavedAt) : '—' }}</span>
          </div>
        </section>

        <section v-if="browser.statuses.length" class="status-log">
          <h4 class="section-label">{{ t('editor.page.context.sessionLog') }}</h4>
          <p v-for="(line, index) in browser.statuses.slice(-6)" :key="index" class="log-line"
            :class="`l-${line.level}`">
            {{ line.message }}
          </p>
        </section>
      </aside>

      <!-- ② 内嵌浏览器 +（可选）底部流程图 -->
      <div class="center">
        <!-- run-id 不传，运行快照面板恒空（runShots 按它过滤）；running-node 让投屏状态条显示当前节点 -->
        <!-- v-show 而不是 v-if：进循环体再把浏览器卸载掉，回来时预览画面得重新拉一遍 -->
        <BrowserCanvas v-show="!loopNode" :workflow-id="workflow.id" :target-url="targetUrl" :run-id="activeRunId"
          :running-node="runningNodeName" @action="onCanvasAction" @locate="onCanvasLocate" />

        <!-- 循环体：同一时刻只能有一个 Vue Flow 实例，所以与底部主画布互斥挂载 -->
        <div v-if="loopNode && loopGraph" class="loop-editor">
          <header class="loop-head">
            <UiIconButton icon="chevron-left" size="sm" :title="t('editor.page.loop.back')"
              @click="closeLoopEditor" />
            <span class="section-label">{{ t('editor.page.loop.bodyTitle') }}</span>
            <span class="loop-host">{{ loopNode.name }}</span>
            <span class="loop-count">{{ t('editor.page.loop.stepCount', { count: loopGraph.nodes.length }) }}</span>
            <span class="flex-1" />
            <span class="loop-hint">{{ t('editor.page.loop.bodyHint') }}</span>
          </header>
          <div class="loop-canvas">
            <FlowPanel ref="loopPanel" :nodes="loopGraph.nodes" :edges="loopGraph.edges" :statuses="nodeStatuses" :branches="nodeBranches"
              :selected-id="activeNodeId" workflow-type="page" editable
              @connect="onConnect" @select="activeNodeId = $event; activePanel = 'config'"
              @add-node="addNode" @remove-node="removeNode" @remove-edge="removeEdge" @before-change="pushUndo"
              @copied="onNodeCopied" @paste-node="pasteNode"
              @moved="onNodeMoved" @layout="autoLayout" @open-loop="openLoopEditor" />
          </div>
        </div>

        <template v-if="showBottomFlow && !loopNode">
          <!-- 面板停靠在下方：向上拖才是「变高」，与右停靠面板同理，必须 reverse -->
          <SplitHandle v-model="bottomFlowHeight" orientation="horizontal" :min="160" :max="460" reverse />
          <div class="bottom-flow" :style="{ height: `${bottomFlowHeight}px` }">
            <FlowPanel :nodes="graph.nodes" :edges="graph.edges" :statuses="nodeStatuses" :branches="nodeBranches" :selected-id="activeNodeId"
              workflow-type="page" editable @connect="onConnect" @select="activeNodeId = $event; activePanel = 'config'"
              @add-node="addNode" @remove-node="removeNode" @remove-edge="removeEdge" @before-change="pushUndo"
              @copied="onNodeCopied" @paste-node="pasteNode"
              @moved="onNodeMoved" @layout="autoLayout" @open-loop="openLoopEditor" />
          </div>
        </template>
      </div>

      <!-- ③ 面板列 -->
      <SplitHandle v-if="!rightCollapsed" v-model="panelWidth" :min="280" :max="640" reverse />
      <aside v-if="!rightCollapsed" class="panel-col" :style="{ width: `${panelWidth}px` }">
        <!-- 内嵌页签：面板顶部一排轻量按钮，替代原竖排图标轨道 -->
        <nav class="panel-tabs">
          <button v-for="panel in panels" :key="panel.key" class="panel-tab"
            :class="{ active: activePanel === panel.key }" :title="panel.label" @click="activePanel = panel.key">
            <UiIcon :name="panel.icon" size="13" />
            <span>{{ panel.label }}</span>
            <span v-if="panel.key === 'tree' && domHasUnseen" class="tab-dot"
              :title="t('editor.dom.unseen')" />
          </button>
        </nav>

        <div class="panel-content">
          <DomFlowPanel v-if="activePanel === 'tree'" :html="domHtml" :truncated="domHtmlTruncated"
            :loading="domTreeLoading" :stale="domTreeStale" :frame-path="domTreeFramePath"
            @pick="onTreePick" @hover="onTreeHover" @refresh="refreshTree" @main="refreshTree([])" />

          <div v-else-if="activePanel === 'source'" class="source-host">
            <MonacoEditor :model-value="sourceCode" language="typescript" readonly :minimap="false" />
          </div>

          <NodeConfigPanel v-else :node="activeNode" :candidates="candidates" :can-pick="browserConnected"
            :expr-project-id="backProjectId ?? undefined" :expr-node-key="nodeCtxKey ?? undefined"
            :expr-workflow-id="workflow.id"
            :loop-body-count="activeNode?.type === 'flow.loop'
              ? ((activeNode.config.body as WorkflowGraph | undefined)?.nodes?.length ?? 0)
              : undefined"
            @change="scheduleSave" @remove="removeNode" @repick="repickForActiveNode"
            @fix="suggestFixForActiveNode" @edit-loop="activeNode && openLoopEditor(activeNode.id)"
            @debug="activeNodeId && testRun(activeNodeId)" />
        </div>
      </aside>
    </div>

    <!-- 运行结果 -->
    <footer v-if="runStatus !== 'idle'" class="run-footer hairline-t">
      <UiStatusDot :status="runStatus === 'stopped' ? 'skipped' : runStatus" :size="7" />
      <span class="run-label">{{ RUN_LABEL[runStatus] }}</span>
      <span v-if="runDuration !== null" class="mono dim">{{ formatDuration(runDuration) }}</span>
      <span v-if="runError" class="run-error ellipsis" :title="runError">{{ runError }}</span>
      <span class="spacer" />
      <UiButton variant="ghost" size="sm" icon="align-left" @click="openRunLogs">
        {{ t('logs.viewLogs') }}
      </UiButton>
    </footer>

    <UiDialog :open="sourceOpen" :title="t('editor.common.sourceTitle')" :description="t('editor.common.sourceDesc')"
      :width="780" @close="sourceOpen = false">
      <div class="source-dialog">
        <MonacoEditor v-model="sourceCode" language="typescript" readonly :minimap="true" />
      </div>
      <template #footer>
        <UiButton variant="secondary" icon="copy" @click="copySource">
          {{ t('editor.common.copyAll') }}
        </UiButton>
        <UiButton variant="primary" icon="download" @click="exportScript">{{ t('editor.page.exportTs') }}</UiButton>
      </template>
    </UiDialog>

    <UiDialog :open="credentialOpen"
      :title="credentialEditingId ? t('editor.page.context.editCredential') : t('editor.page.context.newCredential')"
      :description="t('editor.page.credDialogDesc')" @close="credentialOpen = false">
      <div class="credential-form">
        <UiField :label="t('editor.page.credForm.name')" required>
          <UiInput v-model="credentialDraft.name" block :placeholder="t('editor.page.credForm.namePlaceholder')" />
        </UiField>
        <UiField :label="t('editor.page.credForm.site')" :hint="t('editor.page.credForm.siteHint')">
          <UiInput v-model="credentialDraft.site" block mono placeholder="example.com" />
        </UiField>
        <UiField :label="t('editor.page.credForm.username')"
          :hint="credentialEditingId ? t('editor.page.credForm.usernameKeepHint') : t('editor.page.credForm.usernameHint')">
          <UiInput v-model="credentialDraft.username" block autocomplete="off" />
        </UiField>
        <UiField :label="t('editor.page.credForm.password')"
          :hint="credentialEditingId ? t('editor.page.credForm.passwordKeepHint') : undefined">
          <UiInput v-model="credentialDraft.password" block type="password" autocomplete="new-password" />
        </UiField>
        <UiField :label="t('editor.page.credForm.loginUrl')" :hint="t('editor.page.credForm.loginUrlHint')">
          <UiInput v-model="credentialDraft.loginUrl" block mono placeholder="https://example.com/login" />
        </UiField>
        <div class="credential-switch">
          <UiToggle v-model="credentialDraft.autoLogin" :label="t('editor.page.credForm.autoLogin')" />
          <div>
            <div class="credential-switch-label">{{ t('editor.page.credForm.autoLogin') }}</div>
            <div class="credential-switch-hint">{{ t('editor.page.credForm.autoLoginHint') }}</div>
          </div>
        </div>
      </div>
      <template #footer>
        <UiButton variant="secondary" :disabled="credentialSaving" @click="credentialOpen = false">
          {{ t('common.cancel') }}
        </UiButton>
        <UiButton variant="primary" :disabled="!credentialDraft.name.trim()" :loading="credentialSaving"
          @click="submitCredential">
          {{ credentialEditingId ? t('editor.page.credForm.save') : t('editor.page.credForm.createBind') }}
        </UiButton>
      </template>
    </UiDialog>

    <RenameWorkflowDialog :open="renameOpen" :workflow="workflow" @update:open="renameOpen = $event"
      @renamed="name = $event" />

    <!-- AI 助手侧栏：修改画布走 applyAiGraph（撤销栈 + 自动保存） -->
    <AiAssistantPanel :open="aiOpen" mode="editor" :workflow-id="workflow.id" :workflow-type="workflow.type"
      :workflow-name="workflow.name" :get-graph="() => graph" :get-selected-node="() => activeNode"
      @close="aiOpen = false" @apply="applyAiGraph" />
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
  gap: 10px;
}

.save-state {
  font-size: 11px;
  color: var(--text-tertiary);
}

.body {
  display: flex;
  flex: 1;
  min-height: 0;
}

.context {
  display: flex;
  flex-direction: column;
  gap: 14px;
  flex: none;
  width: 256px;
  padding: 14px 12px 20px;
  border-right: 1px solid var(--border-default);
  background: var(--surface-panel);
}

.context-actions {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.credential-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.credential-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-top: 6px;
}

.credential-form {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.credential-switch {
  display: flex;
  align-items: flex-start;
  gap: 10px;
}

.credential-switch-label {
  font-size: 12.5px;
  color: var(--text-body);
}

.credential-switch-hint {
  font-size: 11.5px;
  color: var(--text-secondary);
  line-height: 1.45;
}

.draft-info,
.status-log,
.popup-config {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: 12px;
  border-top: 1px solid var(--border-subtle);
}

.popup-note {
  margin: 0;
  font-size: 11px;
  line-height: 1.5;
  color: var(--text-tertiary);
}

/* ---------------- 浮层监测 ---------------- */

.popup-monitor {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 7px 8px 8px;
  border-radius: 6px;
  border: 1px solid var(--border-default);
  background: var(--surface-inset);
}

.monitor-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.monitor-state {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  font-weight: 500;
  color: var(--text-secondary);
}

.monitor-state b {
  font-weight: 600;
  color: var(--text-primary);
}

.monitor-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--text-disabled);
}

/* 只有真正在盯的时候才点亮：熄灭的圆点不会被误读成「正在工作」 */
.monitor-state.is-watching .monitor-dot {
  background: var(--state-success);
  box-shadow: 0 0 0 2px var(--state-success-tint);
}

.monitor-state.is-watching {
  color: var(--text-primary);
}

.monitor-clear,
.monitor-add {
  padding: 0;
  border: 0;
  background: none;
  font-size: 11px;
  color: var(--text-tertiary);
  cursor: pointer;
}

.monitor-clear:hover,
.monitor-add:hover {
  color: var(--text-primary);
}

.monitor-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.monitor-item {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding-top: 5px;
  border-top: 1px solid var(--border-subtle);
}

.monitor-item:first-child {
  padding-top: 0;
  border-top: 0;
}

.monitor-line {
  display: flex;
  align-items: baseline;
  gap: 6px;
}

.monitor-selector {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  font-family: var(--font-mono);
  font-size: 11px;
  line-height: 1.5;
  color: var(--text-body);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.monitor-time {
  flex: none;
  font-size: 11px;
  color: var(--text-tertiary);
}

.monitor-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.monitor-rule {
  font-size: 11px;
  color: var(--text-tertiary);
}

.monitor-empty {
  margin: 0;
  font-size: 11px;
  line-height: 1.5;
  color: var(--text-tertiary);
}

.info-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11px;
  color: var(--text-secondary);
}

.log-line {
  margin: 0;
  font-size: 11px;
  line-height: 1.5;
  color: var(--text-tertiary);
}

.log-line.l-warn {
  color: var(--state-warning);
}

.log-line.l-error {
  color: var(--state-danger);
}

/* 右栏图标是同一枚 sidebar 的水平镜像：竖条从左侧换到右侧，语义与位置一致 */
.flip {
  transform: scaleX(-1);
}

.center {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  min-height: 0;
}

.bottom-flow {
  flex: none;
  min-height: 0;
  border-top: 1px solid var(--border-default);
}

/* 循环体：顶替浏览器 + 底部画布占满中栏，左侧配置栏继续显示子图里选中的节点 */
.loop-editor {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
}

.loop-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
  height: 38px;
  padding: 0 10px;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--surface-panel);
}

.loop-host {
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-primary);
}

.loop-count {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-tertiary);
}

.loop-hint {
  font-size: 11px;
  color: var(--text-tertiary);
}

.loop-canvas {
  flex: 1;
  min-height: 0;
}

.panel-col {
  display: flex;
  flex-direction: column;
  flex: none;
  min-height: 0;
  border-left: 1px solid var(--border-default);
}

/* 面板顶部内嵌页签：轻量 chip 按钮，激活态浅灰填充 + 深字（与 AppRail 同一视觉语言） */
.panel-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: none;
  padding: 8px 10px;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--surface-panel);
}

.panel-tab {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 9px;
  border: none;
  border-radius: var(--r-chip);
  background: transparent;
  color: var(--text-tertiary);
  font-family: inherit;
  font-size: 11px;
  white-space: nowrap;
  cursor: pointer;
  transition: background var(--t-fast) var(--ease), color var(--t-fast) var(--ease);
}

.panel-tab:hover {
  background: var(--surface-hover);
  color: var(--text-primary);
}

.panel-tab.active {
  background: var(--surface-selected);
  color: var(--text-primary);
  font-weight: 500;
}

/* 页面点击定位到结构节点、但结构面板没打开时的未读提示 */
.tab-dot {
  width: 6px;
  height: 6px;
  border-radius: var(--r-circle);
  background: var(--fill-neutral);
}

.panel-content {
  flex: 1;
  min-width: 0;
  min-height: 0;
  background: var(--surface-panel);
}

.source-host {
  height: 100%;
}

.run-footer {
  display: flex;
  align-items: center;
  gap: 10px;
  flex: none;
  height: 32px;
  padding: 0 12px;
  background: var(--surface-panel);
  font-size: 11px;
}

.run-label {
  font-weight: 500;
  color: var(--text-primary);
}

.run-error {
  min-width: 0;
  color: var(--state-danger);
  font-size: 11px;
}

.spacer {
  flex: 1;
}

.dim {
  color: var(--text-tertiary);
  font-size: 11px;
}

.ellipsis {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.source-dialog {
  height: 480px;
  border: 1px solid var(--border-default);
  border-radius: var(--r-card);
  overflow: hidden;
}
</style>
