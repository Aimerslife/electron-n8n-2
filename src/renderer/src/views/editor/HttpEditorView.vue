<script setup lang="ts">
/**
 * M5 数据请求流编辑器（类 Postman）。
 *
 * 三块面板：请求定义（左）→ 响应查看（右上）→ 输出映射（右下）。
 *
 * 「发送」= 真正的测试运行：先落库草稿，再让引擎按同一套执行器跑一次。
 * 这样编辑器里看到的响应，与正式运行时的响应来自同一条代码路径 —— 不会出现
 * 「预览用一个实现、运行时用另一个实现」的经典漂移。
 * 响应体从 run 记录的 context.nodeOutputs 取（未截断），而不是从事件流取
 * （事件里的 payload 为了不撑爆 IPC/DB 会被截到 2000 字符）。
 */
import { JSONPath } from 'jsonpath-plus'
import type { PortDef, Workflow, WorkflowGraph } from '@shared/types'
import type { LogDetailResult } from '@shared/api'
import {
  DEFAULT_HTTP_CONFIG,
  HTTP_BODY_TYPE_LABEL,
  HTTP_METHODS,
  effectiveRows,
  readHttpConfig,
  type HttpBodyType,
  type HttpRequestConfig,
  type KvRow,
  type OutputMapping
} from '@shared/http-config'
import { createNodeFromSpec, getNodeSpec } from '@shared/node-spec'
import {
  ENV_LABEL,
  ENV_NAMES,
  activeEnvVars,
  createDefaultEnvironment,
  type EnvName,
  type WorkflowEnvironment
} from '@shared/env'
import ContextBar from '@/components/shell/ContextBar.vue'
import RenameWorkflowDialog from '@/components/workflow/RenameWorkflowDialog.vue'
import KeyValueEditor from '@/components/http/KeyValueEditor.vue'
import ExprRefPreview from '@/components/editor/ExprRefPreview.vue'
import JsonTree from '@/components/common/JsonTree.vue'
import UiBadge from '@/ui/UiBadge.vue'
import UiIcon from '@/ui/UiIcon.vue'
import UiInlineError from '@/ui/UiInlineError.vue'
import UiButton from '@/ui/UiButton.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiChip from '@/ui/UiChip.vue'
import UiEmpty from '@/ui/UiEmpty.vue'
import UiField from '@/ui/UiField.vue'
import UiInput from '@/ui/UiInput.vue'
import UiPanel from '@/ui/UiPanel.vue'
import UiSegmented from '@/ui/UiSegmented.vue'
import UiSelect from '@/ui/UiSelect.vue'
import UiToggle from '@/ui/UiToggle.vue'
import type { SegmentItem } from '@/ui/types'
import { useWorkflowStore } from '@/stores/workflow'
import { useRunStore } from '@/stores/run'
import { useUiStore } from '@/stores/ui'
import { api } from '@/lib/api'
import { deepClone } from '@/lib/clone'
import { formatDuration } from '@/lib/format'
import { findWorkflowContext, loadInputPort } from '@/lib/upstream-refs'
import { hasJsonPathDrag, readJsonPathDrag, suggestOutputKey } from '@/lib/jsonpath-drop'

const props = defineProps<{ workflow: Workflow }>()

const router = useRouter()
const route = useRoute()
const store = useWorkflowStore()
const run = useRunStore()
const ui = useUiStore()

const NODE_TYPE = 'http.request'
const spec = getNodeSpec(NODE_TYPE)

interface ResponseView {
  status: number
  durationMs: number
  bytes: number
  body: unknown
  raw: string
  headers: Record<string, string | string[]>
  cookies: Array<Record<string, string>>
  error?: string
}

const config = reactive<HttpRequestConfig>(deepClone(DEFAULT_HTTP_CONFIG))
const nodeId = ref('')
// 标题走本地状态：重命名后立即刷新，不等父容器重载工作流
const title = ref(props.workflow.name)
const renameOpen = ref(false)
const dirty = ref(false)
const saving = ref(false)
const sending = ref(false)
// 用 string 而不是字面量联合：UiSegmented 的 v-model 契约是 string，
// 用联合类型会反过来把「组件契约」变成「视图的私有约束」，得不偿失
const requestTab = ref('query')
/* M5 P1：环境变量（dev / staging / prod），与请求草稿分开保存 */
const environment = ref<WorkflowEnvironment>(
  deepClone(props.workflow.environment ?? createDefaultEnvironment())
)
const responseTab = ref('pretty')
const response = ref<ResponseView | null>(null)
const lastRunId = ref<string | null>(null)
/** 正在把响应树的字段拖到输出映射上：给落点一个可见的高亮 */
const mappingDropActive = ref(false)
/** 输出映射滚动容器：拖拽新建后把新行滚进视野 */
const mapBodyEl = ref<HTMLElement | null>(null)

/* ---------------------------------------------------------------- */
/* 载入与持久化                                                       */
/* ---------------------------------------------------------------- */

function init(): void {
  const graph = deepClone(props.workflow.draft) as WorkflowGraph
  let node = graph.nodes.find((item) => item.type === NODE_TYPE)
  let created = false

  if (!node && spec) {
    // 理论上创建 http 工作流时就已经铺好一个请求节点；这里兜住手工改过 JSON 的情况
    node = createNodeFromSpec(NODE_TYPE, { x: 80, y: 80 }) as WorkflowGraph['nodes'][number]
    graph.nodes.push(node)
    created = true
  }
  if (!node) return

  nodeId.value = node.id
  Object.assign(config, readHttpConfig(node.config ?? {}))
  node.config = serialize()
  response.value = null
  dirty.value = false

  if (created) void store.saveGraph(props.workflow.id, graph)
}

/** 只序列化契约里的字段，避免把编辑器内部的临时状态写进草稿 */
function serialize(): Record<string, unknown> {
  return {
    method: config.method,
    url: config.url,
    headers: config.headers.map((row) => ({ ...row })),
    query: config.query.map((row) => ({ ...row })),
    bodyType: config.bodyType,
    body: config.body,
    timeoutMs: config.timeoutMs,
    followRedirect: config.followRedirect,
    proxy: config.proxy,
    failOnError: config.failOnError,
    outputMappings: config.outputMappings.map((mapping) => ({ ...mapping })),
    preRequestScript: config.preRequestScript,
    postResponseScript: config.postResponseScript
  }
}

/** 输出映射要变成真实端口，下游（M6 编排）才能连线消费 */
function buildOutputs(): PortDef[] {
  const ports: PortDef[] = spec ? deepClone(spec.outputs) : []
  const seen = new Set(ports.map((port) => port.key))
  for (const mapping of config.outputMappings) {
    const key = mapping.key.trim()
    if (!key || seen.has(key)) continue
    seen.add(key)
    ports.push({ key, label: mapping.label?.trim() || key, dataType: 'any' })
  }
  return ports
}

async function persist(): Promise<void> {
  if (!nodeId.value) return
  saving.value = true
  try {
    const graph = deepClone(props.workflow.draft) as WorkflowGraph
    const node = graph.nodes.find((item) => item.id === nodeId.value)
    if (!node) return
    node.config = serialize()
    node.outputs = buildOutputs()
    await store.saveGraph(props.workflow.id, graph)
    dirty.value = false
  } finally {
    saving.value = false
  }
}

let saveTimer: number | undefined

watch(
  config,
  () => {
    dirty.value = true
    if (saveTimer) window.clearTimeout(saveTimer)
    saveTimer = window.setTimeout(() => void persist(), 700)
  },
  { deep: true }
)

/* ---------------- 环境变量持久化（与请求草稿解耦） ---------------- */
let envSaveTimer: number | undefined
let envHydrating = false

async function persistEnvironment(): Promise<void> {
  try {
    await api.workflow.update({
      id: props.workflow.id,
      environment: deepClone(environment.value)
    })
  } catch (error) {
    ui.toast(t('editor.http.envSaveFailed'), 'danger', error instanceof Error ? error.message : String(error))
  }
}

watch(
  environment,
  () => {
    if (envHydrating) return
    if (envSaveTimer) window.clearTimeout(envSaveTimer)
    envSaveTimer = window.setTimeout(() => void persistEnvironment(), 600)
  },
  { deep: true }
)

function setActiveEnv(value: string): void {
  if (!ENV_NAMES.includes(value as EnvName)) return
  environment.value.active = value as EnvName
}

onBeforeUnmount(() => {
  if (saveTimer) window.clearTimeout(saveTimer)
  if (envSaveTimer) {
    window.clearTimeout(envSaveTimer)
    void persistEnvironment()
  }
  if (dirty.value) void persist()
})

watch(
  () => props.workflow.id,
  () => {
    init()
    envHydrating = true
    environment.value = deepClone(props.workflow.environment ?? createDefaultEnvironment())
    void nextTick(() => {
      envHydrating = false
    })
  }
)
init()

/* ---------------------------------------------------------------- */
/* 发送（测试运行）                                                    */
/* ---------------------------------------------------------------- */

/** 轮询运行记录直到结束：比订阅事件流更省心，且不会在视图卸载后留下监听器 */
async function waitForRun(runId: string): Promise<LogDetailResult | null> {
  for (let i = 0; i < 240; i += 1) {
    await new Promise((resolve) => window.setTimeout(resolve, 500))
    const detail = await api.log.detail(runId)
    if (detail && detail.record.status !== 'running') return detail
  }
  return null
}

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
  // input 是连线收窄后的端口值；再带上上游完整输出作兜底，
  // 让上游数据面板给出的 {{input.body.data}} 这类完整路径在测试运行时也能解析（与引擎一致）。
  return { hasInput: true, input: result.input, inputFallback: result.fullOutput }
}

async function send(): Promise<void> {
  if (sending.value) return
  sending.value = true
  response.value = null
  try {
    if (saveTimer) {
      window.clearTimeout(saveTimer)
      saveTimer = undefined
    }
    await persist()
    // 环境变量有 600ms 防抖：点「发送」时必须先把最新变量落库，否则测试跑的是旧环境
    if (envSaveTimer) {
      window.clearTimeout(envSaveTimer)
      envSaveTimer = undefined
      await persistEnvironment()
    }

    const testInput = await resolveTestInput()
    const runId = await run.start({
      workflowId: props.workflow.id,
      isTest: true,
      trigger: 'manual',
      ...(testInput.hasInput
        ? { input: testInput.input, inputFallback: testInput.inputFallback }
        : {})
    })
    lastRunId.value = runId

    const detail = await waitForRun(runId)
    if (!detail) {
      ui.toast(t('editor.http.runTimeout'), 'warning', t('editor.http.runTimeoutHint'))
      return
    }

    const outputs = (detail.record.context as { nodeOutputs?: Record<string, Record<string, unknown>> } | null)
      ?.nodeOutputs
    const out = outputs?.[nodeId.value]

    if (!out) {
      response.value = {
        status: 0,
        durationMs: detail.record.durationMs ?? 0,
        bytes: 0,
        body: null,
        raw: '',
        headers: {},
        cookies: [],
        error: detail.record.error?.message ?? t('editor.http.noResult')
      }
      return
    }

    const raw = typeof out.raw === 'string' ? out.raw : ''
    const body = out.body

    response.value = {
      status: Number(out.status ?? 0),
      durationMs: detail.record.durationMs ?? 0,
      bytes: raw.length,
      body,
      raw,
      headers: (out.headers ?? {}) as Record<string, string | string[]>,
      cookies: (out.cookies ?? []) as Array<Record<string, string>>
    }
    responseTab.value = isBranch(body) ? 'pretty' : 'raw'
  } catch (error) {
    ui.toast(t('editor.http.sendFailed'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    sending.value = false
  }
}

async function publish(): Promise<void> {
  try {
    const version = await api.workflow.publish(props.workflow.id)
    ui.toast(t('editor.http.published', { version: version.version }), 'success')
  } catch (error) {
    ui.toast(t('editor.http.publishFailed'), 'danger', error instanceof Error ? error.message : String(error))
  }
}

/* ---------------------------------------------------------------- */
/* 展示辅助                                                           */
/* ---------------------------------------------------------------- */

const methodOptions = HTTP_METHODS.map((method) => ({ value: method, label: method }))

const bodyTypeItems: SegmentItem[] = (['none', 'json', 'form', 'raw', 'binary'] as HttpBodyType[]).map(
  (value) => ({ value, label: HTTP_BODY_TYPE_LABEL[value] })
)

const envOptions = ENV_NAMES.map((name) => ({
  value: name,
  label: `${ENV_LABEL[name]} · ${name}`
}))

/** 当前环境的有效变量数（停用的行不计入） */
const envCount = computed(() => Object.keys(activeEnvVars(environment.value)).length)
const envRows = computed({
  get: () => environment.value.variables[environment.value.active],
  set: (rows) => {
    environment.value.variables[environment.value.active] = rows
  }
})

const requestTabs = computed<SegmentItem[]>(() => {
  const queryCount = effectiveRows(config.query).length
  const headerCount = effectiveRows(config.headers).length
  return [
    { value: 'query', label: t('editor.http.tabs.query'), count: queryCount || undefined },
    { value: 'headers', label: 'Headers', count: headerCount || undefined },
    { value: 'body', label: 'Body' },
    { value: 'env', label: t('editor.http.tabs.env'), count: envCount.value || undefined },
    { value: 'settings', label: t('editor.http.tabs.settings') }
  ]
})

/** 响应页签：语言切换要跟着变，必须用 computed（原来在模块级只求值一次） */
const responseTabs = computed<SegmentItem[]>(() => [
  { value: 'pretty', label: 'Pretty' },
  { value: 'raw', label: t('editor.http.responseTabs.raw') },
  { value: 'headers', label: t('editor.http.responseTabs.headers') }
])

const bodyLabel = computed(() =>
  config.bodyType === 'binary' ? t('editor.http.bodyLabelFile') : t('editor.http.bodyLabel')
)
const bodyHint = computed(() => {
  switch (config.bodyType) {
    case 'json':
      return t('editor.http.bodyHints.json')
    case 'form':
      return t('editor.http.bodyHints.form')
    case 'binary':
      return t('editor.http.bodyHints.binary')
    case 'none':
      return t('editor.http.bodyHints.none')
    default:
      return t('editor.http.bodyHints.raw')
  }
})

function isBranch(value: unknown): boolean {
  return value !== null && typeof value === 'object'
}

const statusTone = computed(() => {
  const status = response.value?.status ?? 0
  if (status >= 200 && status < 300) return 'success'
  if (status >= 300 && status < 400) return 'warning'
  if (status >= 400) return 'danger'
  return 'muted'
})

const statusLabel = computed(() => response.value?.status || '—')

const sizeText = computed(() => {
  const bytes = response.value?.bytes ?? 0
  if (bytes < 1024) return `${bytes} B`
  return `${Math.round(bytes / 1024)} KB`
})

const headerEntries = computed(() =>
  Object.entries(response.value?.headers ?? {}).map(([key, value]) => ({
    key,
    value: Array.isArray(value) ? value.join(', ') : String(value)
  }))
)

/** 输出映射行的即时预览：编辑 JSONPath 时立即从最近一次响应体实时提取，无需重新发送 */
type MappingPreview = {
  state: 'none' | 'empty' | 'hit' | 'miss' | 'invalid'
  text: string
  /** 未截断的完整值（hover 提示用） */
  full: string
}

/** 与引擎 extractMappings（executors/http.ts）完全相同的提取语义：wrap + 单值解包 */
function previewMapping(mapping: OutputMapping): MappingPreview {
  const none: MappingPreview = { state: 'none', text: '', full: '' }
  if (!response.value || response.value.error) return none
  const path = mapping.path.trim()
  if (!path) return { ...none, state: 'empty' }
  try {
    const hits = JSONPath({
      path,
      json: response.value.body as object,
      wrap: true
    }) as unknown[]
    if (!hits.length) return { ...none, state: 'miss' }
    const value = hits.length === 1 ? hits[0] : hits
    const full =
      value === null || value === undefined
        ? 'null'
        : typeof value === 'object'
          ? JSON.stringify(value)
          : String(value)
    return {
      state: 'hit',
      text: full.length > 60 ? `${full.slice(0, 60)}…` : full,
      full
    }
  } catch {
    return { ...none, state: 'invalid' }
  }
}

/** 每行的预览随 path 编辑与响应变化即时重算 */
const mappingPreviews = computed(() =>
  config.outputMappings.map((mapping, index) => ({ mapping, index, preview: previewMapping(mapping) }))
)

/** 请求定义已改未重发时，提示预览基于旧响应，避免误读 */
const previewStale = computed(() => Boolean(response.value) && dirty.value)

function addMapping(): void {
  config.outputMappings.push({ key: '', path: '', label: '' })
}

function removeMapping(index: number): void {
  config.outputMappings.splice(index, 1)
}

/* ---------------------------------------------------------------- */
/* 响应树 → 输出映射：拖拽落点                                        */
/* ---------------------------------------------------------------- */

/**
 * 拖到已有行 = 替换该行的 JSONPath；拖到空白 = 新建一项。
 * 输出名只在为空时自动补，避免覆盖用户手写的名字；重名自动加序号，
 * 否则两个映射会写进同一个输出键（后写覆盖先写）。
 */
function onMapDragOver(event: DragEvent): void {
  if (!hasJsonPathDrag(event.dataTransfer)) return
  // 不 preventDefault 浏览器不会派发 drop
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
  mappingDropActive.value = true
}

function onMapDragLeave(event: DragEvent): void {
  const container = event.currentTarget as HTMLElement | null
  const next = event.relatedTarget as Node | null
  // 在面板内部移动（行 → 行）也会触发 leave，这里只处理真正离开面板
  if (container && next && container.contains(next)) return
  mappingDropActive.value = false
}

function onMapDrop(event: DragEvent): void {
  const payload = readJsonPathDrag(event.dataTransfer)
  mappingDropActive.value = false
  if (!payload) return
  event.preventDefault()

  const row = (event.target as HTMLElement | null)?.closest('.map-row') as HTMLElement | null
  const index = row?.dataset.index === undefined ? -1 : Number(row.dataset.index)
  const existing = index >= 0 ? config.outputMappings[index] : undefined

  if (existing) {
    existing.path = payload.path
    if (!existing.key.trim()) existing.key = uniqueMappingKey(suggestOutputKey(payload.path))
    return
  }

  config.outputMappings.push({
    key: uniqueMappingKey(suggestOutputKey(payload.path)),
    path: payload.path,
    label: ''
  })
  // 映射多到需要滚动时，新行可能落在视野外：拖完必须能立刻看到结果
  void nextTick(() => {
    mapBodyEl.value?.querySelector('.map-row:last-child')?.scrollIntoView({ block: 'nearest' })
  })
}

/** 输出名去重：total / total2 / total3… */
function uniqueMappingKey(base: string): string {
  const used = new Set(
    config.outputMappings.map((mapping) => mapping.key.trim()).filter(Boolean)
  )
  if (!used.has(base)) return base
  let suffix = 2
  while (used.has(`${base}${suffix}`)) suffix += 1
  return `${base}${suffix}`
}

const timeoutText = computed({
  get: () => String(config.timeoutMs),
  set: (value: string) => {
    config.timeoutMs = Number(value.replace(/[^\d]/g, '')) || 0
  }
})

function openLog(): void {
  if (lastRunId.value) void router.push({ path: '/logs', query: { runId: lastRunId.value } })
}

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

/** KV 表格里含 {{input.x}} 的值聚合给引用预览（组件只提取其中的表达式） */
function kvExprText(rows: KvRow[]): string {
  return rows
    .map((row) => row.value)
    .filter((value) => value && value.includes('{{'))
    .join('\n')
}

/** 汇总请求各输入区域中的引用，集中显示在请求面板底部，切换页签不会丢失 */
const variableExprText = computed(() =>
  [
    config.url,
    config.proxy,
    kvExprText(config.query),
    kvExprText(config.headers),
    config.bodyType !== 'none' ? config.body : ''
  ]
    .filter((value) => value && value.includes('{{'))
    .join('\n')
)
import { useI18n } from 'vue-i18n'

const { t } = useI18n()

</script>

<template>
  <div class="page">
    <ContextBar
      :title="title"
      :breadcrumb="[
        {
          label: backProjectId ? t('editor.common.breadcrumbProject') : t('editor.common.breadcrumbWorkspace'),
          to: backTo
        },
        { label: t('editor.http.kind') }
      ]"
      compact
      back
      @back="router.push(backTo)"
    >
      <template #title-actions>
        <UiIconButton
          icon="pencil"
          size="sm"
          :title="t('editor.common.rename')"
          @click="renameOpen = true"
        />
      </template>

      <div class="bar-meta">
        <UiChip size="sm" icon="arrow-right-arrow-left">{{ t('editor.http.kind') }}</UiChip>
        <span class="save-state" :class="{ busy: saving }">
          {{
            saving
              ? t('editor.http.saving')
              : dirty
                ? t('editor.http.unsaved')
                : t('editor.http.saved')
          }}
        </span>
      </div>
      <template #actions>
        <UiButton variant="secondary" size="sm" icon="box" @click="publish">
          {{ t('editor.common.publish') }}
        </UiButton>
        <UiButton
          variant="primary"
          size="sm"
          icon="send"
          :loading="sending"
          @click="send"
        >
          {{ t('editor.http.send') }}
        </UiButton>
      </template>
    </ContextBar>

    <div class="content">
      <!-- 请求定义 -->
      <UiPanel :title="t('editor.http.tabs.query')" flush>
        <template #actions>
          <span v-if="dirty" class="dot-unsaved" title="有未保存的修改" />
        </template>

        <div class="req-body">
          <div class="url-row">
            <UiSelect
              class="method"
              size="sm"
              :model-value="config.method"
              :options="methodOptions"
              @update:model-value="config.method = $event"
            />
            <UiInput
              size="sm"
              block
              mono
              placeholder="https://api.example.com/items"
              :model-value="config.url"
              @update:model-value="config.url = $event"
              @enter="send"
            />
            <UiButton
              variant="primary"
              size="sm"
              icon="bolt"
              :loading="sending"
              @click="send"
            >
              发送
            </UiButton>
          </div>

          <UiSegmented v-model="requestTab" :items="requestTabs" block />

          <div class="tab-body scroll-area">
            <KeyValueEditor
              v-if="requestTab === 'query'"
              v-model="config.query"
              key-placeholder="参数名"
              value-placeholder="参数值"
              empty-hint="没有 Query 参数"
            />


            <KeyValueEditor
              v-else-if="requestTab === 'headers'"
              v-model="config.headers"
              key-placeholder="Header 名"
              value-placeholder="Header 值"
              empty-hint="没有自定义请求头（默认已带 Accept 与 Content-Type）"
            />


            <template v-else-if="requestTab === 'body'">
              <div class="body-pane">
                <UiField label="Body 类型">
                  <UiSegmented v-model="config.bodyType" :items="bodyTypeItems" block />
                </UiField>
                <UiField class="body-field" :label="bodyLabel" :hint="bodyHint">
                  <UiInput
                    v-if="config.bodyType === 'binary'"
                    size="sm"
                    block
                    mono
                    placeholder="D:\\data\\payload.bin"
                    :model-value="config.body"
                    @update:model-value="config.body = $event"
                  />
                  <!-- fill：跟随面板拉伸，rows 只是初始/最小高度 -->
                  <UiInput
                    v-else-if="config.bodyType !== 'none'"
                    v-model="config.body"
                    multiline
                    fill
                    mono
                    :rows="10"
                    block
                    placeholder='{ "key": "value" }'
                  />
                  <p v-if="config.bodyType === 'none'" class="hint-plain">该请求不带请求体。</p>
                </UiField>
              </div>
            </template>

            <template v-else-if="requestTab === 'env'">
              <div class="env-pane">
                <UiField :label="t('editor.http.currentEnv')" :hint="t('editor.http.currentEnvHint')">
                  <UiSelect
                    block
                    :model-value="environment.active"
                    :options="envOptions"
                    @update:model-value="setActiveEnv"
                  />
                </UiField>
                <UiField :label="t('editor.http.envVars')" :hint="t('editor.http.envVarsHint')">
                  <KeyValueEditor
                    v-model="envRows"
                    key-placeholder="变量名，如 API_BASE"
                    value-placeholder="值，如 https://dev.example.com"
                    empty-hint="当前环境还没有变量"
                  />
                </UiField>
                <p class="env-tip">
                  {{ t('editor.http.envTipBefore') }}<code v-pre>{{env.API_BASE}}/items</code>{{ t('editor.http.envTipAfter') }}
                </p>
              </div>
            </template>

            <template v-else>
              <UiField :label="t('editor.http.timeout')" :hint="t('editor.http.timeoutHint')">
                <UiInput
                  size="sm"
                  block
                  type="number"
                  :model-value="timeoutText"
                  @update:model-value="timeoutText = $event"
                />
              </UiField>
              <UiField :label="t('editor.http.proxy')" :hint="t('editor.http.proxyHint')">
                <UiInput
                  size="sm"
                  block
                  mono
                  placeholder="http://127.0.0.1:7890"
                  :model-value="config.proxy"
                  @update:model-value="config.proxy = $event"
                />
              </UiField>
              <div class="switch-row">
                <div class="switch-text">
                  <span class="switch-label">{{ t('editor.http.followRedirect') }}</span>
                  <span class="switch-hint">{{ t('editor.http.followRedirectHint') }}</span>
                </div>
                <UiToggle v-model="config.followRedirect" />
              </div>
              <div class="switch-row">
                <div class="switch-text">
                  <span class="switch-label">{{ t('editor.http.failOnError') }}</span>
                  <span class="switch-hint">{{ t('editor.http.failOnErrorHint') }}</span>
                </div>
                <UiToggle v-model="config.failOnError" />
              </div>

              <UiField :label="t('editor.http.preScript')" :hint="t('editor.http.preScriptHint')">
                <UiInput
                  v-model="config.preRequestScript"
                  multiline
                  :rows="5"
                  mono
                  block
                  placeholder="// 例：input.request.headers['X-Timestamp'] = Date.now()"
                />
              </UiField>

              <UiField :label="t('editor.http.postScript')" :hint="t('editor.http.postScriptHint')">
                <UiInput
                  v-model="config.postResponseScript"
                  multiline
                  :rows="5"
                  mono
                  block
                  placeholder="// 例：return { data: input.response.body.data }"
                />
              </UiField>
            </template>
          </div>

          <div v-if="variableExprText" class="variables-panel">
            <div class="variables-title">{{ t('editor.http.variablesTitle') }}</div>
            <ExprRefPreview
              :value="variableExprText"
              :label="t('editor.http.allFields')"
              :workflow-id="workflow.id"
              :project-id="backProjectId ?? undefined"
              :node-key="nodeCtxKey ?? undefined"
            />
          </div>
        </div>
      </UiPanel>

      <div class="right">
        <!-- 响应 -->
        <UiPanel :title="t('editor.http.responseTitle')" flush>
          <template #actions>
            <template v-if="response">
              <UiBadge :tone="statusTone">{{ statusLabel }}</UiBadge>
              <span class="meta">{{ formatDuration(response.durationMs) }}</span>
              <span class="meta">{{ sizeText }}</span>
              <button v-if="lastRunId" class="link-btn" type="button" @click="openLog">
                {{ t('editor.http.viewLog') }}
              </button>
            </template>
          </template>

          <div class="res-body">
            <UiSegmented v-if="response && !response.error" v-model="responseTab" :items="responseTabs" block />

            <div class="res-content scroll-area">
              <template v-if="sending">
                <div class="centered">
                  <UiIcon name="spinner" class="spin" />
                  <span>{{ t('editor.http.sending') }}</span>
                </div>
              </template>

              <template v-else-if="!response">
                <UiEmpty
                  compact
                  icon="send"
                  :title="t('editor.http.notSentTitle')"
                  :description="t('editor.http.notSentDesc')"
                />
              </template>

              <template v-else-if="response.error">
                <UiInlineError
                  icon="exclamation-triangle"
                  :title="t('editor.http.requestFailed')"
                  :message="response.error"
                />
              </template>

              <template v-else>
                <JsonTree
                  v-if="responseTab === 'pretty' && isBranch(response.body)"
                  :data="response.body"
                  :expand-depth="2"
                  draggable-rows
                />
                <pre v-else-if="responseTab === 'raw' || !isBranch(response.body)" class="raw">{{
                  response.raw
                }}</pre>
                <div v-else class="headers-view">
                  <div v-for="entry in headerEntries" :key="entry.key" class="header-row">
                    <span class="header-key">{{ entry.key }}</span>
                    <span class="header-value">{{ entry.value }}</span>
                  </div>
                  <div v-if="response.cookies.length" class="cookies">
                    <p class="cookies-title">{{ t('editor.http.cookieCount', { count: response.cookies.length }) }}</p>
                    <div v-for="(cookie, index) in response.cookies" :key="index" class="header-row">
                      <span class="header-key">{{ cookie.name }}</span>
                      <span class="header-value">{{ cookie.value }}</span>
                    </div>
                  </div>
                </div>
              </template>
            </div>
          </div>
        </UiPanel>

        <!-- 输出定义 -->
        <UiPanel :title="t('editor.http.mappingTitle')" flush>
          <template #actions>
            <span class="meta">{{ t('editor.http.mappingCount', { count: config.outputMappings.length }) }}</span>
            <UiButton variant="secondary" size="sm" icon="plus" @click="addMapping">
              {{ t('editor.http.addMapping') }}
            </UiButton>
          </template>

          <div
            ref="mapBodyEl"
            class="map-body scroll-area"
            :class="{ dropping: mappingDropActive }"
            @dragover="onMapDragOver"
            @dragleave="onMapDragLeave"
            @drop="onMapDrop"
          >
            <p class="map-hint">
              {{ t('editor.http.mapHint') }}<code>$.data.total</code>{{ t('editor.http.mapSep') }}<code>$.data.items[0].name</code>{{ t('editor.http.mapSep') }}<code>$.data.items[*].id</code>
            </p>
            <p class="map-drop-hint">
              {{ mappingDropActive ? t('editor.http.mapDropActive') : t('editor.http.mapDropHint') }}
            </p>
            <p v-if="previewStale" class="map-stale">
              {{ t('editor.http.mapStale') }}
            </p>

            <div v-if="config.outputMappings.length" class="map-rows">
              <div
                v-for="{ mapping, index, preview } in mappingPreviews"
                :key="index"
                class="map-row"
                :data-index="index"
              >
                <UiInput
                  size="sm"
                  block
                  :placeholder="t('editor.http.mappingKeyPlaceholder')"
                  :model-value="mapping.key"
                  @update:model-value="mapping.key = $event"
                />
                <UiInput
                  size="sm"
                  block
                  mono
                  placeholder="$.data.total"
                  :model-value="mapping.path"
                  @update:model-value="mapping.path = $event"
                />
                <span class="map-value" :class="preview.state">
                  <span
                    v-if="preview.state === 'hit'"
                    class="map-value-text"
                    :title="preview.full"
                  >{{ preview.text }}</span>
                  <UiBadge v-else-if="preview.state === 'miss'" tone="warning" size="sm">
                    {{ t('editor.http.mappingMiss') }}
                  </UiBadge>
                  <UiBadge v-else-if="preview.state === 'invalid'" tone="danger" size="sm">
                    {{ t('editor.http.mappingInvalid') }}
                  </UiBadge>
                  <span v-else-if="preview.state === 'none'" class="map-value-empty">
                    {{ t('editor.http.mappingPreviewPending') }}
                  </span>
                  <span v-else class="map-value-empty">—</span>
                </span>
                <button class="map-del" :title="t('editor.http.deleteMapping')" type="button" @click="removeMapping(index)">
                  <UiIcon name="times" />
                </button>
              </div>
            </div>

            <p v-else class="map-empty">{{ t('editor.http.mapEmpty') }}</p>
          </div>
        </UiPanel>
      </div>
    </div>

    <RenameWorkflowDialog
      :open="renameOpen"
      :workflow="workflow"
      @update:open="renameOpen = $event"
      @renamed="title = $event"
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
  color: var(--text-secondary);
}

.save-state.busy {
  color: var(--state-running-text);
}

.dot-unsaved {
  width: 8px;
  height: 8px;
  border-radius: var(--r-circle);
  background: var(--state-warning);
}

.content {
  display: grid;
  grid-template-columns: minmax(360px, 420px) minmax(0, 1fr);
  gap: var(--gutter-panel);
  flex: 1;
  min-height: 0;
  padding: 16px var(--pad-page) var(--pad-page);
}

.right {
  display: grid;
  grid-template-rows: minmax(0, 1fr) minmax(170px, 240px);
  gap: var(--gutter-panel);
  min-height: 0;
}

.req-body,
.res-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
  height: 100%;
  min-height: 0;
  padding: 12px 14px;
}

.url-row {
  display: grid;
  grid-template-columns: 108px minmax(0, 1fr) auto;
  align-items: center;
  gap: 8px;
}

.env-pane {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.env-tip {
  margin: 0;
  font-size: 11px;
  line-height: 1.6;
  color: var(--text-tertiary);
}

.env-tip code {
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--surface-chip);
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-secondary);
}

.variables-panel {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 9px 10px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--r-inner);
  background: var(--surface-inset);
}

.variables-title {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-secondary);
}

.tab-body,
.res-content {
  flex: 1;
  min-height: 0;
}

/* Body 页签：类型选择固定高，请求体编辑区吃掉剩余高度（跟随面板拉伸） */
.body-pane {
  display: flex;
  flex-direction: column;
  gap: 12px;
  height: 100%;
  min-height: 0;
}

.body-pane .body-field {
  flex: 1;
  min-height: 160px;
}

/* 高度要穿过 UiField 的 .body 才能到达 UiInput（fill 形态） */
.body-field :deep(.body) {
  flex: 1;
  min-height: 0;
}

.hint-plain {
  margin: 0;
  font-size: 11px;
  color: var(--text-tertiary);
}

.switch-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 10px 0;
  border-bottom: 1px solid var(--border-subtle);
}

.switch-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.switch-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--text-body);
}

.switch-hint {
  font-size: 11px;
  color: var(--text-tertiary);
}

.meta {
  font-size: 11px;
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
}

.link-btn {
  border: none;
  background: transparent;
  padding: 0;
  color: var(--text-primary);
  font-family: inherit;
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
}

.link-btn:hover {
  text-decoration: underline;
}

.centered {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  height: 100%;
  font-size: 12px;
  color: var(--text-secondary);
}

.spin {
  animation: spin 0.9s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

.raw {
  margin: 0;
  font-family: var(--font-mono);
  font-size: 11px;
  line-height: 1.65;
  color: var(--text-body);
  white-space: pre-wrap;
  word-break: break-all;
}

.headers-view {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.header-row {
  display: grid;
  grid-template-columns: minmax(120px, 220px) minmax(0, 1fr);
  gap: 12px;
  padding: 5px 0;
  border-bottom: 1px solid var(--border-subtle);
  font-size: 11px;
}

.header-key {
  color: var(--text-secondary);
  word-break: break-all;
}

.header-value {
  font-family: var(--font-mono);
  color: var(--text-body);
  word-break: break-all;
}

.cookies {
  margin-top: 14px;
}

.cookies-title {
  margin: 0 0 6px;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-primary);
}

.map-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  height: 100%;
  min-height: 0;
  padding: 12px 14px;
}

.map-hint {
  margin: 0;
  font-size: 11px;
  line-height: 1.6;
  color: var(--text-secondary);
}

.map-hint code {
  font-family: var(--font-mono);
  font-size: 11px;
  padding: 1px 4px;
  border-radius: var(--r-xs);
  background: var(--surface-chip);
  color: var(--text-body);
}

/* 拖拽说明：默认是操作提示，拖拽中变成落点提示（同一行文字，不新增高度） */
.map-drop-hint {
  margin: -4px 0 0;
  font-size: 11px;
  line-height: 1.5;
  color: var(--text-tertiary);
}

/* 拖拽悬停：整块面板都是落点（空白处新建、行上替换），因此高亮整块而不是单行 */
.map-body.dropping {
  border-radius: var(--r-field);
  background: var(--surface-inset);
  box-shadow: inset 0 0 0 1px var(--ring-border);
}

.map-body.dropping .map-drop-hint {
  color: var(--text-primary);
}

.map-stale {
  margin: -4px 0 0;
  font-size: 11px;
  line-height: 1.5;
  color: var(--state-warning);
}

.map-rows {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.map-row {
  display: grid;
  grid-template-columns: minmax(0, 130px) minmax(0, 1fr) minmax(0, 160px) 24px;
  align-items: center;
  gap: 6px;
}

.map-value {
  min-width: 0;
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.map-value-text {
  color: var(--state-success-text);
}

.map-value-empty {
  color: var(--text-tertiary);
}

.map-del {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border: none;
  border-radius: var(--r-chip);
  background: transparent;
  color: var(--text-tertiary);
  font-size: var(--icon-sm);
  cursor: pointer;
}

.map-del:hover {
  background: var(--surface-chip);
  color: var(--text-primary);
}

.map-empty {
  margin: 0;
  font-size: 11px;
  color: var(--text-tertiary);
}
</style>
