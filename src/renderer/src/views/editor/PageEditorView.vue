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
import UiDialog from '@/ui/UiDialog.vue'
import UiStatusDot from '@/ui/UiStatusDot.vue'
import UiEmpty from '@/ui/UiEmpty.vue'
import UiIcon from '@/ui/UiIcon.vue'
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
const credentialDraft = reactive({ name: '', site: '', username: '', password: '' })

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
type PanelKey = 'tree' | 'flow' | 'source' | 'config'
const activePanel = ref<PanelKey>('tree')
/** 结构图需要更宽的面板，各面板分别记住自己的宽度 */
const panelWidths: Record<PanelKey, number> = { tree: 460, flow: 520, source: 560, config: 360 }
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
const panels = computed<Array<{ key: PanelKey; label: string; icon: string }>>(() => [
  { key: 'tree', label: t('editor.page.panels.tree'), icon: 'list-tree' },
  { key: 'flow', label: t('editor.page.panels.flow'), icon: 'share-alt' },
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
function nextPosition(): { x: number; y: number } {
  const index = graph.value.nodes.length
  return { x: 60, y: 60 + index * 120 }
}

function appendNode(
  type: string,
  config: Record<string, unknown> = {},
  connect = true
): WorkflowNode {
  const created = createNodeFromSpec(type, nextPosition())
  Object.assign(created.config, config)
  const previous = graph.value.nodes[graph.value.nodes.length - 1]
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

/** FlowPanel 的 add-node 会带上画布中心点；落位交给 appendNode，这里只取类型 */
function addNode(payload: { type: string; position?: { x: number; y: number } }): void {
  appendNode(payload.type)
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
  graph.value.nodes = graph.value.nodes.filter((node) => node.id !== id)
  graph.value.edges = graph.value.edges.filter((edge) => edge.source !== id && edge.target !== id)
  activeNodeId.value = graph.value.nodes[0]?.id ?? ''
  scheduleSave()
}

function onNodeMoved(): void {
  scheduleSave()
}

function autoLayout(): void {
  graph.value.nodes.forEach((node, index) => {
    node.position = { x: 60, y: 60 + index * 120 }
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
    label: actionLabel(payload.kind, payload.element)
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
  applyPicked(payload.kind, selector, list, { label: `${actionLabel(payload.kind, { text: '' } as PickedElement)} ${payload.describe}` })
}

function applyPicked(
  kind: string,
  selector: string,
  list: SelectorCandidate[],
  options: { label?: string; targetNodeId?: string | null } = {}
): void {
  const nodeType = ACTION_TO_NODE[kind] ?? 'browser.click'
  const baseConfig: Record<string, unknown> = { selector }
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

function onGlobalKey(event: KeyboardEvent): void {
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
  if (browser.connected) {
    ui.toast(t('editor.page.loginStateSwitched'), 'warning')
  }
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
  if (browser.connected) {
    ui.toast(t('editor.page.credentialSwitched'), 'warning')
  }
}

function openCredentialDialog(): void {
  let site = ''
  try {
    site = targetUrl.value ? new URL(targetUrl.value).host : ''
  } catch {
    site = ''
  }
  credentialDraft.name = site
    ? t('editor.page.credentialSiteSuffix', { site })
    : t('editor.page.newCredential')
  credentialDraft.site = site
  credentialDraft.username = ''
  credentialDraft.password = ''
  credentialOpen.value = true
}

async function createCredential(): Promise<void> {
  const name = credentialDraft.name.trim()
  if (!name) return
  credentialSaving.value = true
  try {
    const created = await api.credential.create({
      name,
      site: credentialDraft.site.trim() || null,
      username: credentialDraft.username.trim() || null,
      password: credentialDraft.password || null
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

async function clearLoginState(): Promise<void> {
  const target = activeCredential.value
  if (!target) return
  try {
    await api.credential.clearState(target.id)
    await loadCredentials()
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
      stopAtNodeKey
    })
    activeRunId.value = runId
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

/** 当前工作流在编排画布上的节点 key：引用预览按它解析 input 端口数据 */
const nodeCtxKey = computed(() => {
  const nodeKey = route.query.node
  return typeof nodeKey === 'string' && nodeKey ? nodeKey : null
})
</script>

<template>
  <div class="page">
    <ContextBar :title="name" :breadcrumb="[
      {
        label: backProjectId ? t('editor.common.breadcrumbProject') : t('editor.common.breadcrumbWorkspace'),
        to: backTo
      },
      { label: t('editor.page.kind') }
    ]" compact back @back="router.push(backTo)">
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
        <UiButton variant="primary" size="sm" icon="play" :loading="running" @click="testRun">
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
        <BrowserCanvas :workflow-id="workflow.id" :target-url="targetUrl" @action="onCanvasAction"
          @locate="onCanvasLocate" />

        <template v-if="showBottomFlow">
          <!-- 面板停靠在下方：向上拖才是「变高」，与右停靠面板同理，必须 reverse -->
          <SplitHandle v-model="bottomFlowHeight" orientation="horizontal" :min="160" :max="460" reverse />
          <div class="bottom-flow" :style="{ height: `${bottomFlowHeight}px` }">
            <FlowPanel :nodes="graph.nodes" :edges="graph.edges" :statuses="nodeStatuses" :selected-id="activeNodeId"
              workflow-type="page" editable @connect="onConnect" @select="activeNodeId = $event; activePanel = 'config'"
              @add-node="addNode" @remove-node="removeNode" @moved="onNodeMoved" @layout="autoLayout" />
          </div>
        </template>
      </div>

      <!-- ③ 面板列 -->
      <SplitHandle v-if="!rightCollapsed" v-model="panelWidth" :min="280" :max="640" reverse />
      <aside v-if="!rightCollapsed" class="panel-col" :style="{ width: `${panelWidth}px` }">
        <nav class="rail hairline-r">
          <button v-for="panel in panels" :key="panel.key" class="rail-item"
            :class="{ active: activePanel === panel.key }" :title="panel.label" @click="activePanel = panel.key">
            <span :class="panel.icon" />
            <span class="caption">{{ panel.label }}</span>
            <span v-if="panel.key === 'tree' && domInspector.hasUnseen" class="rail-dot"
              :title="t('editor.dom.unseen')" />
          </button>
        </nav>

        <div class="panel-content">
          <DomFlowPanel v-if="activePanel === 'tree'" :html="browser.html" :truncated="browser.htmlTruncated"
            :loading="browser.loadingTree" :stale="browser.treeStale" @pick="onTreePick" @hover="onTreeHover"
            @refresh="refreshTree" />

          <FlowPanel v-else-if="activePanel === 'flow'" :nodes="graph.nodes" :edges="graph.edges"
            :statuses="nodeStatuses" :selected-id="activeNodeId" workflow-type="page"
            @select="activeNodeId = $event; activePanel = 'config'" @add-node="addNode" @remove-node="removeNode"
            @moved="onNodeMoved" @layout="autoLayout" />

          <div v-else-if="activePanel === 'source'" class="source-host">
            <MonacoEditor :model-value="sourceCode" language="typescript" readonly :minimap="false" />
          </div>

          <NodeConfigPanel v-else :node="activeNode" :candidates="candidates" :can-pick="browser.connected"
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
      <UiButton variant="ghost" size="sm" icon="align-left"
        @click="router.push({ path: '/logs', query: activeRunId ? { runId: activeRunId } : {} })">
        {{ t('logs.viewLogs') }}
      </UiButton>
    </footer>

    <UiDialog :open="sourceOpen" :title="t('editor.common.sourceTitle')" :description="t('editor.common.sourceDesc')"
      :width="780" @close="sourceOpen = false">
      <div class="source-dialog">
        <MonacoEditor v-model="sourceCode" language="typescript" readonly :minimap="true" />
      </div>
      <template #footer>
        <UiButton variant="secondary" icon="copy"
          @click="api.clipboard.writeText(sourceCode); ui.toast(t('editor.common.copied'), 'success')">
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
  flex: none;
  min-height: 0;
  border-left: 1px solid var(--border-default);
}

.rail {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  flex: none;
  width: 56px;
  padding: 8px 0;
  background: var(--surface-panel);
}

.rail-item {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  width: 46px;
  padding: 5px 0;
  border: none;
  background: transparent;
  color: var(--text-tertiary);
  font-family: inherit;
  cursor: pointer;
}

/* 页面点击定位到结构节点、但结构面板没打开时的未读提示 */
.rail-dot {
  position: absolute;
  top: 3px;
  right: 5px;
  width: 6px;
  height: 6px;
  border-radius: var(--r-circle);
  background: var(--fill-neutral);
}

.rail-item span:first-child {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  /* 灰描边把圆形从面板底色里托出来；尺寸收小后轨道的视觉重量不再压过内容区 */
  border: 3px solid var(--border-default);
  border-radius: var(--r-circle);
  font-size: 12px;
  color: var(--text-secondary);
  transition: background var(--t-base) var(--ease), color var(--t-base) var(--ease),
    border-color var(--t-base) var(--ease);
}

.rail-item .caption {
  font-size: 11px;
  white-space: nowrap;
}

.rail-item:hover span:first-child {
  background: var(--surface-chip);
  border-color: var(--border-strong);
  color: var(--text-primary);
}

/* 激活态仍是 Ink 实心，但保留灰边：黑圆有清晰的边界，不会糊成一团 */
.rail-item.active span:first-child {
  background: var(--surface-inverse);
  border-color: var(--border-strong);
  color: var(--text-inverse);
}

.rail-item.active .caption {
  color: var(--text-primary);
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
