<script setup lang="ts">
/**
 * M4 页面工作流编辑器。
 *
 * 布局：左「上下文配置」/ 中「内嵌浏览器 +（可选）底部流程图」/ 右「面板列（轨道 + 内容）」。
 * 流程构建方式：在画面中拾取元素 → 浮出动作条 → 直接生成节点（点选元素 → 添加动作）。
 */
import type { PickedElement, SelectorCandidate } from '@shared/browser'
import type {
  Credential,
  LoginMode,
  NodeStatus,
  Workflow,
  WorkflowGraph,
  WorkflowNode
} from '@shared/types'
import { createNodeFromSpec } from '@shared/node-spec'
import ContextBar from '@/components/shell/ContextBar.vue'
import RenameWorkflowDialog from '@/components/workflow/RenameWorkflowDialog.vue'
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
import UiEmpty from '@/ui/UiEmpty.vue'
import UiIcon from '@/ui/UiIcon.vue'
import type { IconName } from '@/ui/icons'
import type { Crumb } from '@/ui/breadcrumb'
import { useBrowserStore, VIEWPORT_PRESETS } from '@/stores/browser'
import { useDomInspectorStore } from '@/stores/dom-inspector'
import { useRunStore } from '@/stores/run'
import { useWorkflowStore } from '@/stores/workflow'
import { useUiStore } from '@/stores/ui'
import { useI18n } from 'vue-i18n'
import { api } from '@/lib/api'
import { deepClone } from '@/lib/clone'
import { formatDuration, formatRelative } from '@/lib/format'

const props = defineProps<{ workflow: Workflow }>()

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
  treeStale: domTreeStale, connected: browserConnected } = storeToRefs(browser)
const { hasUnseen: domHasUnseen } = storeToRefs(domInspector)

/* ---------------- 图与草稿 ---------------- */
// 注意：props.workflow 来自 Pinia，是响应式 Proxy，必须用 deepClone（structuredClone 会抛 DataCloneError）
const graph = ref<WorkflowGraph>(deepClone(props.workflow.draft))
const name = ref(props.workflow.name)
const renameOpen = ref(false)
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
const credentialDraft = ref({ name: '', site: '', username: '', password: '' })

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
const publishing = ref(false)

const activeNode = computed(
  () => graph.value.nodes.find((node) => node.id === activeNodeId.value) ?? null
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
  const origin = anchor ?? graph.value.nodes[graph.value.nodes.length - 1]?.position
  if (!origin) return { x: 60, y: 60 }
  const occupied = (point: { x: number; y: number }): boolean =>
    graph.value.nodes.some(
      (node) =>
        Math.abs(node.position.x - point.x) < NODE_STEP_X / 2 &&
        Math.abs(node.position.y - point.y) < NODE_STEP_Y - 30
    )
  let position = { x: origin.x + NODE_STEP_X, y: origin.y }
  while (occupied(position)) position = { x: position.x, y: position.y + NODE_STEP_Y }
  return position
}

/* ---------------- 撤销（画布结构操作） ---------------- */
const undoStack = ref<WorkflowGraph[]>([])
const UNDO_LIMIT = 50

/** 任何结构变更（增删节点/连线、拖拽、整理）前记一次快照 */
function pushUndo(): void {
  undoStack.value.push(deepClone(graph.value))
  if (undoStack.value.length > UNDO_LIMIT) undoStack.value.shift()
}

/** Ctrl+Z：恢复上一个快照；选中的节点若已随撤销消失则回落到首节点 */
function undo(): void {
  const snapshot = undoStack.value.pop()
  if (!snapshot) return
  graph.value = snapshot
  if (!graph.value.nodes.some((node) => node.id === activeNodeId.value)) {
    activeNodeId.value = graph.value.nodes[0]?.id ?? ''
  }
  scheduleSave()
}

function appendNode(
  type: string,
  config: Record<string, unknown> = {},
  connect = true
): WorkflowNode {
  pushUndo()
  const previous = graph.value.nodes[graph.value.nodes.length - 1]
  const created = createNodeFromSpec(type, nextPosition(previous?.position))
  Object.assign(created.config, config)
  graph.value.nodes.push(created as WorkflowNode)
  if (connect && previous) {
    graph.value.edges.push({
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
    graph.value.nodes.find((node) => node.id === activeNodeId.value) ??
    graph.value.nodes[graph.value.nodes.length - 1]
  // 空画布才用 FlowPanel 给的视口中心，有节点就贴着节点长
  const created = createNodeFromSpec(
    payload.type,
    anchor ? nextPosition(anchor.position) : (payload.position ?? { x: 60, y: 60 })
  )
  graph.value.nodes.push(created as WorkflowNode)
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
    graph.value.nodes.push(created as WorkflowNode)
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
  const duplicated = graph.value.edges.some(
    (edge) =>
      edge.source === payload.source &&
      edge.target === payload.target &&
      (edge.sourceHandle ?? null) === payload.sourceHandle &&
      (edge.targetHandle ?? null) === payload.targetHandle
  )
  if (duplicated) return
  pushUndo()
  graph.value.edges.push({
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
  graph.value.nodes = graph.value.nodes.filter((node) => node.id !== id)
  graph.value.edges = graph.value.edges.filter((edge) => edge.source !== id && edge.target !== id)
  activeNodeId.value = graph.value.nodes[0]?.id ?? ''
  scheduleSave()
}

/** Del 删除选中的连线 */
function removeEdge(id: string): void {
  pushUndo()
  graph.value.edges = graph.value.edges.filter((edge) => edge.id !== id)
  scheduleSave()
}

function onNodeMoved(): void {
  scheduleSave()
}

function autoLayout(): void {
  pushUndo()
  // 左进右出的横向流程：按入边深度分列，同列多个节点竖向散开
  const known = new Set(graph.value.nodes.map((node) => node.id))
  const columns = new Map<string, number>(graph.value.nodes.map((node) => [node.id, 0]))
  // 迭代松弛（最多节点数轮）：不用递归，带环的图也会收敛
  for (let round = 0; round < graph.value.nodes.length; round += 1) {
    let changed = false
    for (const edge of graph.value.edges) {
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
  graph.value.nodes.forEach((node) => {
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
  wait: 'browser.wait'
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

/** 结构树点选 → 生成节点 */
async function onTreePick(payload: {
  cssPath: string
  describe: string
  kind: 'click' | 'fill' | 'extract' | 'hover' | 'wait'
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
  const baseConfig: Record<string, unknown> = { selector }
  /**
   * iframe 归属必须写进节点配置：Playwright 的 locator 不穿透 iframe，
   * 少了这层，元素明明存在也会在运行期报「找不到元素」。
   * 主文档拾取写空串——重新拾取即代表重新指定归属，顺带清掉旧的 iframe 链。
   */
  baseConfig.frameSelector = (options.framePath ?? []).join(' >> ')
  if (nodeType === 'browser.fill') baseConfig.value = ''
  if (nodeType === 'browser.extract') baseConfig.mode = 'text'
  if (nodeType === 'browser.wait') baseConfig.mode = 'selector'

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

async function refreshTree(): Promise<void> {
  if (!browser.connected) return
  await browser.loadTree()
}

watch(activePanel, async (panel) => {
  if (panel === 'tree' && browser.connected && !browser.html) await refreshTree()
  if (panel === 'source') await loadSource()
})

/* ---------------- 结构图 ↔ 浏览器 联动 ---------------- */
let treeRefreshTimer: number | undefined
let lastLocateAt = 0
let lastLocatePath = ''

/** 结构块 → 页面：悬停高亮；点选时顺带把元素滚进视口 */
function onTreeHover(cssPath: string | null, scroll?: boolean): void {
  void browser.highlight(cssPath, 'hover', scroll === true)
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
    const path = element?.treePath
    if (!path || path === lastLocatePath) return
    lastLocatePath = path
    domInspector.requestLocate(path)
  } catch {
    // 联动是辅助能力：探测失败不能影响页面操作
  }
}

/** 拾取模式：picked 已带 treePath，直接定位 */
watch(
  () => browser.picked,
  (picked) => {
    if (!picked?.treePath) return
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

function openCredentialDialog(): void {
  let site = ''
  try {
    site = targetUrl.value ? new URL(targetUrl.value).host : ''
  } catch {
    site = ''
  }
  credentialDraft.value.name = site
    ? t('editor.page.credentialSiteSuffix', { site })
    : t('editor.page.newCredential')
  credentialDraft.value.site = site
  credentialDraft.value.username = ''
  credentialDraft.value.password = ''
  credentialOpen.value = true
}

async function createCredential(): Promise<void> {
  const name = credentialDraft.value.name.trim()
  if (!name) return
  credentialSaving.value = true
  try {
    const created = await api.credential.create({
      name,
      site: credentialDraft.value.site.trim() || null,
      username: credentialDraft.value.username.trim() || null,
      password: credentialDraft.value.password || null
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
    ui.toast(t('editor.page.credentialCreateFailed'), 'danger', error instanceof Error ? error.message : String(error))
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
const runStatus = ref<'idle' | 'running' | 'success' | 'failed' | 'stopped'>('idle')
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
  success: t('editor.page.status.success'),
  failed: t('editor.page.status.failed'),
  stopped: t('editor.page.status.stopped')
}))

const nodeStatuses = computed<Record<string, NodeStatus>>(() => {
  const map: Record<string, NodeStatus> = {}
  if (!activeRunId.value) return map
  for (const node of graph.value.nodes) {
    map[node.id] = run.statusOf(activeRunId.value, node.id)
  }
  return map
})

/** 正在执行的节点名：投屏状态条上「画面 + 在做什么」能对上 */
const runningNodeName = computed<string | null>(() => {
  if (!activeRunId.value) return null
  for (const node of graph.value.nodes) {
    if (nodeStatuses.value[node.id] === 'running') return node.name
  }
  return null
})

watch(
  () => run.timeline.length,
  () => {
    const last = run.timeline[run.timeline.length - 1]
    if (!last || last.runId !== activeRunId.value) return
    if (last.type === 'run:end') {
      running.value = false
      runDuration.value = last.durationMs ?? null
      runStatus.value =
        last.status === 'success' || last.status === 'failed' || last.status === 'stopped'
          ? last.status
          : 'stopped'
      if (last.message) runError.value = last.message
      // 测试运行留下的浏览器会话直接接管为可交互预览（画面停在最后一个节点）；
      // 失败 / 停止 / 正式运行则解除镜像，保留最后一帧供回看
      if (typeof last.browserSessionId === 'string' && last.browserSessionId) {
        browser.adoptSession(last.browserSessionId)
      } else {
        browser.detachRun()
      }
    }
  }
)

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
  runStatus.value = 'running'
  running.value = true
  try {
    // 编辑器内的会话由主进程按登录态重新建立，避免与预览用会话互相干扰
    await browser.close()
    const runId = await run.start({
      workflowId: props.workflow.id,
      isTest: true,
      trigger: 'manual',
      stopAtNodeKey,
      headless: runHeadless.value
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

async function publish(): Promise<void> {
  publishing.value = true
  try {
    await save()
    const version = await api.workflow.publish(props.workflow.id)
    ui.toast(
      t('editor.page.published', { version: version.version }),
      'success',
      t('editor.page.publishHint')
    )
  } catch (error) {
    ui.toast(t('editor.page.publishFailed'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    publishing.value = false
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
        <UiButton variant="secondary" size="sm" icon="box" :loading="publishing" @click="publish">
          {{ t('editor.common.publish') }}
        </UiButton>
        <!-- 必须带括号调用：裸引用会把 MouseEvent 传进 stopAtNodeKey，zod 入口直接拒绝 -->
        <div
          class="mr-[6px] inline-flex select-none items-center gap-[6px] whitespace-nowrap text-[11px] text-2"
          :title="t('editor.common.browserWindowHint')"
        >
          <UiToggle :model-value="!runHeadless" @update:model-value="runHeadless = !$event" />
          <span>{{ t('editor.common.browserWindow') }}</span>
        </div>
        <UiButton variant="primary" size="sm" icon="play" :loading="running" @click="testRun()">
          {{ t('editor.common.testRun') }}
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
        <BrowserCanvas :workflow-id="workflow.id" :target-url="targetUrl" :run-id="activeRunId"
          :running-node="runningNodeName" @action="onCanvasAction" @locate="onCanvasLocate" />

        <template v-if="showBottomFlow">
          <!-- 面板停靠在下方：向上拖才是「变高」，与右停靠面板同理，必须 reverse -->
          <SplitHandle v-model="bottomFlowHeight" orientation="horizontal" :min="160" :max="460" reverse />
          <div class="bottom-flow" :style="{ height: `${bottomFlowHeight}px` }">
            <FlowPanel :nodes="graph.nodes" :edges="graph.edges" :statuses="nodeStatuses" :selected-id="activeNodeId"
              workflow-type="page" editable @connect="onConnect" @select="activeNodeId = $event; activePanel = 'config'"
              @add-node="addNode" @remove-node="removeNode" @remove-edge="removeEdge" @before-change="pushUndo"
              @copied="onNodeCopied" @paste-node="pasteNode"
              @moved="onNodeMoved" @layout="autoLayout" />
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
            :loading="domTreeLoading" :stale="domTreeStale" @pick="onTreePick" @hover="onTreeHover"
            @refresh="refreshTree" />

          <div v-else-if="activePanel === 'source'" class="source-host">
            <MonacoEditor :model-value="sourceCode" language="typescript" readonly :minimap="false" />
          </div>

          <NodeConfigPanel v-else :node="activeNode" :candidates="candidates" :can-pick="browserConnected"
            :expr-project-id="backProjectId ?? undefined" :expr-node-key="nodeCtxKey ?? undefined"
            :expr-workflow-id="workflow.id" @change="scheduleSave" @remove="removeNode" @repick="repickForActiveNode"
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

    <UiDialog :open="credentialOpen" :title="t('editor.page.context.newCredential')"
      :description="t('editor.page.credDialogDesc')" @close="credentialOpen = false">
      <div class="credential-form">
        <UiField :label="t('editor.page.credForm.name')" required>
          <UiInput v-model="credentialDraft.name" block :placeholder="t('editor.page.credForm.namePlaceholder')" />
        </UiField>
        <UiField :label="t('editor.page.credForm.site')" :hint="t('editor.page.credForm.siteHint')">
          <UiInput v-model="credentialDraft.site" block mono placeholder="example.com" />
        </UiField>
        <UiField :label="t('editor.page.credForm.username')" :hint="t('editor.page.credForm.usernameHint')">
          <UiInput v-model="credentialDraft.username" block autocomplete="off" />
        </UiField>
        <UiField :label="t('editor.page.credForm.password')">
          <UiInput v-model="credentialDraft.password" block type="password" autocomplete="new-password" />
        </UiField>
      </div>
      <template #footer>
        <UiButton variant="secondary" :disabled="credentialSaving" @click="credentialOpen = false">
          {{ t('common.cancel') }}
        </UiButton>
        <UiButton variant="primary" :disabled="!credentialDraft.name.trim()" :loading="credentialSaving"
          @click="createCredential">
          {{ t('editor.page.credForm.createBind') }}
        </UiButton>
      </template>
    </UiDialog>

    <RenameWorkflowDialog :open="renameOpen" :workflow="workflow" @update:open="renameOpen = $event"
      @renamed="name = $event" />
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

.draft-info,
.status-log {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: 12px;
  border-top: 1px solid var(--border-subtle);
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
