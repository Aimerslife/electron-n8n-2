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
import UiChip from '@/ui/UiChip.vue'
import UiInput from '@/ui/UiInput.vue'
import UiBadge from '@/ui/UiBadge.vue'
import UiSegmented from '@/ui/UiSegmented.vue'
import UiStatusDot from '@/ui/UiStatusDot.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiEmpty from '@/ui/UiEmpty.vue'
import UiDialog from '@/ui/UiDialog.vue'
import UiIcon from '@/ui/UiIcon.vue'
import { useRunStore } from '@/stores/run'
import { useWorkflowStore } from '@/stores/workflow'
import { useUiStore } from '@/stores/ui'
import { api } from '@/lib/api'
import { deepClone } from '@/lib/clone'
import { formatDuration, formatRelative } from '@/lib/format'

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
      sourceHandle: 'result',
      target: created.id,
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

async function testRun(): Promise<void> {
  inputError.value = ''
  let parsedInput: unknown = null
  if (sampleInput.value.trim()) {
    try {
      parsedInput = JSON.parse(sampleInput.value)
    } catch (error) {
      inputError.value = '样例输入不是合法 JSON'
      panelTab.value = 'input'
      return
    }
  }

  await save()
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
      input: parsedInput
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
</script>

<template>
  <div class="page">
    <ContextBar
      :title="name"
      :breadcrumb="[{ label: backProjectId ? '编排项目' : '空间面板', to: backTo }, { label: '数据加工流' }]"
      compact
      back
      @back="router.push(backTo)"
    >
      <template #title-actions>
        <UiIconButton icon="pencil" size="sm" title="重命名" @click="renameOpen = true" />
      </template>

      <div class="bar-meta">
        <UiChip size="sm" icon="code">数据加工流</UiChip>
        <span v-if="dirty" class="save-state">未保存的修改…</span>
        <span v-else class="save-state mono">已保存 {{ formatRelative(lastSavedAt) }}</span>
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

    <div class="body">
      <!-- 流程节点条 -->
      <div class="nodes-bar hairline-b">
        <span class="section-label">流程</span>
        <button
          v-for="(node, index) in graph.nodes"
          :key="node.id"
          class="node-pill"
          :class="{ active: node.id === activeNodeId, [`st-${nodeStatuses[node.id] ?? 'pending'}`]: true }"
          @click="activeNodeId = node.id"
        >
          <span class="node-index mono">{{ index + 1 }}</span>
          <span class="node-name">{{ node.name }}</span>
          <UiStatusDot v-if="activeRunId" :status="nodeStatuses[node.id] ?? 'pending'" :size="6" />
        </button>
        <UiIconButton icon="plus" size="sm" title="追加加工节点" @click="addNode" />
        <span class="spacer" />
        <UiIconButton
          v-if="graph.nodes.length > 1 && activeNode"
          icon="trash"
          size="sm"
          title="删除当前节点"
          @click="removeNode(activeNode.id)"
        />
      </div>

      <!-- 编辑区 -->
      <div class="editor-row">
        <div class="editor-col">
          <div class="editor-head">
            <span class="node-title">{{ activeNode?.name ?? '未选择节点' }}</span>
            <span class="section-label">input 为上游数据，return 的值传给下一步</span>
          </div>
          <div
            class="editor-host"
            @dragover.capture="onCodeDragOver"
            @drop.capture="onCodeDrop"
          >
            <MonacoEditor
              v-if="activeNode"
              ref="codeEditor"
              v-model="code"
              language="javascript"
              :minimap="false"
            />
            <UiEmpty v-else compact icon="code" title="没有可编辑的节点" />
          </div>
          <!-- 脚本里的 input.x 引用：下方小字显示该变量的类型与实际数据，可复制 -->
          <ExprRefPreview
            bare
            :value="code"
            :workflow-id="workflow.id"
            :project-id="backProjectId ?? undefined"
            :node-key="nodeCtxKey ?? undefined"
          />
          <div class="editor-foot">
            <label class="inline-field">
              <span class="section-label">超时 (ms)</span>
              <UiInput
                size="sm"
                type="number"
                :model-value="timeoutMs"
                style="width: 110px"
                @update:model-value="timeoutMs = Number($event)"
              />
            </label>
            <span class="spacer" />
            <span class="section-label">
              {{ graph.nodes.length }} 节点 · {{ graph.edges.length }} 连线
            </span>
          </div>
        </div>

        <SplitHandle v-model="panelWidth" :min="300" :max="620" reverse />

        <!-- 右面板 -->
        <aside class="panel" :style="{ width: `${panelWidth}px` }">
          <div class="panel-head">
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

          <div class="panel-body scroll-area">
            <!-- 输入 -->
            <div v-if="panelTab === 'input'" class="pane">
              <p class="pane-hint">
                单测数据会作为脚本里的 <code>input</code> 变量注入，非法 JSON 会拒绝运行。
              </p>
              <UiInput v-model="sampleInput" multiline :rows="12" mono block />
              <p v-if="inputError" class="pane-error">{{ inputError }}</p>
            </div>

            <!-- 输出 -->
            <div v-else-if="panelTab === 'output'" class="pane">
              <div class="result-head">
                <UiBadge size="sm" :tone="RUN_TONE[runStatus]">
                  <UiStatusDot :status="runStatus" :size="6" />
                  {{ RUN_LABEL[runStatus] }}
                </UiBadge>
                <span v-if="runDuration !== null" class="mono t3">{{ formatDuration(runDuration) }}</span>
              </div>

              <div v-if="runError" class="error-block">
                <UiIcon name="times-circle" />
                <pre class="mono">{{ runError }}</pre>
              </div>

              <pre v-if="resultValue !== null" class="json mono">{{ JSON.stringify(resultValue, null, 2) }}</pre>

              <UiEmpty
                v-else-if="runStatus === 'idle'"
                compact
                icon="play"
                title="点击右上角「测试运行」"
                description="运行结果、控制台输出与错误堆栈都会出现在这个面板。"
              />
            </div>

            <!-- 日志 -->
            <div v-else class="pane">
              <div v-if="consoleLines.length" class="console mono">
                <div v-for="(line, index) in consoleLines" :key="index" class="console-line" :class="line.level">
                  <span class="console-ts">{{ line.ts.slice(11, 19) }}</span>
                  <span class="console-msg">{{ line.message }}</span>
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
      <div class="source-host">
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
  flex-direction: column;
  flex: 1;
  min-height: 0;
}

.nodes-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: none;
  height: 44px;
  padding: 0 12px;
  background: var(--surface-panel);
}

.spacer {
  flex: 1;
}

.node-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 24px;
  padding: 0 8px;
  border: 1px solid var(--border-default);
  border-radius: var(--r-chip);
  background: var(--surface-panel);
  color: var(--text-secondary);
  font-family: inherit;
  font-size: 11px;
  cursor: pointer;
  transition: background var(--t-fast) var(--ease), border-color var(--t-fast) var(--ease),
    color var(--t-fast) var(--ease);
}

.node-pill:hover {
  border-color: var(--text-tertiary);
  color: var(--text-primary);
}

.node-pill.active {
  background: var(--surface-inverse);
  border-color: transparent;
  color: var(--text-inverse);
}

.node-pill.st-running {
  border-color: var(--state-running);
}
.node-pill.st-success {
  border-color: var(--state-success);
}
.node-pill.st-failed {
  border-color: var(--state-danger);
}

.node-index {
  font-size: 10px;
  opacity: 0.6;
}

.editor-row {
  display: flex;
  flex: 1;
  min-height: 0;
}

.editor-col {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
}

.editor-head,
.editor-foot {
  display: flex;
  align-items: center;
  gap: 10px;
  flex: none;
  height: 32px;
  padding: 0 12px;
  background: var(--surface-panel);
}

.editor-head {
  border-bottom: 1px solid var(--border-subtle);
}

.editor-foot {
  border-top: 1px solid var(--border-default);
}

.node-title {
  font-size: 11px;
  font-weight: 500;
  color: var(--text-primary);
}

.editor-host {
  flex: 1;
  min-height: 0;
}

.inline-field {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.panel {
  display: flex;
  flex-direction: column;
  flex: none;
  min-width: 0;
  border-left: 1px solid var(--border-default);
  background: var(--surface-panel);
}

.panel-head {
  display: flex;
  align-items: center;
  flex: none;
  height: 40px;
  padding: 0 10px;
  border-bottom: 1px solid var(--border-default);
}

.panel-body {
  flex: 1;
  min-height: 0;
  padding: 12px;
}

.pane {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.pane-hint {
  margin: 0;
  font-size: 11px;
  line-height: 1.6;
  color: var(--text-tertiary);
}

.pane-hint code {
  font-family: var(--font-mono);
  padding: 1px 4px;
  border-radius: 4px;
  background: var(--surface-chip);
  color: var(--text-secondary);
}

.pane-error {
  margin: 0;
  font-size: 11px;
  color: var(--state-danger);
}

.result-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.error-block {
  display: flex;
  gap: 8px;
  padding: 10px;
  border: 1px solid var(--state-danger);
  border-radius: var(--r-card);
  background: var(--state-danger-soft);
  color: var(--text-primary);
  font-size: 11px;
}

.error-block pre {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
  font-size: 11px;
  line-height: 1.6;
}

.json {
  margin: 0;
  padding: 12px;
  border-radius: var(--r-card);
  background: var(--surface-sunken);
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--text-secondary);
  white-space: pre-wrap;
  word-break: break-word;
}

.console {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 11.5px;
  line-height: 1.6;
}

.console-line {
  display: flex;
  gap: 8px;
  padding: 2px 4px;
  border-radius: 4px;
}

.console-line.warn {
  color: var(--state-warning);
  background: var(--state-warning-soft);
}

.console-line.error {
  color: var(--state-danger);
  background: var(--state-danger-soft);
}

.console-ts {
  flex: none;
  color: var(--text-tertiary);
}

.console-msg {
  min-width: 0;
  word-break: break-word;
  color: var(--text-secondary);
}

.console-line.warn .console-msg {
  color: var(--state-warning);
}

.console-line.error .console-msg {
  color: var(--state-danger);
}

.source-host {
  height: 460px;
  border: 1px solid var(--border-default);
  border-radius: var(--r-card);
  overflow: hidden;
}
</style>
