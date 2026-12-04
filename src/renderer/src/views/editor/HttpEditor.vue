<script setup lang="ts">
/**
 * M5 数据请求流编辑器（类 Postman）。
 *
 * 三块面板：请求定义（左）→ 响应查看（右上）→ 输出映射（右下）。
 *
 * 「发送」= 真正的测试运行：先落库草稿，再让引擎按同一套执行器跑一次。
 * 这样编辑器里看到的响应，与正式运行时的响应来自同一条代码路径 —— 不会出现
 * 「预览用一个实现、运行时用另一个实现」的经典漂移。
 * 工作流被项目画布引用时，发送走「项目测试运行 + 执行到此为止」：先把前置节点
 * 真正跑一遍拿到新鲜上游数据，再执行本节点；否则退回单工作流直跑。
 * 响应体从 run 记录的 context.nodeOutputs 取（未截断），而不是从事件流取
 * （事件里的 payload 为了不撑爆 IPC/DB 会被截到 2000 字符）。
 */
import { JSONPath } from 'jsonpath-plus'
import { useI18n } from 'vue-i18n'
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
import { COMMON_HEADER_KEYS } from '@shared/http-config'
import ContextBar from '@/components/shell/ContextBar.vue'
import RenameWorkflowDialog from '@/components/workflow/RenameWorkflowDialog.vue'
import AiAssistantPanel from '@/components/workflow/AiAssistantPanel.vue'
import KeyValueEditor from '@/components/http/KeyValueEditor.vue'
import HttpCachePanel from '@/components/http/HttpCachePanel.vue'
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
import { useProjectPinsStore } from '@/stores/project-pins'
import { useUiStore } from '@/stores/ui'
import { api } from '@/lib/api'
import { deepClone } from '@/lib/clone'
import { formatDuration } from '@/lib/format'
import { findWorkflowContext, loadInputPort, resolveTemplatePreview } from '@/lib/upstream-refs'
import { hasJsonPathDrag, readJsonPathDrag, suggestOutputKey } from '@/lib/jsonpath-drop'

const props = defineProps<{ workflow: Workflow }>()

const router = useRouter()
const route = useRoute()
const store = useWorkflowStore()
const run = useRunStore()
const ui = useUiStore()
const { t } = useI18n()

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

// 深拷贝不可省：浅拷贝会让 headers/query 共享 DEFAULT_HTTP_CONFIG 里的同一个数组，
// 改一处就污染全局默认值（init 时还会整体 Object.assign 回来）。
// 用 ref 而不是 reactive：请求配置是一整块可整体替换的模型，脚本内统一走 config.value，
// 模板经 setup 代理自动解包，仍写 config.xxx；两者运行时语义一致，但 ref 的类型边界清晰，
// 语言服务也不会再把模板里的每个 config.xxx 误判成 ref 访问。
const initialConfig: HttpRequestConfig = deepClone(DEFAULT_HTTP_CONFIG)
const config = ref<HttpRequestConfig>(initialConfig)
const nodeId = ref('')
// 标题走本地状态：重命名后立即刷新，不等父容器重载工作流
const title = ref(props.workflow.name)
const renameOpen = ref(false)
const aiOpen = ref(false)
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
/** 上游运行数据（预览用）：与 send() 的测试输入同源，没有编排上下文时为 null */
const upstreamSample = ref<{ input?: unknown; fallback?: unknown } | null>(null)

/* ---- URL 展开编辑 ---- */

const urlExpanded = ref(false)
const urlArea = ref<HTMLTextAreaElement | null>(null)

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
  Object.assign(config.value, readHttpConfig(node.config ?? {}))
  node.config = serialize()
  response.value = null
  dirty.value = false

  if (created) void store.saveGraph(props.workflow.id, graph)
}

/** 只序列化契约里的字段，避免把编辑器内部的临时状态写进草稿 */
function serialize(): Record<string, unknown> {
  return {
    method: config.value.method,
    url: config.value.url,
    headers: config.value.headers.map((row) => ({ ...row })),
    query: config.value.query.map((row) => ({ ...row })),
    bodyType: config.value.bodyType,
    body: config.value.body,
    timeoutMs: config.value.timeoutMs,
    followRedirect: config.value.followRedirect,
    proxy: config.value.proxy,
    failOnError: config.value.failOnError,
    outputMappings: config.value.outputMappings.map((mapping) => ({ ...mapping })),
    preRequestScript: config.value.preRequestScript,
    postResponseScript: config.value.postResponseScript,
    cacheEnabled: config.value.cacheEnabled,
    cacheTtlSec: config.value.cacheTtlSec,
    cacheKey: config.value.cacheKey,
    // cacheVar 之前漏在序列化清单外，用户改了缓存变量保存即丢
    cacheVar: config.value.cacheVar,
    saveToFile: config.value.saveToFile,
    saveFileName: config.value.saveFileName
  }
}

/** 输出映射要变成真实端口，下游（M6 编排）才能连线消费 */
function buildOutputs(): PortDef[] {
  const ports: PortDef[] = spec ? deepClone(spec.outputs) : []
  const seen = new Set(ports.map((port) => port.key))
  for (const mapping of config.value.outputMappings) {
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

/**
 * AI 应用新图：表单编辑器没有撤销栈，直接整图替换草稿并落库，再重新水合表单。
 * 必须本地替换 props.workflow.draft——它是一次性加载的对象引用，store.saveGraph
 * 更新的是 store.current，不会回流到这里；不同步会让后续 persist 用旧草稿当基底，
 * 把 AI 的改动冲掉。先重置 config 再 init：init 是 Object.assign 合并水合，
 * 不重置的话「AI 删掉的配置」会残留表单旧值。
 */
function applyAiGraph(next: WorkflowGraph): void {
  const graph = deepClone(next)
  // 表单只能呈现 http.request 节点；AI 返回里必须有，否则没有可编辑对象
  if (!graph.nodes.some((item) => item.type === NODE_TYPE)) {
    ui.toast(t('aiWorkflow.applyNoHttpNode'), 'danger')
    return
  }
  props.workflow.draft = graph
  config.value = deepClone(DEFAULT_HTTP_CONFIG)
  init()
  void store.saveGraph(props.workflow.id, props.workflow.draft)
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
    // 换工作流 = 换上游，引用候选与预览样本都得重新取
    void loadUpstreamSample()
  }
)
init()
// 挂载后再取上游样本：这里若在 setup 顶部直接调，resolveTestInput 会碰到后面
// 才声明的 backProjectId / nodeCtxKey（TDZ 报错），候选永远为空。
onMounted(() => {
  void loadUpstreamSample()
})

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

/** 本工作流被哪个项目画布引用：projectId + 画布节点 key（循环体节点是 loop//inner 复合键） */
type OrchestrationContext = { projectId: string; nodeKey: string }

async function resolveOrchestrationContext(): Promise<OrchestrationContext | null> {
  return backProjectId.value && nodeCtxKey.value
    ? { projectId: backProjectId.value, nodeKey: nodeCtxKey.value }
    : await findWorkflowContext(props.workflow.id)
}

async function resolveTestInput(context?: OrchestrationContext | null): Promise<{
  hasInput: boolean
  input?: unknown
  inputFallback?: unknown
}> {
  const ctx = context === undefined ? await resolveOrchestrationContext() : context
  if (!ctx) return { hasInput: false }
  const result = await loadInputPort(ctx.projectId, ctx.nodeKey)
  if (result.status !== 'ok') return { hasInput: false }
  // input 是连线收窄后的端口值；再带上上游完整输出作兜底，
  // 让上游数据面板给出的 {{input.body.data}} 这类完整路径在测试运行时也能解析（与引擎一致）。
  return { hasInput: true, input: result.input, inputFallback: result.fullOutput }
}

/** 记住上游样本（预览用）：输出映射的路径里可能引用它，解析不到就只能等运行时 */
function applyUpstreamSample(testInput: {
  hasInput: boolean
  input?: unknown
  inputFallback?: unknown
}): void {
  if (!testInput.hasInput) {
    upstreamSample.value = null
    return
  }
  upstreamSample.value = { input: testInput.input, fallback: testInput.inputFallback }
}

/** 独立加载一次上游样本：进编辑器就能给出插入候选与预览，不必先发送 */
async function loadUpstreamSample(): Promise<void> {
  try {
    applyUpstreamSample(await resolveTestInput())
  } catch {
    // 取上游只是「锦上添花」：拿不到就让用户手写引用，不该影响编辑器可用性
    upstreamSample.value = null
  }
}

/** 把运行记录里的节点输出渲染进响应面板（primaryKey：项目运行按画布节点 key 取输出） */
function applyRunResponse(detail: LogDetailResult | null, primaryKey: string): void {
  if (!detail) {
    ui.toast(t('editor.http.runTimeout'), 'warning', t('editor.http.runTimeoutHint'))
    return
  }

  const outputs = (detail.record.context as { nodeOutputs?: Record<string, Record<string, unknown>> } | null)
    ?.nodeOutputs
  let out = outputs?.[primaryKey] ?? outputs?.[nodeId.value]
  // 画布节点若把输出包了一层 result（仅空输出工作流），剥开再读
  const nested = out?.result
  if (nested && typeof nested === 'object' && ('status' in nested || 'raw' in nested || 'body' in nested)) {
    out = nested as Record<string, unknown>
  }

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

    const context = await resolveOrchestrationContext()

    // 编排上下文（画布引用了本工作流）→ 项目测试运行「执行到此为止」：
    // 先真正跑一遍前置节点产出新鲜上游数据，再执行本节点；stopAtNodeKey 保证下游不跟着跑。
    // 旧实现只单独跑这一个节点、拿上次运行的残留数据凑数 —— 前置链没跑过就拿不到上游数据。
    if (context) {
      try {
        // 钉住的节点（方案 A）随载荷下传：编排发送跳过它们的真实执行，
        // 直接用钉住数据喂本节点 —— 「调试下游时上游冻住」同样适用于编辑器内的发送。
        const pinRefs = useProjectPinsStore().refsOf(context.projectId)
        const projectRunId = await run.start({
          projectId: context.projectId,
          isTest: true,
          trigger: 'manual',
          stopAtNodeKey: context.nodeKey,
          pins: pinRefs.length ? pinRefs : undefined
        })
        lastRunId.value = projectRunId
        applyRunResponse(await waitForRun(projectRunId), context.nodeKey)
        return
      } catch (error) {
        // 画布校验不过 / 项目被删等启动失败：退回单工作流直跑，别让「发送」彻底不可用
        ui.toast(
          t('editor.http.projectRunFailed'),
          'warning',
          error instanceof Error ? error.message : String(error)
        )
      }
    }

    // 无编排上下文（或项目运行启动失败）：单工作流直跑，input 来自最近一次测试运行的上游
    const testInput = await resolveTestInput(context)
    applyUpstreamSample(testInput)
    const runId = await run.start({
      workflowId: props.workflow.id,
      isTest: true,
      trigger: 'manual',
      ...(testInput.hasInput
        ? { input: testInput.input, inputFallback: testInput.inputFallback }
        : {})
    })
    lastRunId.value = runId

    applyRunResponse(await waitForRun(runId), nodeId.value)
  } catch (error) {
    ui.toast(t('editor.http.sendFailed'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    sending.value = false
    // 运行可能刚写入/续期了响应缓存：发送结束后刷新「缓存数据」栏
    void cachePanelRef.value?.refresh()
    // 刚跑完一次测试：上游样本随之更新（前置节点的输出可能是全新的）
    void loadUpstreamSample()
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
  const queryCount = effectiveRows(config.value.query).length
  const headerCount = effectiveRows(config.value.headers).length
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
  config.value.bodyType === 'binary' ? t('editor.http.bodyLabelFile') : t('editor.http.bodyLabel')
)
const bodyHint = computed(() => {
  switch (config.value.bodyType) {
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
  /** runtime：路径里引用了当前还拿不到的上游值，发送时才解析，不能算语法错误 */
  state: 'none' | 'empty' | 'hit' | 'miss' | 'invalid' | 'runtime'
  text: string
  /** 未截断的完整值（hover 提示用） */
  full: string
}

/** 整条路径就是一个引用（纯透传映射）：{{input.access_token}} / {{$Global.token}} */
const PURE_TEMPLATE_PATH = /^\{\{\s*[a-zA-Z0-9_.$]+\s*\}\}$/

/** 与引擎 extractMappings（executors/http.ts）完全相同的提取语义：wrap + 单值解包 */
function previewMapping(mapping: OutputMapping): MappingPreview {
  const none: MappingPreview = { state: 'none', text: '', full: '' }
  if (!response.value || response.value.error) return none
  // 缓存命中的输出已是「映射后的结果」（没有原始 body），对它再做 JSONPath 提取没有意义
  if (response.value.cached) return none
  const raw = mapping.path.trim()
  if (!raw) return { ...none, state: 'empty' }
  // 路径允许引用上游数据（如 {{input.index}}）：先按发送时的上游值解析成真实
  // JSONPath 再提取；解析不到就标「运行时解析」—— 那不是写错，是此刻还没有值
  const envVars = activeEnvVars(environment.value)
  const { text: path, unresolved } = resolveTemplatePreview(raw, {
    input: upstreamSample.value?.input,
    fallback: upstreamSample.value?.fallback,
    vars: envVars,
    env: envVars
  })
  if (unresolved.length) return { ...none, state: 'runtime', text: unresolved.join('、') }
  // 纯透传映射：整条路径就是一个引用（如 {{input.access_token}}），解析出的值直接作为
  // 输出端口值，不走 JSONPath 提取（与引擎 extractMappings 的透传语义一致）——
  // 引用值不是 JSONPath，拿它去 body 里匹配必然「未匹配」
  if (PURE_TEMPLATE_PATH.test(raw)) {
    return {
      state: 'hit',
      text: path.length > 60 ? `${path.slice(0, 60)}…` : path,
      full: path
    }
  }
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
  config.value.outputMappings.map((mapping, index) => ({ mapping, index, preview: previewMapping(mapping) }))
)

/** 请求定义已改未重发时，提示预览基于旧响应，避免误读 */
const previewStale = computed(() => Boolean(response.value) && dirty.value)

function addMapping(): void {
  config.value.outputMappings.push({ key: '', path: '', label: '' })
}

function removeMapping(index: number): void {
  config.value.outputMappings.splice(index, 1)
}

/* ---------------------------------------------------------------- */
/* 输出映射「暴露为全局变量」（$Global.名字）                          */
/* ---------------------------------------------------------------- */

/**
 * 开关某条映射的暴露：开=直接用映射 key 作变量名（非法字符转下划线、数字开头补前缀）；
 * 关=清掉。key 为空时无法派生名字，不开启。
 */
function toggleExpose(mapping: OutputMapping): void {
  if (mapping.expose !== undefined) {
    mapping.expose = undefined
    return
  }
  const cleaned = mapping.key.trim().replace(/[^A-Za-z0-9_]/g, '_')
  if (!cleaned) return
  mapping.expose = /^[A-Za-z_]/.test(cleaned) ? cleaned : `_${cleaned}`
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
  const existing = index >= 0 ? config.value.outputMappings[index] : undefined

  if (existing) {
    existing.path = payload.path
    if (!existing.key.trim()) existing.key = uniqueMappingKey(suggestOutputKey(payload.path))
    return
  }

  config.value.outputMappings.push({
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
    config.value.outputMappings.map((mapping) => mapping.key.trim()).filter(Boolean)
  )
  if (!used.has(base)) return base
  let suffix = 2
  while (used.has(`${base}${suffix}`)) suffix += 1
  return `${base}${suffix}`
}

const timeoutText = computed({
  get: () => String(config.value.timeoutMs),
  set: (value: string) => {
    config.value.timeoutMs = Number(value.replace(/[^\d]/g, '')) || 0
  }
})

/** 缓存有效期：0 / 留空 = 未设超时，缓存永不过期（与 readHttpConfig 的兜底保持一致） */
const cacheTtlText = computed({
  get: () => String(config.value.cacheTtlSec),
  set: (value: string) => {
    config.value.cacheTtlSec = Math.max(0, Number(value.replace(/[^\d]/g, '')) || 0)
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
    config.value.url,
    config.value.proxy,
    kvExprText(config.value.query),
    kvExprText(config.value.headers),
    config.value.bodyType !== 'none' ? config.value.body : ''
  ]
    .filter((value) => value && value.includes('{{'))
    .join('\n')
)

/* ---------------- 缓存数据（响应缓存只读展示） ---------------- */

/**
 * 缓存栏已拆为独立子组件 HttpCachePanel（列表/匹配/诊断/删除内聚），
 * 这里只持引用以便「发送」结束后触发刷新。
 */
const cachePanelRef = ref<InstanceType<typeof HttpCachePanel> | null>(null)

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
        <UiIconButton icon="sparkles" size="sm" :title="t('aiWorkflow.title')" @click="aiOpen = true" />
      </template>

      <div class="flex items-center gap-[var(--pad-panel-sm)]">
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
          <span v-if="dirty" class="h-[8px] w-[8px] rounded-full bg-[var(--state-warning)]" :title="t('editor.http.unsavedDot')" />
        </template>

        <div class="flex h-full min-h-0 flex-col gap-[var(--pad-panel-md)] px-[var(--pad-row)] py-[var(--pad-panel-md)]">
          <div class="flex flex-col gap-[var(--pad-chip)]">
            <div class="grid grid-cols-[108px_minmax(0,1fr)_20px] items-center gap-[8px]">
              <UiSelect class="method" size="sm" :model-value="config.method" :options="methodOptions"
                @update:model-value="config.method = $event" />
              <UiInput size="sm" block mono placeholder="https://api.example.com/items" :model-value="config.url"
                @update:model-value="config.url = $event" @enter="send" />
              <UiIconButton :icon="urlExpanded ? 'chevron-up' : 'chevron-down'" size="xs" variant="ghost"
                :title="urlExpanded ? t('kv.collapse') : t('kv.expandValue')" @click="urlExpanded = !urlExpanded" />
            </div>
            <!-- URL 展开编辑区：多行编辑（引用写法见右侧上游数据面板，可直接手写） -->
            <div v-if="urlExpanded"
              class="flex flex-col gap-[var(--pad-chip)] rounded-[var(--r-input)] border border-hairline bg-subtle px-[8px] py-[8px]">
              <textarea ref="urlArea" :value="config.url" rows="3" spellcheck="false"
                class="min-h-[72px] w-full resize-y rounded-[var(--r-input)] border border-hairline bg-surface px-[var(--pad-panel-sm)] py-[7px] font-[var(--font-mono)] text-[var(--fs-control-sm)] leading-[1.55] text-1 outline-none transition-[border-color,box-shadow] duration-[var(--t-fast)] placeholder:text-3 hover:border-[var(--border-strong)] focus:border-[var(--ring-border)] focus:[box-shadow:0_0_0_3px_var(--ring-color)]"
                placeholder="https://api.example.com/items"
                @input="config.url = ($event.target as HTMLTextAreaElement).value" />
            </div>
          </div>
          <UiSegmented v-model="requestTab" :items="requestTabs" block />

          <div class="flex-1 min-h-0 scroll-area">
            <KeyValueEditor v-if="requestTab === 'query'" v-model="config.query" :key-placeholder="t('editor.http.kvKeyPlaceholder')"
              :value-placeholder="t('editor.http.kvValuePlaceholder')" :empty-hint="t('editor.http.kvQueryEmpty')" expandable />

            <KeyValueEditor v-else-if="requestTab === 'headers'" v-model="config.headers" :key-placeholder="t('editor.http.kvHeaderKeyPlaceholder')"
              :value-placeholder="t('editor.http.kvHeaderValuePlaceholder')" :empty-hint="t('editor.http.kvHeaderEmpty')"
              :key-suggestions="COMMON_HEADER_KEYS" expandable />

            <template v-else-if="requestTab === 'body'">
              <div class="flex h-full min-h-0 flex-col gap-[var(--pad-panel-md)]">
                <UiField :label="t('editor.http.bodyTypeLabel')">
                  <UiSegmented v-model="config.bodyType" :items="bodyTypeItems" block />
                </UiField>
                <UiField class="flex-1 min-h-[160px] [&_.ui-field-body]:flex-1 [&_.ui-field-body]:min-h-0"
                  :label="bodyLabel" :hint="bodyHint">
                  <UiInput v-if="config.bodyType === 'binary'" size="sm" block mono placeholder="D:\\data\\payload.bin"
                    :model-value="config.body" @update:model-value="config.body = $event" />
                  <!-- fill：跟随面板拉伸，rows 只是初始/最小高度 -->
                  <UiInput v-else-if="config.bodyType !== 'none'" v-model="config.body" multiline fill mono :rows="10"
                    block placeholder='{ "key": "value" }' />
                  <p v-if="config.bodyType === 'none'" class="m-0 text-[11px] text-3">{{ t('editor.http.bodyNoneHint') }}</p>
                </UiField>
              </div>
            </template>

            <template v-else-if="requestTab === 'env'">
              <div class="flex flex-col gap-[var(--pad-row)]">
                <UiField :label="t('editor.http.currentEnv')" :hint="t('editor.http.currentEnvHint')">
                  <UiSelect block :model-value="environment.active" :options="envOptions"
                    @update:model-value="setActiveEnv" />
                </UiField>
                <UiField :label="t('editor.http.envVars')" :hint="t('editor.http.envVarsHint')">
                  <KeyValueEditor v-model="envRows" :key-placeholder="t('editor.http.envKeyPlaceholder')"
                    :value-placeholder="t('editor.http.envValuePlaceholder')" :empty-hint="t('editor.http.envEmpty')" />
                </UiField>
                <p class="m-0 text-[11px] leading-[1.6] text-3">
                  {{ t('editor.http.envTipBefore') }}<code
                    class="rounded-[var(--r-xs)] bg-subtle px-[5px] py-[1px] font-[var(--font-mono)] text-[11px] text-2"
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
                class="flex items-center justify-between gap-[16px] border-b py-[var(--pad-panel-sm)] [border-bottom-color:var(--border-subtle)]">
                <div class="flex min-w-0 flex-col gap-[2px]">
                  <span class="text-[12px] font-500 text-body">{{ t('editor.http.followRedirect') }}</span>
                  <span class="text-[11px] text-3">{{ t('editor.http.followRedirectHint') }}</span>
                </div>
                <UiToggle v-model="config.followRedirect" />
              </div>
              <div
                class="flex items-center justify-between gap-[16px] border-b py-[var(--pad-panel-sm)] [border-bottom-color:var(--border-subtle)]">
                <div class="flex min-w-0 flex-col gap-[2px]">
                  <span class="text-[12px] font-500 text-body">{{ t('editor.http.failOnError') }}</span>
                  <span class="text-[11px] text-3">{{ t('editor.http.failOnErrorHint') }}</span>
                </div>
                <UiToggle v-model="config.failOnError" />
              </div>

              <!-- 保存到文件（M7「请求流直接落盘」）：响应体流式写下载目录，不整体读进内存 -->
              <div
                class="flex items-center justify-between gap-[16px] py-[var(--pad-panel-sm)]"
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
                class="flex items-center justify-between gap-[16px] py-[var(--pad-panel-sm)]"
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
                  :placeholder="t('editor.http.preScriptPlaceholder')" />
              </UiField>

              <UiField :label="t('editor.http.postScript')" :hint="t('editor.http.postScriptHint')">
                <UiInput v-model="config.postResponseScript" multiline :rows="5" mono block
                  :placeholder="t('editor.http.postScriptPlaceholder')" />
              </UiField>
            </template>
          </div>

          <div v-if="variableExprText"
            class="flex flex-col gap-[var(--pad-chip)] rounded-[var(--r-inner)] bg-recessed px-[var(--pad-panel-sm)] py-[9px] [border:1px_solid_var(--border-subtle)]">
            <div class="text-[11px] font-600 text-2">{{ t('editor.http.variablesTitle') }}</div>
            <ExprRefPreview :value="variableExprText" :label="t('editor.http.allFields')" :workflow-id="workflow.id"
              :project-id="backProjectId ?? undefined" :node-key="nodeCtxKey ?? undefined" />
          </div>

          <!-- 缓存数据：响应缓存（http_cache）单独成栏（HttpCachePanel 子组件） -->
          <HttpCachePanel v-if="config.cacheEnabled" ref="cachePanelRef" :config="config"
            :status="response?.status ?? null" :has-error="!response || !!response.error" />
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

          <div class="flex h-full min-h-0 flex-col gap-[var(--pad-panel-md)] px-[var(--pad-row)] py-[var(--pad-panel-md)]">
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
                    class="grid grid-cols-[minmax(120px,220px)_minmax(0,1fr)] gap-[var(--pad-panel-md)] border-b py-[5px] text-[11px] [border-bottom-color:var(--border-subtle)]">
                    <span class="break-all text-2">{{ entry.key }}</span>
                    <span class="break-all font-[var(--font-mono)] text-body">{{ entry.value }}</span>
                  </div>
                  <div v-if="response.cookies.length" class="mt-[var(--pad-row)]">
                    <p class="mb-[var(--pad-chip)] text-[12px] font-600 text-1">{{ t('editor.http.cookieCount', {
                      count:
                        response.cookies.length }) }}</p>
                    <div v-for="(cookie, index) in response.cookies" :key="index"
                      class="grid grid-cols-[minmax(120px,220px)_minmax(0,1fr)] gap-[var(--pad-panel-md)] border-b py-[5px] text-[11px] [border-bottom-color:var(--border-subtle)]">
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

          <div ref="mapBodyEl" class="flex h-full min-h-0 flex-col gap-[var(--pad-panel-sm)] px-[var(--pad-row)] py-[var(--pad-panel-md)] scroll-area"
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
            <p class="-mt-[4px] text-[11px] leading-[1.5] text-3">
              {{ t('editor.http.mapVarHint') }}
            </p>
            <p v-if="previewStale" class="-mt-[4px] text-[11px] leading-[1.5] text-[var(--state-warning)]">
              {{ t('editor.http.mapStale') }}
            </p>

            <div v-if="config.outputMappings.length" class="flex flex-col gap-[var(--pad-chip)]">
              <!-- map-row 是 onMapDrop 的落点锚点：缺了它「拖到已有行 = 替换该行」永远命中不了，
                   每次拖拽都会在末尾再 push 一条重复映射（拖一次变两条的根因） -->
              <div v-for="{ mapping, index, preview } in mappingPreviews" :key="index"
                class="map-row grid grid-cols-[minmax(0,130px)_minmax(0,1fr)_minmax(0,160px)_24px_24px] items-center gap-[var(--pad-chip)]"
                :data-index="index">
                  <UiInput size="sm" block :placeholder="t('editor.http.mappingKeyPlaceholder')"
                    :model-value="mapping.key" @update:model-value="mapping.key = $event" />
                  <div class="map-path min-w-0">
                    <UiInput size="sm" block mono placeholder="$.data.total" :model-value="mapping.path"
                      @update:model-value="mapping.path = $event" />
                  </div>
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
                    <UiBadge v-else-if="preview.state === 'runtime'" tone="neutral" size="sm"
                      :title="preview.text ? t('editor.http.mappingRuntimeUnresolved', { names: preview.text }) : ''">
                      {{ t('editor.http.mappingRuntime') }}
                    </UiBadge>
                    <span v-else-if="preview.state === 'none'" class="text-3">
                      {{ t('editor.http.mappingPreviewPending') }}
                    </span>
                    <span v-else class="text-3">—</span>
                  </span>
                  <UiIconButton icon="globe" size="sm" variant="ghost" :active="mapping.expose !== undefined"
                    :title="t('editor.http.exposeToggle')" @click="toggleExpose(mapping)" />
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

    <!-- AI 助手（问答/修改/诊断）：修改走 applyAiGraph 整图替换草稿并落库 -->
    <AiAssistantPanel
      :open="aiOpen"
      mode="editor"
      :workflow-id="workflow.id"
      :workflow-type="workflow.type"
      :workflow-name="workflow.name"
      :get-graph="() => deepClone(workflow.draft)"
      @close="aiOpen = false"
      @apply="applyAiGraph"
    />
  </div>
</template>
