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
import type { Crumb } from '@/ui/breadcrumb'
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

/** 数据源是可选项：下拉里留一条「不使用」，避免必须先建节点才能清空 */
const dataSourceSelectOptions = computed(() => [
  { value: '', label: '不使用数据源' },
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
    ui.toast('保存失败', 'danger', error instanceof Error ? error.message : String(error))
  }
}

onBeforeUnmount(() => window.clearTimeout(saveTimer))

/* ---------------- 节点增删 ---------------- */
/** 上一个节点的输出端口：数据源输出 data，加工节点输出 result */
function sourceHandleOf(node: WorkflowNode): string {
  return node.type === 'datasource.read' ? 'data' : 'result'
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

function addNode(): void {
  const last = graph.value.nodes[graph.value.nodes.length - 1]
  const created = createNodeFromSpec('script.js', nextPosition())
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

/** 数据源读取节点：作为流程起点，把外部数据喂给下游加工节点 */
function addDataSourceNode(): void {
  const created = createNodeFromSpec('datasource.read', { x: 60, y: 60 })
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

watch(
  () => runEvents.value.length,
  () => {
    const events = runEvents.value
    const last = events[events.length - 1]
    if (!last) return
    if (last.type === 'log' && last.message) {
      consoleLines.value.push({
        level: 'log',
        message: last.message,
        ts: last.ts
      })
    }
    if (last.type === 'node:success' && last.payload) {
      const payload = last.payload as Record<string, unknown>
      resultValue.value = payload.result ?? payload
    }
    if (last.type === 'node:failed' && last.message) {
      consoleLines.value.push({ level: 'error', message: last.message, ts: last.ts })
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
      inputError.value = '样例输入不是合法 JSON'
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
    ui.toast(`已发布 v${version.version}`, 'success', '项目引用的是发布快照，草稿修改不影响运行中的项目')
  } catch (error) {
    ui.toast('发布失败', 'danger', error instanceof Error ? error.message : String(error))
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

const RUN_LABEL: Record<RunUiStatus, string> = {
  idle: '尚未运行',
  running: '运行中',
  success: '成功',
  failed: '失败',
  stopped: '已中止'
}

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

/** 面包屑：空间面板 ›（编排项目）› 数据加工流；末级是当前位置，不可点 */
const breadcrumb = computed<Crumb[]>(() => {
  const crumbs: Crumb[] = [
    { label: '空间面板', to: '/workspace', icon: 'home', iconOnly: true }
  ]
  if (backProjectId.value) {
    crumbs.push({ label: '编排项目', to: backTo.value })
  }
  crumbs.push({ label: '数据加工流' })
  return crumbs
})
</script>

<template>
  <div class="flex flex-1 min-h-0 flex-col">
    <ContextBar :title="name" :breadcrumb="breadcrumb" compact>
      <template #title-actions>
        <UiIconButton icon="pencil" size="sm" title="重命名" @click="renameOpen = true" />
      </template>

      <div class="flex items-center gap-[10px]">
        <span v-if="dirty" class="text-[11px] text-3">未保存的修改…</span>
        <span v-else class="font-[var(--font-mono)] text-[11px] text-3">已保存 {{ formatRelative(lastSavedAt) }}</span>
      </div>
      <template #actions>
        <UiIconButton icon="file-edit" title="生成 Playwright 源码" @click="openSource" />
        <UiButton variant="secondary" size="sm" icon="box" :loading="publishing" @click="publish">
          发布
        </UiButton>
        <UiButton variant="primary" size="sm" icon="play" :loading="running" @click="testRun">
          测试运行
        </UiButton>
      </template>
    </ContextBar>

    <div class="flex flex-1 min-h-0 flex-col">
      <!-- 流程节点条 -->
      <div class="flex h-[44px] flex-none items-center gap-[6px] border-b border-hairline bg-surface px-[12px]">
        <span class="section-label">流程</span>
        <UiButton
          v-for="(node, index) in graph.nodes"
          :key="node.id"
          variant="bare"
          class="inline-flex h-[24px] cursor-pointer items-center gap-[6px] rounded-[var(--r-chip)] bg-subtle px-[8px] text-[11px] text-2 transition-colors duration-[var(--t-fast)] hover:bg-[var(--surface-hover)] hover:text-1"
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
        <UiIconButton icon="database" size="sm" title="添加数据源读取" @click="addDataSourceNode" />
        <UiIconButton icon="plus" size="sm" title="追加加工节点" @click="addNode" />
        <span class="flex-1" />
        <UiIconButton
          v-if="graph.nodes.length > 1 && activeNode"
          icon="trash"
          size="sm"
          title="删除当前节点"
          @click="removeNode(activeNode.id)"
        />
      </div>

      <!-- 编辑区 -->
      <div class="flex flex-1 min-h-0">
        <div class="flex flex-1 min-w-0 min-h-0 flex-col">
          <div class="flex h-[32px] flex-none items-center gap-[10px] border-b bg-surface px-[12px] [border-bottom-color:var(--border-subtle)]">
            <span class="text-[11px] font-500 text-1">{{ activeNode?.name ?? '未选择节点' }}</span>
            <span v-if="activeNode?.type === 'datasource.read'" class="section-label">从数据源读取数据，输出到 data 端口喂给下游</span>
            <span v-else class="section-label">input 为上游数据，return 的值传给下一步</span>
          </div>
          <div
            class="flex-1 min-h-0"
            @dragover.capture="onCodeDragOver"
            @drop.capture="onCodeDrop"
          >
            <!-- 数据源读取节点：数据源选择配置 -->
            <div v-if="activeNode?.type === 'datasource.read'" class="flex h-full flex-col gap-[14px] scroll-area p-[16px]">
              <UiField label="数据源" required>
                <UiSelect
                  block
                  :model-value="dataSourceId"
                  :options="dataSourceOptions"
                  placeholder="选择数据源"
                  @update:model-value="dataSourceId = $event"
                />
                <p v-if="!dataSourceOptions.length" class="m-0 mt-[4px] text-[11px] leading-[1.5] text-3">
                  还没有数据源，请先在「数据源」页面创建连接器。
                </p>
              </UiField>
              <UiField label="最多读取行数" hint="0 = 不限制">
                <UiInput
                  type="number"
                  block
                  :model-value="maxRows"
                  @update:model-value="maxRows = Number($event)"
                />
              </UiField>
            </div>
            <!-- JS 加工节点：Monaco 编辑器 -->
            <!-- 脚本编辑用语义配色：关键字/字符串/数字/类型各占一色，长时间写 JS 靠色相分辨结构 -->
            <MonacoEditor
              v-else-if="activeNode"
              ref="codeEditor"
              v-model="code"
              language="javascript"
              syntax="color"
              :minimap="false"
            />
            <UiEmpty v-else compact icon="code" title="没有可编辑的节点" />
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
              <span class="section-label">超时 (ms)</span>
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
              {{ graph.nodes.length }} 节点 · {{ graph.edges.length }} 连线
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
                { value: 'input', label: '样例输入' },
                { value: 'output', label: '运行输出' },
                { value: 'logs', label: '日志', count: consoleLines.length }
              ]"
            />
          </div>

          <div class="flex-1 min-h-0 p-[12px] scroll-area">
            <!-- 输入 -->
            <div v-if="panelTab === 'input'" class="flex flex-col gap-[10px]">
              <p v-if="inputSource === 'upstream'" class="m-0 text-[11px] leading-[1.6] text-3">
                本次测试将使用<b class="text-1">上游节点的真实输出</b>（项目最近一次测试运行的数据）作为
                <code class="rounded-[4px] bg-subtle px-[4px] py-[1px] font-[var(--font-mono)] text-2">input</code>
                注入，下方样例输入不生效。
              </p>
              <p v-else-if="inputSource === 'sample'" class="m-0 text-[11px] leading-[1.6] text-3">
                暂无上游运行数据，测试时使用下方样例输入作为
                <code class="rounded-[4px] bg-subtle px-[4px] py-[1px] font-[var(--font-mono)] text-2">input</code>；
                在项目画布上测试运行一次后，会自动改用上游节点的真实输出。
              </p>
              <p v-else class="m-0 text-[11px] leading-[1.6] text-3">
                单测数据会作为脚本里的 <code class="rounded-[4px] bg-subtle px-[4px] py-[1px] font-[var(--font-mono)] text-2">input</code> 变量注入，非法 JSON 会拒绝运行；有上游运行数据时优先使用上游节点的真实输出。
              </p>
              <UiInput v-model="sampleInput" multiline :rows="12" mono block />
              <p v-if="inputError" class="m-0 text-[11px] text-[var(--state-danger)]">{{ inputError }}</p>
            </div>

            <!-- 输出 -->
            <div v-else-if="panelTab === 'output'" class="flex flex-col gap-[10px]">
              <div class="flex items-center justify-between gap-[8px]">
                <UiBadge size="sm" :tone="RUN_TONE[runStatus]">
                  <UiStatusDot :status="runStatus" :size="6" />
                  {{ RUN_LABEL[runStatus] }}
                </UiBadge>
                <span v-if="runDuration !== null" class="font-[var(--font-mono)] text-3">{{ formatDuration(runDuration) }}</span>
              </div>

              <div v-if="runError" class="flex gap-[8px] border rounded-[var(--r-card)] bg-[var(--state-danger-soft)] p-[10px] text-[11px] text-1 [border-color:var(--state-danger)]">
                <UiIcon name="times-circle" />
                <pre class="m-0 whitespace-pre-wrap break-words font-[var(--font-mono)] text-[11px] leading-[1.6]">{{ runError }}</pre>
              </div>

              <pre v-if="resultValue !== null" class="m-0 whitespace-pre-wrap break-words rounded-[var(--r-card)] bg-[var(--surface-sunken)] p-[12px] font-[var(--font-mono)] text-[11.5px] leading-[1.6] text-2">{{ JSON.stringify(resultValue, null, 2) }}</pre>

              <UiEmpty
                v-else-if="runStatus === 'idle'"
                compact
                icon="play"
                title="点击右上角「测试运行」"
                description="运行结果、控制台输出与错误堆栈都会出现在这个面板。"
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
                title="没有控制台输出"
                description="脚本中的 console.log / warn / error 会在这里按级别展示。"
              />
            </div>
          </div>
        </aside>
      </div>
    </div>

    <UiDialog
      :open="sourceOpen"
      title="生成的 Playwright 源码"
      description="只读参考：把节点图翻译为可运行的 TypeScript 脚本。"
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
          @click="api.clipboard.writeText(sourceCode); ui.toast('已复制到剪贴板', 'success')"
        >
          复制全文
        </UiButton>
      </template>
    </UiDialog>

    <RenameWorkflowDialog
      :open="renameOpen"
      :workflow="workflow"
      @update:open="renameOpen = $event"
      @renamed="name = $event"
    />
  </div>
</template>
