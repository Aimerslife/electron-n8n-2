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
import type { HttpCacheRecord, PortDef, Workflow, WorkflowGraph } from '@shared/types'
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
import { COMMON_HEADER_KEYS } from '@shared/http-config'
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
import UiEmpty from '@/ui/UiEmpty.vue'
import UiField from '@/ui/UiField.vue'
import UiInput from '@/ui/UiInput.vue'
import UiPanel from '@/ui/UiPanel.vue'
import UiSegmented from '@/ui/UiSegmented.vue'
import UiSelect from '@/ui/UiSelect.vue'
import UiToggle from '@/ui/UiToggle.vue'
import type { SegmentItem } from '@/ui/types'
import type { Crumb } from '@/ui/breadcrumb'
import { useWorkflowStore } from '@/stores/workflow'
import { useRunStore } from '@/stores/run'
import { useUiStore } from '@/stores/ui'
import { api } from '@/lib/api'
import { deepClone } from '@/lib/clone'
import { formatDuration, formatRelative } from '@/lib/format'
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
  /** 缓存命中：节点输出是缓存数据（指定缓存变量时不含 body），面板按缓存语义展示 */
  cached?: boolean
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
    postResponseScript: config.postResponseScript,
    cacheEnabled: config.cacheEnabled,
    cacheTtlSec: config.cacheTtlSec,
    cacheKey: config.cacheKey,
    // cacheVar 之前漏在序列化清单外，用户改了缓存变量保存即丢
    cacheVar: config.cacheVar,
    saveToFile: config.saveToFile,
    saveFileName: config.saveFileName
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

    // 缓存命中（且设置了缓存变量）：输出里没有 body/raw，只有 { 缓存变量: 值 } ——
    // 把整个输出当 body 展示，面板标注「缓存命中」，映射预览此时不可用（输出已是映射后的结果）
    const cachedHit = !('body' in out) && !('raw' in out) && Object.keys(out).length > 0
    if (cachedHit) {
      response.value = {
        status: 200,
        durationMs: detail.record.durationMs ?? 0,
        bytes: JSON.stringify(out).length,
        body: out,
        raw: '',
        headers: {},
        cookies: [],
        cached: true
      }
      responseTab.value = 'pretty'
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
    // 运行可能刚写入/续期了响应缓存：发送结束后刷新「缓存数据」栏
    void loadCache()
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
  // 缓存命中的输出已是「映射后的结果」（没有原始 body），对它再做 JSONPath 提取没有意义
  if (response.value.cached) return none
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
  // 落点已由映射面板接管：继续冒泡会被外层 useExprDrop 当成表达式拖拽，
  // 往最近的输入框里再插一段 {{…}} / JSONPath 文本（表现为「多出一条数据」）
  event.stopPropagation()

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

/** 缓存有效期：0 / 留空 = 未设超时，缓存永不过期（与 readHttpConfig 的兜底保持一致） */
const cacheTtlText = computed({
  get: () => String(config.cacheTtlSec),
  set: (value: string) => {
    config.cacheTtlSec = Math.max(0, Number(value.replace(/[^\d]/g, '')) || 0)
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

/* ---------------- 缓存数据（响应缓存只读展示） ---------------- */

const cacheRecords = ref<HttpCacheRecord[]>([])

/** 主进程 http_cache 表全量列表（只读：写入/失效由执行器按请求语义管理） */
async function loadCache(): Promise<void> {
  if (!config.cacheEnabled) {
    cacheRecords.value = []
    return
  }
  cacheRecords.value = (await api.http.cacheList().catch(() => [])) as HttpCacheRecord[]
}

/** 删除单条缓存：注意「写通」语义——删除后下一次运行直连，成功后又会重新写入缓存 */
async function removeCache(record: HttpCacheRecord): Promise<void> {
  try {
    await api.http.cacheRemove(record.key)
  } catch (error) {
    // 不吞错：通道缺失（主进程未重启）等静默失败必须让用户看见
    ui.toast(
      t('editor.http.cacheRemoveFailed'),
      'danger',
      error instanceof Error ? error.message : String(error)
    )
    return
  }
  await loadCache()
  // 复核：记录仍在列表 = 删除没落到库里（典型：主进程未重启，新通道未注册）
  if (cacheRecords.value.some((item) => item.key === record.key)) {
    ui.toast(t('editor.http.cacheRemoveFailed'), 'warning', t('editor.http.cacheRemoveStaleHint'))
    return
  }
  ui.toast(t('editor.http.cacheRemoved'), 'neutral', t('editor.http.cacheRemovedHint'))
}

/**
 * 当前请求能复用的缓存条目。缓存键在运行期才最终确定（模板变量、请求前后脚本
 * 都会改写 body），编辑器侧做**尽力对齐**：
 *  - 显式存储 key 精确匹配（与执行器的 `key:` 前缀一致）；
 *  - 自动键按「方法 + URL」对齐；URL 带模板变量时，库里存的是运行期解析后的地址，
 *    全等必然失配 —— 退化为「模板尾巴」匹配（取最后一个 }} 之后的静态部分做包含判断）。
 */
const cacheMatches = computed(() => {
  const custom = config.cacheKey.trim()
  if (custom) return cacheRecords.value.filter((record) => record.key === `key:${custom}`)
  return cacheRecords.value.filter(
    (record) => record.method === config.method && urlLooseMatch(config.url, record.url)
  )
})

function urlLooseMatch(configUrl: string, recordUrl: string): boolean {
  if (recordUrl === configUrl) return true
  if (!configUrl.includes('{{')) return false
  const tail = (configUrl.split('}}').pop() ?? '').trim()
  return tail.length > 1 && recordUrl.includes(tail)
}

/** 缓存栏元信息行展示的存储 key：显式 key 去掉前缀原样显示；自动键显示 sha1 前 8 位 */
function keyLabel(key: string): string {
  return key.startsWith('key:') ? key.slice(4) : `${key.slice(0, 8)}…`
}

/**
 * 栏内常驻提示：把「为什么没写进去 / 怎么确认命中」直接说清楚，
 * 不用再去翻运行日志 —— 这三个原因覆盖了缓存不生效的全部情况。
 */
const cacheHints = computed(() => {
  const hints: string[] = []
  if (config.saveToFile) hints.push(t('editor.http.cacheHintFile'))
  if (config.cacheVar) hints.push(t('editor.http.cacheHintVar', { name: config.cacheVar }))
  hints.push(t('editor.http.cacheHintHit'))
  return hints
})

/**
 * 自诊断：缓存开着却没写进去时，给出**当前可判定的具体原因**（按优先级取第一条）。
 *  - 「保存到文件」互斥；
 *  - 上次发送的响应状态非 2xx/3xx（失败响应不缓存）；
 *  - 缓存变量不在输出顶层键里（输出 = status/body/headers/cookies/raw + 映射键）。
 */
const cacheDiagnosis = computed(() => {
  if (!config.cacheEnabled) return ''
  if (config.saveToFile) return t('editor.http.cacheHintFile')
  if (response.value && !response.value.error) {
    const status = response.value.status
    if (status < 200 || status >= 400) {
      return t('editor.http.cacheDiagStatus', { status })
    }
  }
  // 缓存变量检查与「是否显式存储 key」无关——键决定存哪，变量决定存什么，两者独立
  if (config.cacheVar) {
    const known = [
      'status',
      'body',
      'headers',
      'cookies',
      'raw',
      ...config.outputMappings.map((mapping) => mapping.key.trim()).filter(Boolean)
    ]
    if (!known.includes(config.cacheVar)) {
      return t('editor.http.cacheDiagVar', { name: config.cacheVar, keys: known.join('、') })
    }
  }
  // 旧命名检测：缓存是写入那一刻的快照，映射/缓存变量改名不会追溯旧记录——
  // 命中时返回的是旧端口名，下游按新名取值会落空，需删旧记录重新生成
  const expectKeys = config.cacheVar
    ? [config.cacheVar]
    : config.outputMappings.map((mapping) => mapping.key.trim()).filter(Boolean)
  if (expectKeys.length) {
    for (const record of cacheMatches.value) {
      const outKeys = Object.keys(record.output ?? {})
      if (outKeys.length && !outKeys.some((k) => expectKeys.includes(k))) {
        return t('editor.http.cacheDiagStale', { keys: outKeys.join('、'), expect: expectKeys.join('、') })
      }
    }
  }
  return ''
})

watch(
  () => [config.cacheEnabled, config.cacheKey, config.method, config.url],
  () => void loadCache(),
  { immediate: true }
)
import { useI18n } from 'vue-i18n'

const { t } = useI18n()

/** 面包屑：空间面板 ›（编排项目）› 数据请求流；末级是当前位置，由 ContextBar 渲染成不可点 */
const breadcrumb = computed<Crumb[]>(() => {
  const crumbs: Crumb[] = [
    { label: t('editor.common.breadcrumbWorkspace'), to: '/workspace', icon: 'home', iconOnly: true }
  ]
  if (backProjectId.value) {
    crumbs.push({ label: t('project.view.title'), to: backTo.value })
  }
  crumbs.push({ label: t('editor.http.kind') })
  return crumbs
})

</script>

<template>
  <div class="flex flex-1 min-h-0 flex-col">
    <ContextBar :title="title" :breadcrumb="breadcrumb" compact>
      <template #title-actions>
        <UiIconButton icon="pencil" size="sm" :title="t('editor.common.rename')" @click="renameOpen = true" />
      </template>

      <div class="flex items-center gap-[10px]">
        <span class="text-[11px]" :class="saving ? 'text-[var(--state-running-text)]' : 'text-2'">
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
        <UiButton variant="primary" size="sm" icon="send" :loading="sending" @click="send">
          {{ t('editor.http.send') }}
        </UiButton>
      </template>
    </ContextBar>

    <div
      class="grid flex-1 min-h-0 gap-[var(--gutter-panel)] px-[var(--pad-page)] pb-[var(--pad-page)] pt-[16px] grid-cols-[minmax(360px,420px)_minmax(0,1fr)]">
      <!-- 请求定义 -->
      <UiPanel :title="t('editor.http.tabs.query')" flush>
        <template #actions>
          <span v-if="dirty" class="h-[8px] w-[8px] rounded-full bg-[var(--state-warning)]" title="有未保存的修改" />
        </template>

        <div class="flex h-full min-h-0 flex-col gap-[12px] px-[14px] py-[12px]">
          <div class="grid grid-cols-[108px_minmax(0,1fr)_auto] items-center gap-[8px]">
            <UiSelect class="method" size="sm" :model-value="config.method" :options="methodOptions"
              @update:model-value="config.method = $event" />
            <UiInput size="sm" block mono placeholder="https://api.example.com/items" :model-value="config.url"
              @update:model-value="config.url = $event" @enter="send" />
            <UiButton variant="primary" size="sm" icon="bolt" :loading="sending" @click="send">
              发送
            </UiButton>
          </div>
          <UiSegmented v-model="requestTab" :items="requestTabs" block />

          <div class="flex-1 min-h-0 scroll-area">
            <KeyValueEditor v-if="requestTab === 'query'" v-model="config.query" key-placeholder="参数名"
              value-placeholder="参数值" empty-hint="没有 Query 参数" />

            <KeyValueEditor v-else-if="requestTab === 'headers'" v-model="config.headers" key-placeholder="Header 名"
              value-placeholder="Header 值" empty-hint="没有自定义请求头（默认已带 Accept 与 Content-Type）"
              :key-suggestions="COMMON_HEADER_KEYS" />

            <template v-else-if="requestTab === 'body'">
              <div class="flex h-full min-h-0 flex-col gap-[12px]">
                <UiField label="Body 类型">
                  <UiSegmented v-model="config.bodyType" :items="bodyTypeItems" block />
                </UiField>
                <UiField class="flex-1 min-h-[160px] [&_.ui-field-body]:flex-1 [&_.ui-field-body]:min-h-0"
                  :label="bodyLabel" :hint="bodyHint">
                  <UiInput v-if="config.bodyType === 'binary'" size="sm" block mono placeholder="D:\\data\\payload.bin"
                    :model-value="config.body" @update:model-value="config.body = $event" />
                  <!-- fill：跟随面板拉伸，rows 只是初始/最小高度 -->
                  <UiInput v-else-if="config.bodyType !== 'none'" v-model="config.body" multiline fill mono :rows="10"
                    block placeholder='{ "key": "value" }' />
                  <p v-if="config.bodyType === 'none'" class="m-0 text-[11px] text-3">该请求不带请求体。</p>
                </UiField>
              </div>
            </template>

            <template v-else-if="requestTab === 'env'">
              <div class="flex flex-col gap-[14px]">
                <UiField :label="t('editor.http.currentEnv')" :hint="t('editor.http.currentEnvHint')">
                  <UiSelect block :model-value="environment.active" :options="envOptions"
                    @update:model-value="setActiveEnv" />
                </UiField>
                <UiField :label="t('editor.http.envVars')" :hint="t('editor.http.envVarsHint')">
                  <KeyValueEditor v-model="envRows" key-placeholder="变量名，如 API_BASE"
                    value-placeholder="值，如 https://dev.example.com" empty-hint="当前环境还没有变量" />
                </UiField>
                <p class="m-0 text-[11px] leading-[1.6] text-3">
                  {{ t('editor.http.envTipBefore') }}<code
                    class="rounded-[4px] bg-subtle px-[5px] py-[1px] font-[var(--font-mono)] text-[11px] text-2"
                    v-pre>{{env.API_BASE}}/items</code>{{ t('editor.http.envTipAfter') }}
                </p>
              </div>
            </template>

            <template v-else>
              <UiField :label="t('editor.http.timeout')" :hint="t('editor.http.timeoutHint')">
                <UiInput size="sm" block type="number" :model-value="timeoutText"
                  @update:model-value="timeoutText = $event" />
              </UiField>
              <UiField :label="t('editor.http.proxy')" :hint="t('editor.http.proxyHint')">
                <UiInput size="sm" block mono placeholder="http://127.0.0.1:7890" :model-value="config.proxy"
                  @update:model-value="config.proxy = $event" />
              </UiField>
              <div
                class="flex items-center justify-between gap-[16px] border-b py-[10px] [border-bottom-color:var(--border-subtle)]">
                <div class="flex min-w-0 flex-col gap-[2px]">
                  <span class="text-[12px] font-500 text-body">{{ t('editor.http.followRedirect') }}</span>
                  <span class="text-[11px] text-3">{{ t('editor.http.followRedirectHint') }}</span>
                </div>
                <UiToggle v-model="config.followRedirect" />
              </div>
              <div
                class="flex items-center justify-between gap-[16px] border-b py-[10px] [border-bottom-color:var(--border-subtle)]">
                <div class="flex min-w-0 flex-col gap-[2px]">
                  <span class="text-[12px] font-500 text-body">{{ t('editor.http.failOnError') }}</span>
                  <span class="text-[11px] text-3">{{ t('editor.http.failOnErrorHint') }}</span>
                </div>
                <UiToggle v-model="config.failOnError" />
              </div>

              <!-- 保存到文件（M7「请求流直接落盘」）：响应体流式写下载目录，不整体读进内存 -->
              <div
                class="flex items-center justify-between gap-[16px] py-[10px]"
                :class="{ 'border-b [border-bottom-color:var(--border-subtle)]': !config.saveToFile }">
                <div class="flex min-w-0 flex-col gap-[2px]">
                  <span class="text-[12px] font-500 text-body">{{ t('editor.http.saveToFile') }}</span>
                  <span class="text-[11px] text-3">{{ t('editor.http.saveToFileHint') }}</span>
                </div>
                <UiToggle v-model="config.saveToFile" />
              </div>

              <template v-if="config.saveToFile">
                <UiField :label="t('editor.http.saveFileName')" :hint="t('editor.http.saveFileNameHint')">
                  <UiInput v-model="config.saveFileName" size="sm" block mono
                    :placeholder="t('editor.http.saveFileNamePlaceholder')" />
                </UiField>
                <p v-if="config.cacheEnabled" class="m-0 text-[11px] text-3">
                  {{ t('editor.http.saveCacheConflict') }}
                </p>
              </template>

              <!-- 响应缓存：存储 key + 超时（0 = 永不过期，一直输出首次数据） -->
              <div
                class="flex items-center justify-between gap-[16px] py-[10px]"
                :class="{ 'border-b [border-bottom-color:var(--border-subtle)]': !config.cacheEnabled }">
                <div class="flex min-w-0 flex-col gap-[2px]">
                  <span class="text-[12px] font-500 text-body">{{ t('editor.http.cacheEnabled') }}</span>
                  <span class="text-[11px] text-3">{{ t('editor.http.cacheEnabledHint') }}</span>
                </div>
                <UiToggle v-model="config.cacheEnabled" />
              </div>

              <template v-if="config.cacheEnabled">
                <UiField :label="t('editor.http.cacheKey')" :hint="t('editor.http.cacheKeyHint')">
                  <UiInput v-model="config.cacheKey" size="sm" block mono
                    :placeholder="t('editor.http.cacheKeyPlaceholder')" />
                </UiField>
                <UiField :label="t('editor.http.cacheVar')" :hint="t('editor.http.cacheVarHint')">
                  <UiInput v-model="config.cacheVar" size="sm" block mono
                    :placeholder="t('editor.http.cacheVarPlaceholder')" />
                </UiField>
                <UiField :label="t('editor.http.cacheTtl')" :hint="t('editor.http.cacheTtlHint')">
                  <UiInput type="number" size="sm" block :model-value="cacheTtlText"
                    @update:model-value="cacheTtlText = $event" />
                </UiField>
              </template>

              <UiField :label="t('editor.http.preScript')" :hint="t('editor.http.preScriptHint')">
                <UiInput v-model="config.preRequestScript" multiline :rows="5" mono block
                  placeholder="// 例：input.request.headers['X-Timestamp'] = Date.now()" />
              </UiField>

              <UiField :label="t('editor.http.postScript')" :hint="t('editor.http.postScriptHint')">
                <UiInput v-model="config.postResponseScript" multiline :rows="5" mono block
                  placeholder="// 例：return { data: input.response.body.data }" />
              </UiField>
            </template>
          </div>

          <div v-if="variableExprText"
            class="flex flex-col gap-[6px] rounded-[var(--r-inner)] bg-recessed px-[10px] py-[9px] [border:1px_solid_var(--border-subtle)]">
            <div class="text-[11px] font-600 text-2">{{ t('editor.http.variablesTitle') }}</div>
            <ExprRefPreview :value="variableExprText" :label="t('editor.http.allFields')" :workflow-id="workflow.id"
              :project-id="backProjectId ?? undefined" :node-key="nodeCtxKey ?? undefined" />
          </div>

          <!-- 缓存数据：响应缓存（http_cache）单独成栏，橙黄标题提示「这是上次存的数据」 -->
          <div v-if="config.cacheEnabled"
            class="flex flex-col gap-[6px] rounded-[var(--r-inner)] bg-recessed px-[10px] py-[9px] [border:1px_solid_var(--border-subtle)]">
            <div class="flex items-center gap-[6px]">
              <span class="flex flex-1 items-center gap-[5px] text-[11px] font-600 text-[var(--state-warning-text)]">
                <UiIcon name="database" />
                {{ t('editor.http.cacheTitle') }}
              </span>
              <span v-if="cacheMatches.length" class="font-[var(--font-mono)] text-[10px] text-3">
                {{ cacheMatches.length }}
              </span>
              <UiIconButton icon="refresh" size="xs" variant="ghost" :title="t('editor.http.cacheRefresh')"
                @click="loadCache" />
            </div>

            <template v-if="cacheMatches.length">
              <div v-for="record in cacheMatches" :key="record.key"
              class="flex flex-col gap-[4px] rounded-[var(--r-field)] bg-surface p-[8px] [border:1px_solid_var(--border-subtle)]">
              <div class="flex items-center gap-[8px] text-[10.5px] text-2">
                <span class="flex-none font-[var(--font-mono)] font-600">{{ record.method }}</span>
                <span class="min-w-0 flex-1 truncate font-[var(--font-mono)] text-3" :title="record.url">
                  {{ record.url }}
                </span>
                <span
                  class="flex-none max-w-[110px] truncate font-[var(--font-mono)] text-3"
                  :title="`${t('editor.http.cacheKeyLabel')}：${record.key}`"
                >
                  {{ keyLabel(record.key) }}
                </span>
                <span class="flex-none tabular text-3">
                  {{ t('editor.http.cacheAt', { time: formatRelative(record.createdAt) }) }}
                </span>
                <span class="flex-none tabular"
                  :class="record.expiresAt ? 'text-3' : 'text-[var(--state-warning-text)]'">
                  {{
                    record.expiresAt
                      ? t('editor.http.cacheExpiresIn', { time: formatRelative(new Date(record.expiresAt).toISOString()) })
                      : t('editor.http.cacheNeverExpires')
                  }}
                </span>
                <UiIconButton icon="times" size="xs" variant="ghost" class="flex-none"
                  :title="t('editor.http.cacheDelete')" @click="removeCache(record)" />
              </div>
              <div
                class="max-h-[160px] overflow-auto rounded-[var(--r-field)] bg-surface p-[6px] [border:1px_solid_var(--border-subtle)]">
                <JsonTree :data="record.output" :expand-depth="1" />
              </div>
              </div>
            </template>

            <p v-else class="m-0 text-[10.5px] leading-[1.5] text-3">
              {{ t('editor.http.cacheEmpty') }}
            </p>

            <!-- 自诊断：缓存开着却没写进去时，橙黄字给出具体原因 -->
            <p v-if="cacheDiagnosis"
              class="m-0 rounded-[var(--r-field)] bg-[var(--state-warning-bg)] px-[8px] py-[6px] text-[10.5px] leading-[1.5] text-[var(--state-warning-text)]">
              {{ cacheDiagnosis }}
            </p>

            <!-- 常驻提示：写入条件与命中验证，不用翻运行日志 -->
            <ul class="m-0 flex list-none flex-col gap-[2px] p-0">
              <li v-for="hint in cacheHints" :key="hint" class="text-[10.5px] leading-[1.5] text-3">
                · {{ hint }}
              </li>
            </ul>
          </div>
        </div>
      </UiPanel>

      <div class="grid min-h-0 gap-[var(--gutter-panel)] grid-rows-[minmax(0,1fr)_minmax(170px,240px)]">
        <!-- 响应 -->
        <UiPanel :title="t('editor.http.responseTitle')" flush>
          <template #actions>
            <template v-if="response">
              <UiBadge v-if="response.cached" tone="warning">{{ t('editor.http.cacheHitBadge') }}</UiBadge>
              <UiBadge :tone="statusTone">{{ statusLabel }}</UiBadge>
              <span class="text-[11px] tabular text-2">{{ formatDuration(response.durationMs) }}</span>
              <span class="text-[11px] tabular text-2">{{ sizeText }}</span>
              <UiButton v-if="lastRunId" variant="ghost" size="x-sm" @click="openLog">
                {{ t('editor.http.viewLog') }}
              </UiButton>
            </template>
          </template>

          <div class="flex h-full min-h-0 flex-col gap-[12px] px-[14px] py-[12px]">
            <UiSegmented v-if="response && !response.error" v-model="responseTab" :items="responseTabs" block />

            <div class="flex-1 min-h-0 scroll-area">
              <template v-if="sending">
                <div class="flex h-full items-center justify-center gap-[8px] text-[12px] text-2">
                  <UiIcon name="spinner" class="animate-spin" />
                  <span>{{ t('editor.http.sending') }}</span>
                </div>
              </template>

              <template v-else-if="!response">
                <UiEmpty compact icon="send" :title="t('editor.http.notSentTitle')"
                  :description="t('editor.http.notSentDesc')" />
              </template>

              <template v-else-if="response.error">
                <UiInlineError icon="exclamation-triangle" :title="t('editor.http.requestFailed')"
                  :message="response.error" />
              </template>

              <template v-else>
                <JsonTree v-if="responseTab === 'pretty' && isBranch(response.body)" :data="response.body"
                  :expand-depth="2" draggable-rows />
                <pre v-else-if="responseTab === 'raw' || !isBranch(response.body)"
                  class="m-0 whitespace-pre-wrap break-all font-[var(--font-mono)] text-[11px] leading-[1.65] text-body">{{
                    response.raw
                  }}</pre>
                <div v-else class="flex flex-col gap-[2px]">
                  <div v-for="entry in headerEntries" :key="entry.key"
                    class="grid grid-cols-[minmax(120px,220px)_minmax(0,1fr)] gap-[12px] border-b py-[5px] text-[11px] [border-bottom-color:var(--border-subtle)]">
                    <span class="break-all text-2">{{ entry.key }}</span>
                    <span class="break-all font-[var(--font-mono)] text-body">{{ entry.value }}</span>
                  </div>
                  <div v-if="response.cookies.length" class="mt-[14px]">
                    <p class="mb-[6px] text-[12px] font-600 text-1">{{ t('editor.http.cookieCount', {
                      count:
                        response.cookies.length }) }}</p>
                    <div v-for="(cookie, index) in response.cookies" :key="index"
                      class="grid grid-cols-[minmax(120px,220px)_minmax(0,1fr)] gap-[12px] border-b py-[5px] text-[11px] [border-bottom-color:var(--border-subtle)]">
                      <span class="break-all text-2">{{ cookie.name }}</span>
                      <span class="break-all font-[var(--font-mono)] text-body">{{ cookie.value }}</span>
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
            <span class="text-[11px] tabular text-2">{{ t('editor.http.mappingCount', { count: config.outputMappings.length }) }}</span>
            <UiButton variant="secondary" size="sm" icon="plus" @click="addMapping">
              {{ t('editor.http.addMapping') }}
            </UiButton>
          </template>

          <div ref="mapBodyEl" class="flex h-full min-h-0 flex-col gap-[10px] px-[14px] py-[12px] scroll-area"
            :class="mappingDropActive && 'rounded-[var(--r-field)] bg-recessed [box-shadow:inset_0_0_0_1px_var(--ring-border)]'"
            @dragover="onMapDragOver" @dragleave="onMapDragLeave" @drop="onMapDrop">
            <p class="m-0 text-[11px] leading-[1.6] text-2">
              {{ t('editor.http.mapHint') }}<code
                class="rounded-[var(--r-xs)] bg-subtle px-[4px] py-[1px] font-[var(--font-mono)] text-[11px] text-body">$.data.total</code>{{
                  t('editor.http.mapSep') }}<code
                class="rounded-[var(--r-xs)] bg-subtle px-[4px] py-[1px] font-[var(--font-mono)] text-[11px] text-body">$.data.items[0].name</code>{{
                  t('editor.http.mapSep') }}<code
                class="rounded-[var(--r-xs)] bg-subtle px-[4px] py-[1px] font-[var(--font-mono)] text-[11px] text-body">$.data.items[*].id</code>
            </p>
            <p class="-mt-[4px] text-[11px] leading-[1.5]" :class="mappingDropActive ? 'text-1' : 'text-3'">
              {{ mappingDropActive ? t('editor.http.mapDropActive') : t('editor.http.mapDropHint') }}
            </p>
            <p v-if="previewStale" class="-mt-[4px] text-[11px] leading-[1.5] text-[var(--state-warning)]">
              {{ t('editor.http.mapStale') }}
            </p>

            <div v-if="config.outputMappings.length" class="flex flex-col gap-[6px]">
              <!-- map-row 是 onMapDrop 的落点锚点：缺了它「拖到已有行 = 替换该行」永远命中不了，
                   每次拖拽都会在末尾再 push 一条重复映射（拖一次变两条的根因） -->
              <div v-for="{ mapping, index, preview } in mappingPreviews" :key="index"
                class="map-row grid grid-cols-[minmax(0,130px)_minmax(0,1fr)_minmax(0,160px)_24px] items-center gap-[6px]"
                :data-index="index">
                <UiInput size="sm" block :placeholder="t('editor.http.mappingKeyPlaceholder')"
                  :model-value="mapping.key" @update:model-value="mapping.key = $event" />
                <UiInput size="sm" block mono placeholder="$.data.total" :model-value="mapping.path"
                  @update:model-value="mapping.path = $event" />
                <span
                  class="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap font-[var(--font-mono)] text-[11px] text-3">
                  <span v-if="preview.state === 'hit'" class="text-[var(--state-success-text)]" :title="preview.full">{{
                    preview.text }}</span>
                  <UiBadge v-else-if="preview.state === 'miss'" tone="warning" size="sm">
                    {{ t('editor.http.mappingMiss') }}
                  </UiBadge>
                  <UiBadge v-else-if="preview.state === 'invalid'" tone="danger" size="sm">
                    {{ t('editor.http.mappingInvalid') }}
                  </UiBadge>
                  <span v-else-if="preview.state === 'none'" class="text-3">
                    {{ t('editor.http.mappingPreviewPending') }}
                  </span>
                  <span v-else class="text-3">—</span>
                </span>
                <UiIconButton icon="times" size="sm" variant="ghost" :title="t('editor.http.deleteMapping')"
                  @click="removeMapping(index)" />
              </div>
            </div>

            <p v-else class="m-0 text-[11px] text-3">{{ t('editor.http.mapEmpty') }}</p>
          </div>
        </UiPanel>
      </div>
    </div>

    <RenameWorkflowDialog :open="renameOpen" :workflow="workflow" @update:open="renameOpen = $event"
      @renamed="title = $event" />
  </div>
</template>
