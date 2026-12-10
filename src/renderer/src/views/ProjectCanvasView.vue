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
import type { LoopItemSelection, NodeStatus, ProjectCanvas as ProjectCanvasSpec, ProjectCanvasNode, ProjectIssue, RunEvent, RunStatus, WorkflowType } from '@shared/types'
import Sidebar from 'primevue/sidebar'
import SidebarAside from 'primevue/sidebaraside'
import SidebarPanel from 'primevue/sidebarpanel'
import SidebarSpacer from 'primevue/sidebarspacer'
import ContextBar from '@/components/shell/ContextBar.vue'
import ConfirmDialog from '@/components/common/ConfirmDialog.vue'
import SplitHandle from '@/components/shell/SplitHandle.vue'
import ProjectPalette from '@/components/project/ProjectPalette.vue'
import ProjectCanvas from '@/components/project/ProjectCanvas.vue'
import ProjectInspector from '@/components/project/ProjectInspector.vue'
import ProjectOutputPanel from '@/components/project/ProjectOutputPanel.vue'
import ControlBodyEditor from '@/components/project/ControlBodyEditor.vue'
import UiBadge from '@/ui/UiBadge.vue'
import UiButton from '@/ui/UiButton.vue'
import UiDialog from '@/ui/UiDialog.vue'
import UiEmpty from '@/ui/UiEmpty.vue'
import UiToggle from '@/ui/UiToggle.vue'
import UiField from '@/ui/UiField.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiIcon from '@/ui/UiIcon.vue'
import UiLoading from '@/ui/UiLoading.vue'
import UiInput from '@/ui/UiInput.vue'
import type { IconName } from '@/ui/icons'
import { useProjectStore } from '@/stores/project'
import { useProjectPinsStore } from '@/stores/project-pins'
import { useRunStore } from '@/stores/run'
import { useBrowserStore } from '@/stores/browser'
import { useUiStore } from '@/stores/ui'
import { useWorkflowStore } from '@/stores/workflow'
import { api, ev, onEvent } from '@/lib/api'
import {
  nodeRunKey,
  type NodeRunResult,
  stepStatesFromDetail,
  stepStatesFromEvents,
  toStepList,
  type StepRunState
} from '@/lib/project-run'
import { formatRelative, formatTime } from '@/lib/format'
import { isProjectScheduled } from '@/lib/project-run-state'
import { useI18n } from 'vue-i18n'

type RunUiStatus = 'idle' | 'running' | 'success' | 'failed' | 'stopped'

const route = useRoute()
const router = useRouter()
const store = useProjectStore()
const pins = useProjectPinsStore()
const run = useRunStore()
const browser = useBrowserStore()
const ui = useUiStore()
const workflowStore = useWorkflowStore()
const { t } = useI18n()

const projectId = computed(() => String(route.params.id ?? ''))
const canvasRef = ref<InstanceType<typeof ProjectCanvas> | null>(null)
const loading = ref(true)
const notFound = ref(false)
const selectedKey = ref<string | null>(null)
const inspectorWidth = ref(320)
const outputOpen = ref(false)
const outputHeight = ref(240)

/**
 * 左侧工作流库改用 PrimeVue v5 Sidebar（组合式：Sidebar + Spacer/Aside/Panel）承载。
 * collapsible="offcanvas"：收起时完全让位（spacer 宽度归零、面板滑出），画布拿全宽；
 * overlay=false：非浮层，画布在打开时仍可交互，拖拽投料不被打断；
 * dismissable=false：不做「点外部即关」，关闭走 ContextBar 的开关按钮，批量拖放更稳。
 * ProjectPalette 的 props/事件原样转发，组件本身零改动。
 */
const paletteOpen = ref(true)

/* ---------------- 运行状态 ---------------- */

const activeRunId = ref<string | null>(null)
/** 本次运行是测试还是正式：只影响文案与项目状态（正式运行不改 draft→tested） */
const activeIsTest = ref(true)
const runStatus = ref<RunUiStatus>('idle')
const runDuration = ref<number | null>(null)
const runError = ref<string | null>(null)
const liveEvents = ref<RunEvent[]>([])
/**
 * 测试运行是否无头：无头更快，过程以节点快照投到输出面板；
 * 关掉则弹出真实浏览器窗口，肉眼跟看每一步操作。
 */
const runHeadless = ref(true)
const detailedSteps = ref<StepRunState[] | null>(null)
let offRunEvent: (() => void) | null = null
let offRunEventBatch: (() => void) | null = null
/** 运行结果看门狗句柄：run:end 事件丢失（竞态/异常路径）时按库中终态兜底收尾 */
let watchdogTimer: ReturnType<typeof setTimeout> | null = null
/** 停止请求进行中：避免重复点击，按钮显示“正在停止…” */
const stopping = ref(false)
/** 推进排期请求进行中：避免连点重复点亮 */
const pushing = ref(false)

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

/**
 * 条件节点实际走出的出口：引擎条件节点成功输出形如 {true:…} / {false:…}，
 * 节点卡「是/否」标签与出口锚点据此着色——不满足时「是」不再误导性发绿。
 */
const branches = computed<Record<string, 'true' | 'false' | null>>(() => {
  const map: Record<string, 'true' | 'false' | null> = {}
  for (const step of steps.value) {
    const output = step.output
    if (output && typeof output === 'object' && !Array.isArray(output)) {
      map[step.nodeKey] = 'true' in output ? 'true' : 'false' in output ? 'false' : null
    } else {
      map[step.nodeKey] = null
    }
  }
  return map
})

/* ---------------- 钉住输出（方案 A「节点钉住输出」） ----------------
 * 节点卡图钉 / 上游数据面板「以此输出作为固定输入」都会落到 pins store。
 * 存引用不存数据：测试运行开跑前主进程就地从 run_record 解析真实输出，
 * 来源运行被删除时引用失效、由主进程丢弃并随 startFull 返回提示。 */
const pinnedKeys = computed<string[]>(() =>
  store.canvas.nodes.filter((node) => pins.isPinned(projectId.value, node.nodeKey)).map((node) => node.nodeKey)
)

/**
 * 钉住/取消钉住一个节点。钉住的数据源固定取项目最近一次测试运行
 * （store.project.lastTestRunId，主进程只在测试成功后回写）：
 * 钉住即「把这版输出冻住」，之后的测试运行不再真跑该节点及其无人消费的上游。
 */
function togglePin(nodeKey: string): void {
  if (!projectId.value) return
  if (pins.isPinned(projectId.value, nodeKey)) {
    pins.unpin(projectId.value, nodeKey)
    ui.toast(t('project.view.toasts.unpinned'), 'neutral', t('project.view.toasts.unpinnedDetail'))
    return
  }
  const sourceRunId = store.project?.lastTestRunId
  if (!sourceRunId) {
    ui.toast(t('project.view.toasts.pinNoSource'), 'warning', t('project.view.toasts.pinNoSourceDetail'))
    return
  }
  pins.pin(projectId.value, nodeKey, sourceRunId)
  ui.toast(t('project.view.toasts.pinned'), 'success', t('project.view.toasts.pinnedDetail'))
}
provide('project:toggle-pin', togglePin)

/**
 * 运行锁：本次画布发起的运行（测试/正式）或同项目在别处（Dashboard/cron）发起的正式运行，
 * 都按「运行中」处理——画布编辑、发布、导出、再次运行在此期间全部收起。
 */
const running = computed(() => runStatus.value === 'running' || run.isProjectBusy(store.project?.id))
const failedSteps = computed(() => steps.value.filter((step) => step.status === 'failed'))

const statusLabel = computed(() => {
  const projectId = store.project?.id
  const active =
    !!projectId &&
    run.instances.some(
      (instance) =>
        instance.projectId === projectId &&
        !instance.isTest &&
        (instance.status === 'running' || instance.status === 'queued' || instance.status === 'paused')
    )
  if (active) return t('project.inspector.running')
  return store.status === 'published' ? t('project.inspector.published') : t('project.inspector.draft')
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
    resetUndo()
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

function clearWatchdog(): void {
  if (!watchdogTimer) return
  clearTimeout(watchdogTimer)
  watchdogTimer = null
}

function resetRunState(): void {
  activeRunId.value = null
  runStatus.value = 'idle'
  runDuration.value = null
  runError.value = null
  liveEvents.value = []
  detailedSteps.value = null
  clearWatchdog()
}

/**
 * 运行结果看门狗：run:end 事件是「转圈解除」的唯一信号，一旦丢失（启动应答与
 * 事件到达的竞态、主进程收尾路径异常、窗口后台节流等），界面会永远停在运行中。
 * 启动后按固定节拍轮询库中该运行的终态，事件先到则看门狗直接作废。
 */
function armRunWatchdog(runId: string): void {
  clearWatchdog()
  const poll = async (): Promise<void> => {
    // 运行已被替换/清空，或事件路径已正常收尾：看门狗随之失效
    if (watchdogTimer === null || activeRunId.value !== runId || runStatus.value !== 'running') return
    const detail = await api.log.detail(runId).catch(() => null)
    const status = detail?.record.status
    if (
      status === 'success' ||
      status === 'failed' ||
      status === 'stopped'
    ) {
      watchdogTimer = null
      finishRun({
        runId,
        projectId: detail?.record.projectId ?? null,
        workflowId: detail?.record.workflowId ?? null,
        workflowName: detail?.record.workflowName ?? '',
        type: 'run:end',
        status,
        message: detail?.record.error?.message,
        durationMs: detail?.record.durationMs ?? undefined,
        ts: new Date().toISOString()
      })
      return
    }
    watchdogTimer = setTimeout(poll, 2000)
  }
  watchdogTimer = setTimeout(poll, 2000)
}

onMounted(async () => {
  offRunEvent = onEvent(ev.runEvent, (event) => {
    if (event.runId !== activeRunId.value) return
    liveEvents.value = [...liveEvents.value.slice(-1500), event]
    if (event.type === 'run:end') void finishRun(event)
  })
  // 节点事件合批通道（200ms 一批）：同单条语义，逐条分流
  offRunEventBatch = onEvent(ev.runEventBatch, (batch) => {
    for (const event of batch) {
      if (event.runId !== activeRunId.value) continue
      liveEvents.value = [...liveEvents.value.slice(-1500), event]
    }
  })
  await load()
})

onBeforeUnmount(() => {
  offRunEvent?.()
  offRunEvent = null
  offRunEventBatch?.()
  offRunEventBatch = null
  if (undoTimer) {
    clearTimeout(undoTimer)
    undoTimer = null
  }
  clearWatchdog()
})

watch(projectId, () => void load())

/** 外部入口（运行卡 / MCP）停止本次运行时，立即解除画布运行锁 */
watch(
  () => {
    const id = activeRunId.value
    if (!id) return null
    return run.instances.find((item) => item.runId === id)?.status ?? null
  },
  (status) => {
    const id = activeRunId.value
    if (status === 'stopped' && id && runStatus.value === 'running') settleStopped(id)
  }
)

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
  // 事件路径与看门狗路径都可能触发：终态只收一次
  if (runStatus.value !== 'running') return
  clearWatchdog()
  runStatus.value =
    event.status === 'success' || event.status === 'failed' || event.status === 'stopped'
      ? event.status
      : 'stopped'
  runDuration.value = event.durationMs ?? null
  runError.value = event.message ?? null

  // 测试运行留下的浏览器会话直接接管（画面停在最后一个节点）；其余解除镜像，保留最后一帧
  if (typeof event.browserSessionId === 'string' && event.browserSessionId) {
    browser.adoptSession(event.browserSessionId)
  } else {
    browser.detachRun()
  }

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

/** 点击添加的落点：当前画布视口中心；连续添加按节点数沿对角线轻微错开，避免完全重叠 */
function centerDrop(): { x: number; y: number } {
  const center = canvasRef.value?.centerPosition() ?? { x: 240, y: 160 }
  const cascade = (store.canvas.nodes.length % 4) * 36
  return { x: Math.round(center.x + cascade), y: Math.round(center.y + cascade) }
}

function addWorkflow(workflowId: string): void {
  const nodeKey = store.addNode(workflowId, centerDrop())
  if (nodeKey) {
    selectedKey.value = nodeKey
  }
}

function addProject(projectId: string): void {
  const nodeKey = store.addProjectNode(projectId, centerDrop())
  if (nodeKey) {
    selectedKey.value = nodeKey
  }
}

/**
 * 画布内按 Del 删除节点块：与右侧检查器的「移除节点」同一套语义（连带删掉相关连线）。
 * workflow 节点先弹确认：可选连工作流本体（含 AI 卡片）一起删除——否则会出现
 * 「画布删了、工作流库和聊天页 AI 卡片还在」的残留。被其他项目引用时服务端拦截，退回仅移除。
 */
function removeNode(nodeKey: string): void {
  if (!nodeKey) return
  const node = store.canvas.nodes.find((item) => item.nodeKey === nodeKey)
  if (node?.kind === 'workflow' && node.workflowId) {
    pendingRemove.value = {
      nodeKey,
      workflowId: node.workflowId,
      name: workflowStore.summaries.find((s) => s.id === node.workflowId)?.name ?? ''
    }
    return
  }
  store.removeNode(nodeKey)
  pins.unpin(projectId.value, nodeKey)
  if (selectedKey.value === nodeKey) selectedKey.value = null
  ui.toast(t('project.inspector.nodeRemoved'), 'neutral')
}

/* ---------------- 撤销（Ctrl+Z）与复制粘贴（Ctrl+C / Ctrl+V） ----------------
 *
 * 撤销 = 画布结构快照栈：watch 画布（nodes/edges/control.body 深层）每次变更后压一份
 * JSON 快照，load 重置；Ctrl+Z 弹出栈顶、恢复到前一份（不做重做）。快照是纯文本，
 * 循环体编辑（body 内加删节点/连线）也在覆盖范围——凡动了画布结构都能撤。
 * 复制粘贴 = 单节点剪贴板：workflow/project 引用同源 id，control 连循环体一起复制；
 * 粘贴不带连线（出边指向旧下游，语义混乱），落点 = 原位 + 对角偏移。
 */
const MAX_UNDO = 50
const undoStack: string[] = []
/** 栈内快照总字节预算：嵌套循环体的大画布单份快照可到数百 KB，50 份不设预算会常驻数十 MB。
 * 超预算从最旧开始丢，但至少保留 10 步（撤销深度优先于内存）。 */
const UNDO_MIN_KEEP = 10
const UNDO_BYTES = 4 * 1024 * 1024
let undoBytes = 0
/** 撤销恢复本身也是一次画布写入：置位跳过该次压栈（watch 回调里复位） */
let undoSkip = false
/** Ctrl+C 的节点剪贴板（深拷贝，含 control 循环体） */
let clipboard: ProjectCanvasNode | null = null

function snapshotOf(): string {
  return JSON.stringify({ nodes: store.canvas.nodes, edges: store.canvas.edges })
}

function evictUndoOverBudget(): void {
  while (
    undoStack.length > MAX_UNDO ||
    (undoStack.length > UNDO_MIN_KEEP && undoBytes > UNDO_BYTES)
  ) {
    const dropped = undoStack.shift()
    if (!dropped) break
    undoBytes -= dropped.length * 2
  }
}

function pushUndo(): void {
  const snap = snapshotOf()
  if (undoStack.length && undoStack[undoStack.length - 1] === snap) return
  undoStack.push(snap)
  undoBytes += snap.length * 2
  evictUndoOverBudget()
}

/** 高频变更（拖动 position 等）合并：静默 UNDO_DEBOUNCE_MS 后只压最终一份快照 */
const UNDO_DEBOUNCE_MS = 300
let undoTimer: ReturnType<typeof setTimeout> | null = null

function scheduleUndo(): void {
  if (undoTimer) clearTimeout(undoTimer)
  undoTimer = setTimeout(() => {
    undoTimer = null
    pushUndo()
  }, UNDO_DEBOUNCE_MS)
}

/** 把尚未落栈的待定变更立即压入（撤销前调用，保证 Ctrl+Z 回到紧邻的前一状态） */
function flushUndo(): void {
  if (!undoTimer) return
  clearTimeout(undoTimer)
  undoTimer = null
  pushUndo()
}

/** 画布任何结构变更（含循环体内部）后调度压快照；撤销恢复引发的写入跳过 */
watch(
  () => store.canvas,
  () => {
    if (undoSkip) {
      undoSkip = false
      return
    }
    scheduleUndo()
  },
  { deep: true }
)

/** load / 切换项目后重置撤销栈：当前画布即「初始状态」 */
function resetUndo(): void {
  if (undoTimer) {
    clearTimeout(undoTimer)
    undoTimer = null
  }
  undoStack.length = 0
  undoBytes = 0
  undoSkip = false
  pushUndo()
}

function undo(): void {
  flushUndo()
  if (undoStack.length <= 1) return
  undoStack.pop()
  const snap = undoStack[undoStack.length - 1]
  if (!snap || !store.project) return
  const parsed = JSON.parse(snap) as { nodes: ProjectCanvasNode[]; edges: ProjectCanvasSpec['edges'] }
  undoSkip = true
  store.replaceCanvas(parsed.nodes, parsed.edges)
}

function copySelected(): void {
  const key = selectedKey.value
  if (!key) return
  const node = store.canvas.nodes.find((item) => item.nodeKey === key)
  if (!node) return
  clipboard = JSON.parse(JSON.stringify(node)) as ProjectCanvasNode
}

function pasteCopied(): void {
  if (!clipboard || !store.project) return
  const nodeKey = store.duplicateNode(clipboard.nodeKey, { x: 36, y: 36 })
  if (nodeKey) selectedKey.value = nodeKey
}

/* ---------------- 移除工作流节点：可选连本体一起删 ---------------- */

const pendingRemove = ref<{ nodeKey: string; workflowId: string; name: string } | null>(null)
const removeBusy = ref(false)

/** 确认删除：工作流本体删掉后 workflowChanged 广播会让聊天页 AI 卡片栏同步消失 */
async function confirmWorkflowRemove(): Promise<void> {
  const target = pendingRemove.value
  if (!target) return
  removeBusy.value = true
  try {
    const result = await workflowStore.remove(target.workflowId)
    pendingRemove.value = null
    store.removeNode(target.nodeKey)
    pins.unpin(projectId.value, target.nodeKey)
    if (selectedKey.value === target.nodeKey) selectedKey.value = null
    if (result.removed) {
      ui.toast(t('project.inspector.workflowDeleted', { name: target.name }), 'neutral')
    } else {
      ui.toast(t('project.inspector.workflowBlocked'), 'warning', result.blockedBy.join('、'))
    }
  } catch (error) {
    ui.toast(
      t('project.inspector.workflowDeleteFailed'),
      'danger',
      error instanceof Error ? error.message : String(error)
    )
  } finally {
    removeBusy.value = false
  }
}

/** 取消（含点遮罩/ESC）：仅移除节点，工作流本体与 AI 卡片保留 */
function cancelWorkflowRemove(): void {
  const target = pendingRemove.value
  pendingRemove.value = null
  if (!target) return
  store.removeNode(target.nodeKey)
  if (selectedKey.value === target.nodeKey) selectedKey.value = null
  ui.toast(t('project.inspector.nodeRemoved'), 'neutral')
}

/* ---------------- 新增工作流（编排内直建） ---------------- */

const TYPE_META = computed<Record<WorkflowType, { label: string; icon: IconName; hint: string }>>(() => ({
  page: { label: t('project.workflowTypes.page'), icon: 'globe', hint: t('project.view.typeHints.page') },
  http: { label: t('project.workflowTypes.http'), icon: 'arrow-right-arrow-left', hint: t('project.view.typeHints.http') },
  script: { label: t('project.workflowTypes.script'), icon: 'code', hint: t('project.view.typeHints.script') }
}))

/** 控制流条目：不是工作流引用，创建后直接以控制节点形态入画布 */
const CONTROL_META = computed<Record<'for' | 'if', { label: string; icon: IconName; hint: string }>>(() => ({
  for: { label: t('project.view.controlLabels.for'), icon: 'sync', hint: t('project.view.controlHints.for') },
  if: { label: t('project.view.controlLabels.if'), icon: 'share-alt', hint: t('project.view.controlHints.if') }
}))

/** 对话框选中项：工作流类型或控制流类型（control: 前缀区分，决定提交分支） */
type CreateEntryId = WorkflowType | 'control:for' | 'control:if'

const createOpen = ref(false)
const creating = ref(false)
const createEntry = ref<CreateEntryId>('http')
const createForm = ref<{ name: string; description: string }>({ name: '', description: '' })

const isControlEntry = computed(() => createEntry.value.startsWith('control:'))

function openCreate(): void {
  // 编排场景默认请求流：数据流方向一般是 请求 → 加工 → 页面
  createEntry.value = 'http'
  createForm.value = { name: '', description: '' }
  createOpen.value = true
}

function submitCreate(): void {
  if (!isControlEntry.value && !createForm.value.name.trim()) {
    ui.toast(t('project.view.toasts.nameRequired'), 'warning')
    return
  }
  // 控制流分支：不建工作流，控制节点直接入画布（名称可选，留空用默认名）
  if (isControlEntry.value) {
    const controlType = createEntry.value.split(':')[1] as 'for' | 'if'
    const nodeKey = store.addControlNode(controlType, centerDrop(), createForm.value.name)
    if (nodeKey) selectedKey.value = nodeKey
    createOpen.value = false
    return
  }
  void createWorkflow()
}

async function createWorkflow(): Promise<void> {
  creating.value = true
  try {
    const created = await workflowStore.create({
      name: createForm.value.name.trim(),
      type: createEntry.value as WorkflowType,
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
async function testRun(
  openOutput = true,
  stopAtNodeKey?: string,
  loopItem?: LoopItemSelection
): Promise<NodeRunResult> {
  // 先落盘再运行：保证跑的就是屏幕上看到的这一版
  await store.save()
  await store.refreshValidation()
  if (store.errorCount > 0) {
    const first = store.issues.find((issue) => issue.level === 'error')
    ui.toast(t('project.view.toasts.validationFailed'), 'warning', first?.message ?? t('project.view.toasts.validationDetail'))
    return { ok: false }
  }

  resetRunState()
  activeIsTest.value = true
  runStatus.value = 'running'
  if (openOutput) outputOpen.value = true
  try {
    // 钉住引用随载荷带给主进程（只存 runId+nodeKey，数据主进程就地解析）
    const pinRefs = pins.refsOf(projectId.value)
    const result = await run.startFull({
      projectId: projectId.value,
      isTest: true,
      trigger: 'manual',
      stopAtNodeKey,
      loopItem,
      headless: runHeadless.value,
      pins: pinRefs.length ? pinRefs : undefined
    })
    activeRunId.value = result.runId
    // 来源运行被删 / 节点已移除的钉住就地失效：提示哪些节点恢复了真实执行
    if (result.droppedPins?.length) {
      const names = result.droppedPins.map((drop) => store.stateOf(drop.nodeKey)?.name ?? drop.nodeKey)
      ui.toast(
        t('project.view.toasts.droppedPins'),
        'warning',
        `${t('project.view.toasts.droppedPinsDetail')}：${names.join('、')}`
      )
    }
    // 运行画面投到内嵌舞台：无头模式就在内嵌浏览器上看运行过程
    browser.attachRun(result.runId)
    // 兜底：run:end 事件丢失时由看门狗按库中终态收尾（快速失败的关键保护）
    armRunWatchdog(result.runId)
    return { ok: true, runId: result.runId }
  } catch (error) {
    runStatus.value = 'failed'
    runError.value = error instanceof Error ? error.message : String(error)
    ui.toast(t('project.view.toasts.startFailed'), 'danger', runError.value)
    return { ok: false, error: runError.value }
  }
}

/** 停止受理后的本地收口：不等待引擎收尾，先把用户可见的运行锁解掉 */
function settleStopped(runId: string): void {
  if (activeRunId.value !== runId || runStatus.value !== 'running') return
  clearWatchdog()
  runStatus.value = 'stopped'
  browser.detachRun()
}

/**
 * 停止当前测试 / 正式运行。
 *
 * 主进程 stop() 受理即把实例投影改成 stopped；这里同步把画布从“运行中”切走，
 * 避免引擎在长步骤里收尾时按钮一直转圈、用户无法判断到底停没停。
 */
async function stopRun(): Promise<void> {
  const runId =
    activeRunId.value ??
    run.instances.find(
      (item) =>
        item.projectId === store.project?.id &&
        !item.isTest &&
        (item.status === 'running' || item.status === 'queued' || item.status === 'paused')
    )?.runId
  if (!runId || stopping.value) return
  stopping.value = true
  try {
    const ok = await run.stop(runId)
    settleStopped(runId)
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

/**
 * 推进排期（原「正式运行」，M1「开始」的手动入口）。
 *
 * 用户定案：这个按钮**不发起运行**，只把项目推入排期（点亮 scheduleArmed），
 * 由调度器按 cron 到点触发 —— 点完实例进入「运行中/排期中」状态，不立刻跑一轮。
 * 想马上跑一轮正式运行走「测试运行」旁的其它入口（运行面板「立即运行」等）。
 *
 * 门槛与调度器 isSchedulable 同口径：已发布 + 定时触发 + 有 cron 表达式。
 * 发布/保存会把画布退回草稿（快照与画布不一致），此时点亮排期也只是挂起，
 * 所以先判草稿再点亮，避免用户以为「点了却没生效」。
 */
async function armScheduleRun(): Promise<void> {
  if (pushing.value) return
  if (store.status !== 'published') {
    ui.toast(t('project.view.toasts.notPublished'), 'warning', t('project.view.toasts.notPublishedDetail'))
    return
  }
  if (store.project?.triggerType !== 'cron' || !store.project?.cronExpr?.trim()) {
    ui.toast(t('project.view.toasts.scheduleNeedsCron'), 'warning', t('project.view.toasts.scheduleNeedsCronDetail'))
    return
  }
  await store.save()
  await store.refreshValidation()
  if (store.errorCount > 0) {
    const first = store.issues.find((issue) => issue.level === 'error')
    ui.toast(t('project.view.toasts.validationFailed'), 'warning', first?.message ?? t('project.view.toasts.validationDetail'))
    return
  }
  // 保存这次改动会把已发布项目退回草稿：排期在草稿态不会触发，先让用户重新发布
  if (store.status !== 'published') {
    ui.toast(t('project.view.toasts.revertedDraft'), 'warning', t('project.view.toasts.revertedDraftDetail'))
    return
  }
  // 已点亮：不重复写库，如实告知当前排期状态即可
  if (isProjectScheduled(store.project)) {
    ui.toast(t('project.view.toasts.scheduleAlready'), 'neutral', t('project.view.toasts.scheduleAlreadyDetail'))
    return
  }

  pushing.value = true
  try {
    store.project = await api.project.armSchedule(projectId.value, true)
    ui.toast(t('project.view.toasts.scheduleArmed'), 'success', t('project.view.toasts.scheduleArmedDetail'))
  } catch (error) {
    ui.toast(t('project.view.toasts.scheduleArmFailed'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    pushing.value = false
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
function runFromNode(nodeKey: string, loopItem?: LoopItemSelection): Promise<NodeRunResult> {
  selectedKey.value = nodeKey
  return testRun(false, nodeKey, loopItem)
}

provide(nodeRunKey, runFromNode)

/* ---------------- 循环体编辑 ----------------
 *
 * 循环节点的铅笔按钮 / 检查器入口进入内部子画布：
 * 覆盖层里自带工作流库、子画布与上游数据预览，返回后编排画布状态保持不变。
 */
const bodyEditingKey = ref<string | null>(null)
function openBodyEditor(nodeKey: string): void {
  bodyEditingKey.value = nodeKey
}
function closeBodyEditor(): void {
  bodyEditingKey.value = null
}
provide('project:open-body', openBodyEditor)

/* 节点卡上的铅笔：不必先选中再跑右栏，卡片悬浮就能进工作流编辑页。
 * 带上项目上下文，编辑器里才会出现「上游节点输出」面板。 */
function openWorkflowFromNode(nodeKey: string): void {
  const node = store.project?.canvas.nodes.find((item) => item.nodeKey === nodeKey)
  if (!node) return
  if (node.kind === 'project' && node.projectId) {
    void router.push(`/project/${node.projectId}`)
    return
  }
  if (node.kind === 'workflow' && node.workflowId) {
    void router.push({
      path: `/workflow/${node.workflowId}`,
      query: { project: store.project?.id ?? '', node: nodeKey }
    })
  }
}
provide('project:edit-node', openWorkflowFromNode)

/* ---------------- 导出 ----------------
 *
 * JSON = 全量保真（含工作流与发布快照，导入即完整重建）；
 * Markdown = 人读文档 + 内嵌数据块（纯文档没有数据块时也能按步骤骨架导入）。
 */
const exportOpen = ref(false)
const exportFormat = ref<'json' | 'md'>('json')
const exporting = ref(false)

async function runExport(): Promise<void> {
  exporting.value = true
  try {
    const saved = await api.project.export(projectId.value, exportFormat.value)
    if (saved) {
      ui.toast(
        t('project.view.toasts.exported', { format: exportFormat.value.toUpperCase() }),
        'success',
        saved.path
      )
    }
    exportOpen.value = false
  } catch (error) {
    ui.toast(t('project.view.toasts.exportFailed'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    exporting.value = false
  }
}
</script>

<template>
  <UiLoading v-if="loading" :text="t('project.view.loading')" />

  <UiEmpty v-else-if="notFound" icon="folder" :title="t('project.view.notFoundTitle')"
    :description="t('project.view.notFoundDesc')">
    <UiButton variant="primary" icon="grid-2" @click="router.push('/workspace')">
      {{ t('project.view.backToWorkspace') }}
    </UiButton>
  </UiEmpty>

  <div v-else class="flex flex-1 min-h-0 flex-col">
    <!-- 改动未生效横幅：定时排期仍点亮但画布已退回草稿——旧编排继续按计划跑，改动要重新发布才生效 -->
    <div v-if="store.status === 'draft' && store.project?.scheduleArmed"
      class="flex flex-none items-center gap-[var(--pad-panel-sm)] border-b border-hairline bg-[var(--state-warning-tint)] px-[var(--pad-page)] py-[8px] text-[12px] text-[var(--state-warning-text)]">
      <UiIcon name="exclamation-triangle" />
      <span class="min-w-0 flex-1">{{ t('project.view.draftArmedBanner') }}</span>
      <UiButton variant="secondary" size="sm" :disabled="!store.canPublish || running" :loading="store.publishing"
        @click="publish">
        {{ t('project.view.republish') }}
      </UiButton>
    </div>
    <ContextBar :title="store.project?.name ?? t('project.view.title')" compact :breadcrumb="[
      { label: t('editor.common.breadcrumbWorkspace'), to: '/workspace', icon: 'home', iconOnly: true },
      { label: t('project.view.title') }
    ]">
      <div class="flex items-center gap-[8px]">
        <UiBadge size="md" :tone="store.status === 'published' ? 'inverse' : 'muted'"
          :title="t(`project.view.statusHint.${store.status === 'published' ? 'published' : 'draft'}`)">
          {{ statusLabel }}
        </UiBadge>
        <UiButton
          v-if="store.errorCount"
          variant="bare"
          class="inline-flex h-[25px] cursor-pointer items-center gap-[4px] whitespace-nowrap rounded-full bg-[var(--state-danger-tint)] px-[8px] text-[11px] font-600 text-[var(--state-danger-text)]"
          :title="issueSummary(store.issues)"
          @click="outputOpen = false"
        >
          <UiIcon name="times-circle" />
          {{ t('project.view.errorCount', { count: store.errorCount }) }}
        </UiButton>
        <span
          v-else-if="store.warningCount"
          class="inline-flex h-[25px] items-center gap-[4px] whitespace-nowrap rounded-full bg-[var(--state-warning-tint)] px-[8px] text-[11px] font-600 text-[var(--state-warning-text)]"
          :title="issueSummary(store.issues)"
        >
          <UiIcon name="exclamation-triangle" />
          {{ t('project.view.warningCount', { count: store.warningCount }) }}
        </span>
        <span
          v-else
          class="inline-flex h-[25px] items-center gap-[4px] whitespace-nowrap rounded-full bg-subtle px-[8px] text-[11px] font-600 text-3"
        >
          <UiIcon name="check-circle" />
          {{ t('project.view.validOk') }}
        </span>
        <span
          v-if="store.project?.nextRunAt"
          class="inline-flex h-[20px] items-center gap-[4px] whitespace-nowrap rounded-full bg-subtle px-[8px] text-[11px] tabular text-2"
          :title="t('project.view.nextRunTitle', { time: formatTime(store.project.nextRunAt) })"
        >
          <UiIcon name="calendar-clock" />
          {{ t('project.view.nextRunShort', { time: formatTime(store.project.nextRunAt).slice(5, 16) }) }}
        </span>
        <span v-if="store.dirty" class="text-[11px] text-3">{{ t('editor.common.unsaved') }}</span>
        <span v-else class="font-[var(--font-mono)] text-[11px] text-3">{{ t('editor.common.saved', { time: formatRelative(store.lastSavedAt) })
          }}</span>
      </div>

      <template #actions>
        <UiIconButton icon="download" size="sm" :disabled="running"
          :title="running ? t('project.view.runLockTitle') : t('project.view.exportTitle')" @click="exportOpen = true" />
        <UiIconButton icon="sidebar" size="sm" :disabled="running"
          :title="running ? t('project.view.runLockTitle') : t('project.view.palette')" @click="paletteOpen = !paletteOpen" />
        <UiIconButton :icon="outputOpen ? 'angle-double-down' : 'angle-double-up'" size="sm"
          :title="t('project.view.outputPanel')" @click="outputOpen = !outputOpen" />
        <UiButton variant="secondary" size="sm" icon="box" :disabled="!store.canPublish || running" :loading="store.publishing"
          :title="running
              ? t('project.view.runLockTitle')
              : store.canPublish
                ? (store.status === 'published' ? t('project.view.republishTitle') : t('project.view.publishTitle'))
                : t('project.view.publishDisabled')
            " @click="publish">
          {{ store.status === 'published' ? t('project.view.republish') : t('editor.common.publish') }}
        </UiButton>
        <!-- 推进排期：只把项目推进调度队列（点亮 schedule_armed），到点由 cron 触发；
             不发起立即执行（想立刻跑一轮走运行面板「立即运行」） -->
        <UiButton variant="secondary" size="sm" icon="calendar-clock" :disabled="store.status !== 'published' || running"
          :loading="pushing"
          :title="running
              ? t('project.view.runLockTitle')
              : store.status !== 'published'
                ? t('project.view.formalDisabled')
                : t('project.view.formalTitle')
            " @click="armScheduleRun">
          {{ t('project.view.formalRun') }}
        </UiButton>
        <div
          class="mr-[var(--pad-chip)] inline-flex select-none items-center gap-[var(--pad-chip)] whitespace-nowrap text-[11px] text-2"
          :class="running && 'opacity-50'"
          :title="t('editor.common.browserWindowHint')"
        >
          <UiToggle :model-value="!runHeadless" :disabled="running" @update:model-value="runHeadless = !$event" />
          <span>{{ t('editor.common.browserWindow') }}</span>
        </div>
        <UiButton variant="primary" size="sm" :icon="running ? 'stop' : 'play'" :loading="stopping"
          :disabled="stopping" :title="running ? t('editor.common.stopRunHint') : undefined"
          @click="running ? stopRun() : testRun()">
          {{ running ? (stopping ? t('editor.common.stopping') : t('editor.common.stopRun')) : t('editor.common.testRun') }}
        </UiButton>
      </template>
    </ContextBar>

    <div class="relative flex flex-1 min-h-0">
      <!-- 运行锁：覆盖画布/检查器/输出面板，运行结束前阻止编辑与再次运行 -->
      <div v-if="running" class="absolute inset-0 z-50 flex items-center justify-center bg-[var(--surface-scrim)] backdrop-blur-[2px]"
        role="status" aria-live="polite">
        <div class="flex w-[340px] flex-col items-center gap-[var(--pad-panel-sm)] rounded-[var(--r-card)] border border-hairline bg-surface px-[24px] py-[22px] text-center">
          <UiIcon name="spinner" class="animate-spin text-[26px] text-1" />
          <p class="m-0 text-[14px] font-600 text-1">{{ t('project.view.runLockTitle') }}</p>
          <p class="m-0 text-[11px] leading-[1.6] text-3">{{ t('project.view.runLockHint') }}</p>
          <p v-if="activeRunId && run.currentNodes[activeRunId]" class="m-0 text-[11px] text-2">
            {{ t('project.view.runLockNode', { name: run.currentNodes[activeRunId] }) }}
          </p>
          <UiButton variant="danger" size="sm" icon="stop" :loading="stopping" :disabled="stopping"
            @click="stopRun">
            {{ stopping ? t('editor.common.stopping') : t('editor.common.stopRun') }}
          </UiButton>
        </div>
      </div>
      <!-- 循环体编辑覆盖层：覆盖画布三列，返回后保持外层视口与选中状态 -->
      <ControlBodyEditor v-if="bodyEditingKey" :for-key="bodyEditingKey" :steps="steps" @close="closeBodyEditor" />
      <!-- 工作流库：PrimeVue v5 Sidebar 左侧停靠栏（组合式 Spacer/Aside/Panel），收起时滑出并让出宽度 -->
      <Sidebar
        v-model:open="paletteOpen"
        side="left"
        :width="'236px'"
        collapsible="offcanvas"
        :overlay="false"
        :dismissable="false"
        class="min-h-0 self-stretch"
      >
        <SidebarSpacer />
        <SidebarAside>
          <SidebarPanel>
            <ProjectPalette
              class="flex-1"
              :workflows="store.workflows"
              :projects="store.projects"
              :current-project-id="store.project?.id"
              @add="addWorkflow"
              @add-project="addProject"
              @create="openCreate"
            />
          </SidebarPanel>
        </SidebarAside>
      </Sidebar>

      <div class="flex flex-1 min-w-0 min-h-0 flex-col">
        <ProjectCanvas ref="canvasRef" :states="store.nodeStates" :statuses="statuses" :errors="errors"
          :branches="branches" :selected-key="selectedKey" :pinned-keys="pinnedKeys" @select="select"
          @remove="removeNode" @undo="undo" @copy="copySelected" @paste="pasteCopied" />

        <template v-if="outputOpen">
          <SplitHandle v-model="outputHeight" orientation="horizontal" :min="150" :max="560" reverse />
          <div class="flex-none min-h-0 border-t border-hairline" :style="{ height: `${outputHeight}px` }">
            <ProjectOutputPanel :steps="steps" :run-id="activeRunId" :run-status="runStatus" :duration-ms="runDuration"
              :error="runError" @select="select" />
          </div>
        </template>
      </div>

      <SplitHandle v-model="inspectorWidth" :min="280" :max="520" reverse />

      <ProjectInspector :style="{ width: `${inspectorWidth}px` }" :selected-key="selectedKey" :steps="steps"
        :statuses="statuses" :run-id="activeRunId" @select="select" @open-body="openBodyEditor"
        @remove="removeNode" />
    </div>

    <!-- 移除工作流节点确认：可选连工作流本体（含 AI 卡片）一起删；取消=仅移除节点 -->
    <ConfirmDialog :open="!!pendingRemove" danger :busy="removeBusy"
      :title="t('project.inspector.removeWorkflowTitle')"
      :description="t('project.inspector.removeWorkflowDesc', { name: pendingRemove?.name ?? '' })"
      :confirm-text="t('project.inspector.removeWorkflowConfirm')"
      :cancel-text="t('project.inspector.removeWorkflowCancel')"
      @cancel="cancelWorkflowRemove" @confirm="confirmWorkflowRemove" />

    <!-- 新增画布节点：工作流选类型创建后入画布；控制流直接入画布（不必绕道空间面板） -->
    <UiDialog :open="createOpen" :title="t('project.view.createTitle')" :description="t('project.view.createDesc')"
      @close="createOpen = false">
      <div class="flex flex-col gap-[16px]">
        <UiField :label="t('datasource.form.type')" required>
          <div class="flex flex-col gap-[var(--pad-panel-sm)]">
            <div>
              <p class="mb-[var(--pad-chip)] mt-0 text-[11px] font-600 text-3">{{ t('project.view.groupWorkflow') }}</p>
              <div class="grid grid-cols-3 gap-[8px]">
                <UiButton
                  v-for="(meta, key) in TYPE_META"
                  :key="key"
                  variant="bare"
                  class="flex cursor-pointer flex-col items-start gap-[4px] border border-hairline rounded-[var(--r-card)] bg-surface p-[var(--pad-panel-sm)] text-left transition-colors duration-[var(--t-fast)] hover:border-[var(--text-tertiary)]"
                  :class="createEntry === key && '!border-[var(--surface-inverse)] text-1 [box-shadow:0_0_0_1px_var(--surface-inverse)]'"
                  @click="createEntry = key as WorkflowType"
                >
                  <UiIcon :name="meta.icon" class="text-[var(--icon-lg)]" />
                  <span class="text-[11px] font-600">{{ meta.label }}</span>
                  <span class="text-[11px] leading-[1.4] opacity-[0.65]">{{ meta.hint }}</span>
                </UiButton>
              </div>
            </div>
            <div>
              <p class="mb-[var(--pad-chip)] mt-0 flex items-center gap-[4px] text-[11px] font-600 text-3">
                <UiIcon name="list-tree" />
                {{ t('project.view.groupControl') }}
              </p>
              <div class="grid grid-cols-2 gap-[8px]">
                <UiButton
                  v-for="(meta, key) in CONTROL_META"
                  :key="key"
                  variant="bare"
                  class="flex cursor-pointer flex-col items-start gap-[4px] border border-hairline rounded-[var(--r-card)] bg-surface p-[var(--pad-panel-sm)] text-left transition-colors duration-[var(--t-fast)] hover:border-[var(--text-tertiary)]"
                  :class="createEntry === `control:${key}` && '!border-[var(--surface-inverse)] text-1 [box-shadow:0_0_0_1px_var(--surface-inverse)]'"
                  @click="createEntry = `control:${key}`"
                >
                  <UiIcon :name="meta.icon" class="text-[var(--icon-lg)]" />
                  <span class="text-[11px] font-600">{{ meta.label }}</span>
                  <span class="text-[11px] leading-[1.4] opacity-[0.65]">{{ meta.hint }}</span>
                </UiButton>
              </div>
            </div>
          </div>
        </UiField>

        <UiField :label="t('datasource.form.name')" :required="!isControlEntry" :hint="isControlEntry ? t('project.view.controlNameHint') : undefined">
          <UiInput v-model="createForm.name" block
            :placeholder="isControlEntry ? t('project.view.controlNamePlaceholder') : t('project.view.createNamePlaceholder')"
            @enter="submitCreate" />
        </UiField>

        <UiField v-if="!isControlEntry" :label="t('project.inspector.descLabel')" :hint="t('project.view.descHint')">
          <UiInput v-model="createForm.description" block :placeholder="t('project.view.descPlaceholder')" />
        </UiField>
      </div>

      <template #footer>
        <UiButton variant="secondary" @click="createOpen = false">{{ t('common.cancel') }}</UiButton>
        <UiButton variant="primary" :loading="creating" @click="submitCreate">
          {{ isControlEntry ? t('project.view.addToCanvas') : t('project.view.createAndAdd') }}
        </UiButton>
      </template>
    </UiDialog>

    <UiDialog :open="exportOpen" :title="t('project.view.exportTitle')"
      :description="t('project.view.exportDesc')" :width="480" @close="exportOpen = false">
      <div class="grid gap-[var(--pad-panel-sm)]">
        <UiField :label="t('project.view.exportFormat')">
          <div class="grid grid-cols-2 gap-[8px]">
            <UiButton :variant="exportFormat === 'json' ? 'primary' : 'secondary'" icon="code"
              class="!justify-start" @click="exportFormat = 'json'">
              JSON
              <span class="ml-[4px] text-[11px] font-400 opacity-[0.7]">{{ t('project.view.exportJsonHint') }}</span>
            </UiButton>
            <UiButton :variant="exportFormat === 'md' ? 'primary' : 'secondary'" icon="file"
              class="!justify-start" @click="exportFormat = 'md'">
              Markdown
              <span class="ml-[4px] text-[11px] font-400 opacity-[0.7]">{{ t('project.view.exportMdHint') }}</span>
            </UiButton>
          </div>
        </UiField>
        <p class="text-[11px] leading-[1.5] text-3">{{ t('project.view.exportNote') }}</p>
      </div>
      <template #footer>
        <UiButton variant="secondary" @click="exportOpen = false">{{ t('common.cancel') }}</UiButton>
        <UiButton variant="primary" :loading="exporting" @click="runExport">
          {{ t('project.view.exportGo') }}
        </UiButton>
      </template>
    </UiDialog>
  </div>
</template>
