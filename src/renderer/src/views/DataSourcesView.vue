<script setup lang="ts">
/**
 * M7 数据源管理页（开发文档 4.7 / 6.7）。
 * 类型：file（CSV/JSON/Excel）/ api（HTTP 拉取）/ sqlite / mysql / postgres / webdav。
 * 安全：SQL 类密码只在保存时经 safeStorage 加密落盘，回显只提示「已设置」。
 */
import type { DataSource, DataSourceReference, DataSourceType, PreprocessStep } from '@shared/types'
import type { DataSourcePreviewResult, DataSourceTestResult } from '@shared/api'
import type { PreviewColumnType } from '@shared/column-type'
import { inferColumnTypes } from '@shared/column-type'
import StepChainEditor from '@/components/board/StepChainEditor.vue'
import { joinDiagRows, type JoinDiagRow } from '@/lib/join-diag'
import DataTable from 'primevue/datatable'
import Column from 'primevue/column'
import { api } from '@/lib/api'
import { useUiStore } from '@/stores/ui'
import ContextBar from '@/components/shell/ContextBar.vue'
import { useI18n } from 'vue-i18n'
import UiDialog from '@/ui/UiDialog.vue'
import UiField from '@/ui/UiField.vue'
import UiInput from '@/ui/UiInput.vue'
import UiSelect from '@/ui/UiSelect.vue'
import UiToggle from '@/ui/UiToggle.vue'
import UiButton from '@/ui/UiButton.vue'
import UiBadge from '@/ui/UiBadge.vue'
import UiEmpty from '@/ui/UiEmpty.vue'
import UiIcon from '@/ui/UiIcon.vue'
import KeyValueEditor from '@/components/http/KeyValueEditor.vue'
import ConfirmDialog from '@/components/common/ConfirmDialog.vue'
import type { KvRow } from '@shared/http-config'

const { t } = useI18n()
const ui = useUiStore()

/** 删除确认（自建 ConfirmDialog，与全应用一致；此前这里独用 PrimeVue useConfirm） */
const removeTarget = ref<DataSource | null>(null)
const removeMessage = ref('')
const removing = ref(false)

/* ---------------- 列表 ---------------- */

const items = ref<DataSource[]>([])
const loading = ref(false)

async function refresh(): Promise<void> {
  loading.value = true
  try {
    items.value = await api.datasource.list()
  } catch (error) {
    ui.toast(t('datasource.toast.loadFailed'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    loading.value = false
  }
}

onMounted(refresh)

const TYPE_META = computed<Record<DataSourceType, { label: string; tone: 'inverse' | 'success' | 'warning' | 'neutral' }>>(
  () => ({
    file: { label: t('datasource.types.file'), tone: 'neutral' },
    api: { label: t('datasource.types.api'), tone: 'inverse' },
    sqlite: { label: t('datasource.types.sqlite'), tone: 'success' },
    mysql: { label: t('datasource.types.mysql'), tone: 'warning' },
    postgres: { label: t('datasource.types.postgres'), tone: 'warning' },
    webdav: { label: t('datasource.types.webdav'), tone: 'inverse' },
    view: { label: t('datasource.types.view'), tone: 'success' }
  })
)

/** 卡片摘要行：一眼看清这个数据源指向哪里 */
function summarize(item: DataSource): string {
  const config = item.config
  const text = (key: string): string => (typeof config[key] === 'string' ? (config[key] as string) : '')
  switch (item.type) {
    case 'file': {
      const path = text('path')
      return path || t('datasource.notConfigured.path')
    }
    case 'api': {
      const method = (text('method') || 'GET').toUpperCase()
      return `${method} ${text('url') || t('datasource.notConfigured.url')}`
    }
    case 'sqlite': {
      const file = text('file')
      return file ? file.split(/[\\/]/).pop()! : t('datasource.notConfigured.file')
    }
    case 'mysql':
    case 'postgres':
      return `${text('user') || '?'}@${text('host') || '?'}:${Number(config.port) || (item.type === 'postgres' ? 5432 : 3306)}/${text('database') || '?'}`
    case 'webdav':
      return text('url') || t('datasource.notConfigured.url')
    case 'view': {
      const baseName = items.value.find((s) => s.id === config.baseSourceId)?.name
      const steps = Array.isArray(config.steps) ? config.steps.length : 0
      return `${baseName ?? config.baseSourceId ?? '?'} · ${t('datasource.view.stepCount', { n: steps })}`
    }
    default:
      return ''
  }
}

/* ---------------- 编辑表单 ---------------- */

interface DraftForm {
  id: string | null
  name: string
  type: DataSourceType
  /** file */
  path: string
  delimiter: string
  header: boolean
  sheet: string
  /** api */
  url: string
  method: 'GET' | 'POST'
  dataPath: string
  timeoutMs: string
  poll: boolean
  pollIntervalSec: string
  /** api 认证：凭据（Token/密码）走 secret 通道，不进 config */
  auth: 'none' | 'bearer' | 'basic'
  headers: KvRow[]
  /** sqlite */
  sqliteFile: string
  /** webdav（user/password/timeoutMs 与 api / SQL 类共用字段） */
  webdavUrl: string
  /** mysql / postgres */
  host: string
  port: string
  user: string
  database: string
  password: string
  /** sqlite / mysql / postgres 共用 */
  query: string
}

const editorOpen = ref(false)
const saving = ref(false)

// 用 ref 而不是 reactive：表单是一整块可整体重置的草稿（openCreate/openEdit 会 Object.assign 覆盖），
// 脚本内写 form.value.x，模板经 setup 代理自动解包仍写 form.x。
const form = ref<DraftForm>({
  id: null,
  name: '',
  type: 'file',
  path: '',
  delimiter: 'auto',
  header: true,
  sheet: '',
  url: '',
  webdavUrl: '',
  method: 'GET',
  dataPath: '',
  timeoutMs: '30000',
  poll: false,
  pollIntervalSec: '60',
  auth: 'none',
  headers: [],
  sqliteFile: '',
  host: '127.0.0.1',
  port: '3306',
  user: '',
  database: '',
  password: '',
  query: ''
})

const TYPE_OPTIONS = computed<Array<{ value: DataSourceType; label: string }>>(() => [
  { value: 'file', label: t('datasource.typeOptions.file') },
  { value: 'api', label: t('datasource.typeOptions.api') },
  { value: 'sqlite', label: t('datasource.typeOptions.sqlite') },
  { value: 'mysql', label: t('datasource.typeOptions.mysql') },
  { value: 'postgres', label: t('datasource.typeOptions.postgres') },
  { value: 'webdav', label: t('datasource.typeOptions.webdav') }
])

/* ---------------- 连接（Tableau 式：主源 + join 步骤链，落库为 view 类型） ---------------- */

interface ConnForm {
  id: string | null
  name: string
  baseSourceId: string
  steps: PreprocessStep[]
}

const connOpen = ref(false)
const connSaving = ref(false)
const connForm = ref<ConnForm>({ id: null, name: '', baseSourceId: '', steps: [] })

/** 连接候选 = 非主源自身 + 排除正在编辑的连接 */
const connBaseOptions = computed<Array<{ id: string; name: string; type: string }>>(() =>
  items.value
    .filter((s) => s.type !== 'view' && s.id !== connForm.value.id)
    .map((s) => ({ id: s.id, name: s.name, type: s.type }))
)

/** 连接器列表（非 view）；连接快照 = view 类型卡片，单独一区展示 */
const connectorItems = computed(() => items.value.filter((s) => s.type !== 'view'))
const connectionItems = computed(() => items.value.filter((s) => s.type === 'view'))

/** 主源列候选（StepChainEditor 的列下拉），主源变化即拉取 */
const connColumns = ref<string[]>([])
const connColumnsLoading = ref(false)
watch(
  () => connForm.value.baseSourceId,
  async (id) => {
    connColumns.value = []
    connPreview.value = null
    if (!id || !connOpen.value) return
    connColumnsLoading.value = true
    try {
      const p = await api.datasource.preview(id, 5)
      connColumns.value = p.columns
    } catch {
      connColumns.value = []
    } finally {
      connColumnsLoading.value = false
    }
  }
)

const connPreview = ref<DataSourcePreviewResult | null>(null)
const connPreviewing = ref(false)
const connPreviewError = ref('')
const connPreviewColumns = computed(() => connPreview.value?.columns ?? [])
const connPreviewDiags = computed<JoinDiagRow[]>(() => joinDiagRows(connPreview.value?.joinDiags ?? [], t))

/**
 * 步骤链完整性守卫（与主进程 zPreprocessStep 的 min(1) 约束同口径）：
 * 新加的 join 步骤 rightKey 还没选、derive 表达式还没写时是「未配完的草稿」，
 * 直接发 draftPreview 会被 zod 拒绝并回显一堆 issue JSON —— 不完整就不发，
 * 等配置补全后防抖 watch 自动重试。
 */
function stepReady(step: PreprocessStep): boolean {
  switch (step.op) {
    case 'derive':
      return step.expr.trim() !== '' && step.as.trim() !== ''
    case 'dedupe':
    case 'dropEmpty':
      return step.keys.length > 0 && step.keys.every((k) => k.trim() !== '')
    case 'rename':
      return Object.entries(step.map).every(([k, v]) => k.trim() !== '' && v.trim() !== '')
    case 'sort':
    case 'filterEx':
      return step.key.trim() !== ''
    case 'join':
      return step.rightDataSourceId !== '' && step.leftKey.trim() !== '' && step.rightKey.trim() !== ''
    default:
      return true
  }
}

const stepsIncomplete = computed(() => connForm.value.steps.some((s) => !stepReady(s)))

/** 主源/步骤链任一变化 → 300ms 防抖实时预览（走未落库草稿通道，与保存后同一执行核心） */
let connPreviewTimer = 0
watch(
  () => JSON.stringify({ base: connForm.value.baseSourceId, steps: connForm.value.steps }),
  () => {
    if (!connOpen.value || !connForm.value.baseSourceId) {
      connPreview.value = null
      return
    }
    window.clearTimeout(connPreviewTimer)
    connPreviewTimer = window.setTimeout(async () => {
      // 二次确认：防抖窗口内用户可能又改了步骤，仍不完整则静等下一轮
      if (stepsIncomplete.value) {
        connPreview.value = null
        return
      }
      connPreviewing.value = true
      connPreviewError.value = ''
      try {
        connPreview.value = await api.datasource.draftPreview({
          baseSourceId: connForm.value.baseSourceId,
          steps: connForm.value.steps,
          limit: 50
        })
      } catch (error) {
        connPreview.value = null
        connPreviewError.value = error instanceof Error ? error.message : String(error)
      } finally {
        connPreviewing.value = false
      }
    }, 300)
  }
)

function openConnCreate(): void {
  connForm.value = { id: null, name: '', baseSourceId: '', steps: [] }
  connPreview.value = null
  connPreviewError.value = ''
  connColumns.value = []
  connOpen.value = true
}

function openConnEdit(item: DataSource): void {
  const config = item.config
  connForm.value = {
    id: item.id,
    name: item.name,
    baseSourceId: typeof config.baseSourceId === 'string' ? config.baseSourceId : '',
    steps: Array.isArray(config.steps) ? (config.steps as PreprocessStep[]) : []
  }
  connPreview.value = null
  connPreviewError.value = ''
  // 直接拉主源列（watch 不触发——baseSourceId 从旧值到新值经 openConnCreate 已重置）
  if (connForm.value.baseSourceId) {
    void api.datasource
      .preview(connForm.value.baseSourceId, 5)
      .then((p) => (connColumns.value = p.columns))
      .catch(() => (connColumns.value = []))
  }
  connOpen.value = true
}

async function saveConn(): Promise<void> {
  if (!connForm.value.name.trim()) {
    ui.toast(t('datasource.connection.nameRequired'), 'warning')
    return
  }
  if (!connForm.value.baseSourceId) {
    ui.toast(t('datasource.connection.mainRequired'), 'warning')
    return
  }
  if (stepsIncomplete.value) {
    ui.toast(t('datasource.connection.stepsIncomplete'), 'warning')
    return
  }
  connSaving.value = true
  try {
    const config = { baseSourceId: connForm.value.baseSourceId, steps: connForm.value.steps }
    if (connForm.value.id) {
      await api.datasource.update({ id: connForm.value.id, name: connForm.value.name, config })
      ui.toast(t('datasource.connection.saved'), 'success')
    } else {
      await api.datasource.create({
        name: connForm.value.name,
        type: 'view',
        config,
        password: undefined
      })
      ui.toast(t('datasource.connection.saved'), 'success')
    }
    connOpen.value = false
    await refresh()
  } catch (saveError) {
    ui.toast(
      t('datasource.connection.saveFailed'),
      'danger',
      saveError instanceof Error ? saveError.message : String(saveError)
    )
  } finally {
    connSaving.value = false
  }
}

/** 密码走 secret 通道的类型（与主进程 isPasswordType 对齐；api 的 Token 同通道） */
const isSecretType = (type: DataSourceType): boolean =>
  type === 'mysql' || type === 'postgres' || type === 'webdav' || type === 'api'

/** 切换类型：清空测试结果；SQL 类间切换时把端口换成本类型默认值（避免拿 3306 连 PG） */
function onTypeChange(): void {
  testResult.value = null
  const fallback = form.value.type === 'postgres' ? '5432' : '3306'
  if (form.value.port === '3306' || form.value.port === '5432') form.value.port = fallback
}

const DELIMITER_OPTIONS = computed(() => [
  { value: 'auto', label: t('datasource.form.delimiterAuto') },
  { value: ',', label: t('datasource.form.delimiterComma') },
  { value: ';', label: t('datasource.form.delimiterSemicolon') },
  { value: '\t', label: t('datasource.form.delimiterTab') }
])

const METHOD_OPTIONS = [
  { value: 'GET', label: 'GET' },
  { value: 'POST', label: 'POST' }
]

/** api 认证方式：凭据（Token/密码）不进 config，走 secret 通道 */
const AUTH_OPTIONS = computed(() => [
  { value: 'none', label: t('datasource.form.authNone') },
  { value: 'bearer', label: t('datasource.form.authBearer') },
  { value: 'basic', label: t('datasource.form.authBasic') }
])

/** 请求头键列常用候选（AutoComplete 下拉） */
const HEADER_SUGGESTIONS = ['Authorization', 'Content-Type', 'Accept', 'User-Agent', 'X-Api-Key']

function openCreate(): void {
  Object.assign(form.value, {
    id: null,
    name: '',
    type: 'file',
    path: '',
    delimiter: 'auto',
    header: true,
    sheet: '',
    url: '',
    webdavUrl: '',
    method: 'GET',
    dataPath: '',
    timeoutMs: '30000',
    poll: false,
    pollIntervalSec: '60',
    auth: 'none',
    headers: [],
    sqliteFile: '',
    host: '127.0.0.1',
    port: '3306',
    user: '',
    database: '',
    password: '',
    query: ''
  })
  testResult.value = null
  editorOpen.value = true
}

function openEdit(item: DataSource): void {
  // view 类型走连接编辑（Tableau 式向导），不进连接器表单
  if (item.type === 'view') {
    openConnEdit(item)
    return
  }
  const config = item.config
  const text = (key: string): string => (typeof config[key] === 'string' ? (config[key] as string) : '')
  Object.assign(form.value, {
    id: item.id,
    name: item.name,
    type: item.type,
    path: text('path'),
    delimiter: text('delimiter') || 'auto',
    header: config.header !== false,
    sheet: text('sheet'),
    url: text('url'),
    webdavUrl: text('url'),
    method: (text('method') || 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET',
    dataPath: text('dataPath'),
    timeoutMs: String(Number(config.timeoutMs) || 30000),
    poll: config.poll === true,
    pollIntervalSec: String(Number(config.pollIntervalSec) || 60),
    auth: ['bearer', 'basic'].includes(text('auth')) ? (text('auth') as 'bearer' | 'basic') : 'none',
    headers: Array.isArray(config.headers)
      ? (config.headers as Array<{ key?: unknown; value?: unknown }>).map((row) => ({
          key: typeof row?.key === 'string' ? row.key : '',
          value: typeof row?.value === 'string' ? row.value : ''
        }))
      : [],
    sqliteFile: text('file'),
    host: text('host') || '127.0.0.1',
    port: String(Number(config.port) || (item.type === 'postgres' ? 5432 : 3306)),
    user: text('user'),
    database: text('database'),
    // 密码不回显：留空 = 保持原密码
    password: '',
    query: text('query')
  })
  testResult.value = null
  editorOpen.value = true
}

/** 组装当前表单对应的 config（不含密码；密码单独走 secret 通道） */
function buildConfig(): Record<string, unknown> {
  switch (form.value.type) {
    case 'file':
      return { path: form.value.path, delimiter: form.value.delimiter, header: form.value.header, sheet: form.value.sheet }
    case 'api':
      return {
        url: form.value.url,
        method: form.value.method,
        headers: form.value.headers.filter((row) => row.key.trim()),
        auth: form.value.auth,
        user: form.value.auth === 'basic' ? form.value.user : undefined,
        dataPath: form.value.dataPath,
        timeoutMs: Math.max(1000, Number(form.value.timeoutMs) || 30000),
        // 轮询间隔主进程有 30s 下限校验，这里也挡一道
        poll: form.value.poll,
        pollIntervalSec: Math.max(30, Number(form.value.pollIntervalSec) || 60)
      }
    case 'sqlite':
      return { file: form.value.sqliteFile, query: form.value.query }
    case 'mysql':
      return {
        host: form.value.host,
        port: Math.max(1, Number(form.value.port) || 3306),
        user: form.value.user,
        database: form.value.database,
        query: form.value.query
      }
    case 'postgres':
      return {
        host: form.value.host,
        port: Math.max(1, Number(form.value.port) || 5432),
        user: form.value.user,
        database: form.value.database,
        query: form.value.query
      }
    case 'webdav':
      return {
        url: form.value.webdavUrl,
        user: form.value.user,
        timeoutMs: Math.max(1000, Number(form.value.timeoutMs) || 30000)
      }
    default:
      return {}
  }
}

function validateDraft(): string | null {
  if (!form.value.name.trim()) return t('datasource.validate.name')
  switch (form.value.type) {
    case 'file':
      return form.value.path.trim() ? null : t('datasource.validate.pickFile')
    case 'api':
      return /^https?:\/\//i.test(form.value.url.trim()) ? null : t('datasource.validate.urlPrefix')
    case 'webdav':
      return /^https?:\/\//i.test(form.value.webdavUrl.trim()) ? null : t('datasource.validate.urlPrefix')
    case 'sqlite':
      if (!form.value.sqliteFile.trim()) return t('datasource.validate.pickSqliteFile')
      return form.value.query.trim() ? null : t('datasource.validate.query')
    case 'mysql':
    case 'postgres':
      if (!form.value.user.trim()) return t('datasource.validate.user')
      if (!form.value.database.trim()) return t('datasource.validate.database')
      return form.value.query.trim() ? null : t('datasource.validate.query')
    default:
      return null
  }
}

async function save(): Promise<void> {
  const error = validateDraft()
  if (error) {
    ui.toast(error, 'warning')
    return
  }
  saving.value = true
  try {
    const config = buildConfig()
    if (form.value.id) {
      const password = isSecretType(form.value.type) ? (form.value.password ? form.value.password : undefined) : undefined
      await api.datasource.update({ id: form.value.id, name: form.value.name, config, password })
      ui.toast(t('datasource.toast.updated'), 'success')
    } else {
      const password = isSecretType(form.value.type) ? form.value.password || undefined : undefined
      await api.datasource.create({ name: form.value.name, type: form.value.type, config, password })
      ui.toast(t('datasource.toast.created'), 'success')
    }
    editorOpen.value = false
    await refresh()
  } catch (saveError) {
    ui.toast(t('datasource.toast.saveFailed'), 'danger', saveError instanceof Error ? saveError.message : String(saveError))
  } finally {
    saving.value = false
  }
}

/* ---------------- 测试 / 预览 ---------------- */

const testing = ref(false)
const testResult = ref<DataSourceTestResult | null>(null)

async function testDraft(): Promise<void> {
  const error = validateDraft()
  if (error) {
    ui.toast(error, 'warning')
    return
  }
  testing.value = true
  testResult.value = null
  try {
    // 密码/Token 留空且是编辑既有数据源时传 undefined：主进程用已存密文测试，
    // 不必重新输入密码；新建草稿传 null（无密可解）
    const password = isSecretType(form.value.type)
      ? form.value.password || (form.value.id ? undefined : null)
      : null
    const result = await api.datasource.test({
      type: form.value.type,
      config: buildConfig(),
      password
    })
    testResult.value = result
    if (form.value.id) {
      // 健康徽标：把这次测试结果回写到卡片（失败不打断表单流程）
      void api.datasource
        .reportTest({ id: form.value.id, ok: result.ok, message: result.message, latencyMs: result.latencyMs })
        .then(() => refresh())
        .catch(() => undefined)
    }
  } catch (testError) {
    testResult.value = {
      ok: false,
      message: testError instanceof Error ? testError.message : String(testError),
      latencyMs: 0
    }
  } finally {
    testing.value = false
  }
}

const previewOpen = ref(false)
const previewing = ref(false)
const preview = ref<DataSourcePreviewResult | null>(null)
const previewName = ref('')

async function openPreview(item: DataSource): Promise<void> {
  previewName.value = item.name
  previewOpen.value = true
  previewing.value = true
  preview.value = null
  filterModel.value = {}
  try {
    preview.value = await api.datasource.preview(item.id, 50)
  } catch (error) {
    ui.toast(t('datasource.toast.previewFailed'), 'danger', error instanceof Error ? error.message : String(error))
    previewOpen.value = false
  } finally {
    previewing.value = false
  }
}

function cellText(value: unknown): string {
  if (value === null || value === undefined) return ''
  return String(value)
}

const previewColumns = computed(() => preview.value?.columns ?? [])

/* ---------------- view 预览：join 诊断（管道回传，格式化与卡片抽屉同源） ---------------- */

const previewJoinDiags = computed<JoinDiagRow[]>(() => joinDiagRows(preview.value?.joinDiags ?? [], t))

/* ---------------- 预览增强：列类型徽标 / 排序 / 列级筛选 ---------------- */

/** 逐列类型推断（预览数据到达时算一次；表头徽标与数值列右对齐共用） */
const columnTypes = computed<Record<string, PreviewColumnType>>(() =>
  inferColumnTypes(previewColumns.value, preview.value?.rows ?? [])
)

const TYPE_I18N: Record<PreviewColumnType, string> = {
  boolean: 'datasource.preview.typeBool',
  temporal: 'datasource.preview.typeDate',
  numeric: 'datasource.preview.typeNum',
  text: 'datasource.preview.typeText'
}

/** 类型徽标短标（表头列名右侧） */
function typeTag(col: string): string {
  return t(TYPE_I18N[columnTypes.value[col] ?? 'text'])
}

/** 数值列单元格右对齐（tabular-nums 同款阅读习惯） */
function isNumericCol(col: string): boolean {
  return columnTypes.value[col] === 'numeric'
}

/** 列级筛选模型（field → 过滤词；PrimeVue filter row 双向绑定） */
const filterModel = ref<Record<string, string>>({})

/** 是否有任一列正在筛选（决定行数提示是否显示「筛选后 N 行」） */
const hasActiveFilter = computed(() => Object.values(filterModel.value).some((v) => v))

/** 按当前筛选词模拟 contains 过滤后的行数（与 PrimeVue filterMode=contains 同口径） */
const filteredCount = computed(() => {
  const rows = preview.value?.rows ?? []
  const active = Object.entries(filterModel.value).filter(([, v]) => v)
  if (!active.length) return rows.length
  return rows.filter((row) =>
    active.every(([key, word]) => cellText(row[key]).toLowerCase().includes(String(word).toLowerCase()))
  ).length
})

/* ---------------- 删除 ---------------- */

/** 引用者类型词条：删除确认框里按「工作流 / 看板 / 报告 / 数据视图」标注来源 */
const REF_KIND_KEY: Record<DataSourceReference['kind'], string> = {
  workflow: 'datasource.remove.kindWorkflow',
  dashboard: 'datasource.remove.kindDashboard',
  report: 'datasource.remove.kindReport',
  view: 'datasource.remove.kindView'
}

async function askRemove(item: DataSource): Promise<void> {
  // 删除前引用检查：工作流 / 看板 / 报告 / 视图任一在用都提示（查询失败按无引用处理，不阻塞删除）
  let references: DataSourceReference[]
  try {
    references = await api.datasource.references(item.id)
  } catch {
    references = []
  }
  let message = t('datasource.remove.description', { name: item.name })
  if (references.length) {
    message +=
      '\n' +
      t('datasource.remove.references', { count: references.length }) +
      '\n' +
      references.map((ref) => `· [${t(REF_KIND_KEY[ref.kind])}] ${ref.name}`).join('\n')
  }
  removeTarget.value = item
  removeMessage.value = message
}

async function confirmRemove(): Promise<void> {
  const target = removeTarget.value
  if (!target) return
  removing.value = true
  try {
    await api.datasource.remove(target.id)
    ui.toast(t('datasource.toast.deleted'), 'neutral')
    removeTarget.value = null
    await refresh()
  } catch (error) {
    ui.toast(t('datasource.toast.removeFailed'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    removing.value = false
  }
}

/* ---------------- 文件浏览 ---------------- */

async function browseFile(kind: 'data' | 'sqlite'): Promise<void> {
  const filters =
    kind === 'sqlite'
      ? [{ name: t('datasource.pick.sqliteDb'), extensions: ['db', 'sqlite', 'sqlite3'] }]
      : [
          { name: t('datasource.pick.dataFiles'), extensions: ['csv', 'tsv', 'txt', 'json', 'xlsx', 'xls'] },
          { name: t('datasource.pick.allFiles'), extensions: ['*'] }
        ]
  const path = await api.app.pickFile({
    title: kind === 'sqlite' ? t('datasource.pick.pickSqlite') : t('datasource.pick.pickData'),
    filters
  })
  if (!path) return
  if (kind === 'sqlite') form.value.sqliteFile = path
  else {
    form.value.path = path
    if (!form.value.name.trim()) {
      const base = path.split(/[\\/]/).pop() ?? ''
      form.value.name = base.replace(/\.[^.]+$/, '')
    }
  }
}
</script>

<template>
  <div class="flex h-full min-w-0 flex-col">
    <ContextBar :title="t('datasource.title')" :subtitle="t('datasource.subtitle')">
      <template #actions>
        <UiButton variant="primary" size="sm" icon="sitemap" @click="openConnCreate()">{{ t('datasource.connection.create') }}</UiButton>
        <UiButton variant="secondary" size="sm" icon="plus" @click="openCreate()">{{ t('datasource.create') }}</UiButton>
      </template>
    </ContextBar>

    <div class="flex-1 overflow-auto px-[24px] pb-[24px] pt-[4px] scroll-area">
      <section class="max-w-[1080px]">
        <header class="mb-[var(--pad-panel-md)] mt-[8px] flex items-baseline gap-[8px]">
          <h2 class="m-0 text-[14px] font-600 text-1">{{ t('datasource.connectors') }}</h2>
          <span class="text-[11px] text-3">{{ items.length }}</span>
          <span class="text-[11px] text-3">{{ t('datasource.connectorsHint') }}</span>
        </header>

        <div v-if="connectorItems.length" class="grid gap-[var(--pad-panel-md)] grid-cols-[repeat(auto-fill,minmax(320px,1fr))]">
          <article
            v-for="item in connectorItems"
            :key="item.id"
            class="flex flex-col gap-[8px] rounded-[var(--r-card)] bg-subtle px-[16px] py-[var(--pad-row)]"
          >
            <div class="flex min-w-0 items-center gap-[8px]">
              <span class="inline-flex h-[28px] w-[28px] flex-none items-center justify-center rounded-[var(--r-field)] bg-recessed text-2"><UiIcon name="database" /></span>
              <span class="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap text-[13px] font-600 text-[var(--text-primary)]" :title="item.name">{{ item.name }}</span>
              <UiBadge :tone="TYPE_META[item.type].tone" size="sm">{{ TYPE_META[item.type].label }}</UiBadge>
            </div>
            <p class="m-0 overflow-hidden text-ellipsis whitespace-nowrap text-[11px] leading-[1.5] text-2">{{ summarize(item) }}</p>
            <p class="m-0 font-[var(--font-mono)] text-[11px] text-3">
              <span v-if="isSecretType(item.type) && item.hasPassword">{{ t('datasource.passwordSaved') }} · </span>
              {{ t('datasource.updatedAt', { time: item.updatedAt.slice(0, 16).replace('T', ' ') }) }}
            </p>
            <p
              v-if="item.lastTestAt"
              class="m-0 overflow-hidden text-ellipsis whitespace-nowrap text-[11px] leading-[1.5]"
              :class="item.lastTestOk ? 'text-[var(--state-success)]' : 'text-[var(--state-danger)]'"
              :title="item.lastTestMessage ?? ''"
            >
              <span>{{ item.lastTestOk ? '✓' : '✕' }}</span>
              {{
                item.lastTestOk
                  ? t('datasource.health.ok', { ms: item.lastTestLatencyMs ?? 0 })
                  : item.lastTestMessage
              }}
              · {{ t('datasource.health.at', { time: item.lastTestAt.slice(0, 16).replace('T', ' ') }) }}
            </p>
            <div class="mt-[2px] flex gap-[8px]">
              <UiButton variant="secondary" size="sm" @click="openPreview(item)">{{ t('datasource.actions.preview') }}</UiButton>
              <UiButton variant="secondary" size="sm" @click="openEdit(item)">{{ t('datasource.actions.edit') }}</UiButton>
              <UiButton variant="ghost" size="sm" class="text-[var(--state-danger)]" @click="askRemove(item)">
                {{ t('datasource.actions.delete') }}
              </UiButton>
            </div>
          </article>
        </div>

        <div v-else-if="!loading && !connectionItems.length" class="py-[32px]">
          <UiEmpty
            icon="database"
            :title="t('datasource.empty.title')"
            :description="t('datasource.empty.description')"
          >
            <UiButton variant="secondary" size="sm" icon="plus" @click="openCreate()">{{ t('datasource.create') }}</UiButton>
          </UiEmpty>
        </div>

        <!-- 连接快照区（Tableau 式连接，view 类型；点击卡片编辑，预览看完整结果） -->
        <template v-if="connectionItems.length">
          <header class="mb-[var(--pad-panel-md)] mt-[24px] flex items-baseline gap-[8px]">
            <h2 class="m-0 text-[14px] font-600 text-1">{{ t('datasource.connection.sectionTitle') }}</h2>
            <span class="text-[11px] text-3">{{ connectionItems.length }}</span>
            <span class="text-[11px] text-3">{{ t('datasource.connection.sectionHint') }}</span>
          </header>
          <div class="grid gap-[var(--pad-panel-md)] grid-cols-[repeat(auto-fill,minmax(320px,1fr))]">
            <article
              v-for="item in connectionItems"
              :key="item.id"
              class="flex cursor-pointer flex-col gap-[8px] rounded-[var(--r-card)] bg-subtle px-[16px] py-[var(--pad-row)] transition-colors hover:bg-recessed"
              @click="openConnEdit(item)"
            >
              <div class="flex min-w-0 items-center gap-[8px]">
                <span class="inline-flex h-[28px] w-[28px] flex-none items-center justify-center rounded-[var(--r-field)] bg-recessed text-2"><UiIcon name="sitemap" /></span>
                <span class="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap text-[13px] font-600 text-[var(--text-primary)]" :title="item.name">{{ item.name }}</span>
                <UiBadge tone="success" size="sm">{{ t('datasource.types.view') }}</UiBadge>
              </div>
              <p class="m-0 overflow-hidden text-ellipsis whitespace-nowrap text-[11px] leading-[1.5] text-2">{{ summarize(item) }}</p>
              <p class="m-0 font-[var(--font-mono)] text-[11px] text-3">
                {{ t('datasource.updatedAt', { time: item.updatedAt.slice(0, 16).replace('T', ' ') }) }}
              </p>
              <div class="mt-[2px] flex gap-[8px]" @click.stop>
                <UiButton variant="secondary" size="sm" @click="openPreview(item)">{{ t('datasource.actions.preview') }}</UiButton>
                <UiButton variant="secondary" size="sm" @click="openConnEdit(item)">{{ t('datasource.connection.edit') }}</UiButton>
                <UiButton variant="ghost" size="sm" class="text-[var(--state-danger)]" @click="askRemove(item)">
                  {{ t('datasource.actions.delete') }}
                </UiButton>
              </div>
            </article>
          </div>
        </template>
      </section>
    </div>

    <!-- 新建 / 编辑 -->
    <UiDialog
      :open="editorOpen"
      :title="form.id ? t('datasource.form.editTitle') : t('datasource.form.createTitle')"
      :width="560"
      @close="editorOpen = false"
    >
      <div class="flex flex-col gap-[4px]">
        <div class="grid grid-cols-2 gap-[var(--pad-panel-md)]">
          <UiField :label="t('datasource.form.name')" required>
            <UiInput v-model="form.name" block :placeholder="t('datasource.form.namePlaceholder')" />
          </UiField>
          <UiField :label="t('datasource.form.type')" required :hint="t('datasource.form.typeHint')">
            <UiSelect
              v-model="form.type"
              block
              :options="TYPE_OPTIONS"
              :disabled="Boolean(form.id)"
              @update:model-value="onTypeChange()"
            />
          </UiField>
        </div>

        <!-- file -->
        <template v-if="form.type === 'file'">
          <UiField :label="t('datasource.form.filePath')" required>
            <div class="flex items-center gap-[8px]">
              <UiInput v-model="form.path" block placeholder="D:\data\orders.csv" class="flex-1" />
              <UiButton variant="secondary" size="sm" @click="browseFile('data')">{{ t('datasource.form.browse') }}</UiButton>
            </div>
          </UiField>
          <div class="grid grid-cols-2 gap-[var(--pad-panel-md)]">
            <UiField :label="t('datasource.form.delimiter')" :hint="t('datasource.form.delimiterHint')">
              <UiSelect v-model="form.delimiter" block :options="DELIMITER_OPTIONS" />
            </UiField>
            <UiField :label="t('datasource.form.header')">
              <UiToggle v-model="form.header" />
            </UiField>
          </div>
          <UiField :label="t('datasource.form.sheet')" :hint="t('datasource.form.sheetHint')">
            <UiInput v-model="form.sheet" block placeholder="Sheet1" />
          </UiField>
        </template>

        <!-- api -->
        <template v-else-if="form.type === 'api'">
          <div class="grid grid-cols-2 gap-[var(--pad-panel-md)]">
            <UiField :label="t('datasource.form.method')">
              <UiSelect v-model="form.method" block :options="METHOD_OPTIONS" />
            </UiField>
            <UiField :label="t('datasource.form.timeout')">
              <UiInput v-model="form.timeoutMs" block type="number" />
            </UiField>
          </div>
          <UiField :label="t('datasource.form.url')" required>
            <UiInput v-model="form.url" block placeholder="https://api.example.com/items" />
          </UiField>
          <UiField :label="t('datasource.form.dataPath')" :hint="t('datasource.form.dataPathHint')">
            <UiInput v-model="form.dataPath" block placeholder="$.data.items" />
          </UiField>
          <div class="grid grid-cols-2 gap-[var(--pad-panel-md)]">
            <UiField :label="t('datasource.form.poll')" :hint="t('datasource.form.pollHint')">
              <UiToggle v-model="form.poll" />
            </UiField>
            <UiField v-if="form.poll" :label="t('datasource.form.pollInterval')" :hint="t('datasource.form.pollIntervalHint')">
              <UiInput v-model="form.pollIntervalSec" block type="number" />
            </UiField>
          </div>
          <div class="grid grid-cols-2 gap-[var(--pad-panel-md)]">
            <UiField :label="t('datasource.form.auth')">
              <UiSelect v-model="form.auth" block :options="AUTH_OPTIONS" />
            </UiField>
            <UiField v-if="form.auth === 'basic'" :label="t('datasource.form.authUser')">
              <UiInput v-model="form.user" block placeholder="user" />
            </UiField>
          </div>
          <UiField
            v-if="form.auth !== 'none'"
            :label="t('datasource.form.token')"
            :hint="form.id ? t('datasource.form.passwordHintEdit') : t('datasource.form.passwordHintCreate')"
          >
            <UiInput v-model="form.password" block type="password" placeholder="••••••••" />
          </UiField>
          <UiField :label="t('datasource.form.headers')" :hint="t('datasource.form.headersHint')">
            <KeyValueEditor v-model="form.headers" :key-suggestions="HEADER_SUGGESTIONS" />
          </UiField>
        </template>

        <!-- webdav：GET 拉取远端文件，按扩展名解析（csv/tsv/txt/json/xlsx/xls） -->
        <template v-else-if="form.type === 'webdav'">
          <UiField :label="t('datasource.form.webdavUrl')" required :hint="t('datasource.form.webdavUrlHint')">
            <UiInput v-model="form.webdavUrl" block placeholder="https://dav.example.com/dav/reports/orders.csv" />
          </UiField>
          <div class="grid grid-cols-2 gap-[var(--pad-panel-md)]">
            <UiField :label="t('datasource.form.webdavUser')" :hint="t('datasource.form.webdavUserHint')">
              <UiInput v-model="form.user" block placeholder="anonymous" />
            </UiField>
            <UiField :label="t('datasource.form.timeout')">
              <UiInput v-model="form.timeoutMs" block type="number" />
            </UiField>
          </div>
          <UiField
            :label="t('datasource.form.password')"
            :hint="form.id ? t('datasource.form.passwordHintEdit') : t('datasource.form.passwordHintCreate')"
          >
            <UiInput v-model="form.password" block type="password" placeholder="••••••••" />
          </UiField>
        </template>

        <!-- sqlite -->
        <template v-else-if="form.type === 'sqlite'">
          <UiField :label="t('datasource.form.sqliteFile')" required>
            <div class="flex items-center gap-[8px]">
              <UiInput v-model="form.sqliteFile" block placeholder="D:\data\app.db" class="flex-1" />
              <UiButton variant="secondary" size="sm" @click="browseFile('sqlite')">{{ t('datasource.form.browse') }}</UiButton>
            </div>
          </UiField>
          <UiField :label="t('datasource.form.query')" required :hint="t('datasource.form.queryHint')">
            <UiInput v-model="form.query" block multiline :rows="3" placeholder="SELECT id, name FROM users LIMIT 100" />
          </UiField>
        </template>

        <!-- mysql / postgres：连接字段完全同构，共用同一套表单 -->
        <template v-else>
          <div class="grid grid-cols-2 gap-[var(--pad-panel-md)]">
            <UiField :label="t('datasource.form.host')">
              <UiInput v-model="form.host" block placeholder="127.0.0.1" />
            </UiField>
            <UiField :label="t('datasource.form.port')">
              <UiInput v-model="form.port" block type="number" />
            </UiField>
          </div>
          <div class="grid grid-cols-2 gap-[var(--pad-panel-md)]">
            <UiField :label="t('datasource.form.user')" required>
              <UiInput v-model="form.user" block placeholder="root" />
            </UiField>
            <UiField :label="t('datasource.form.database')" required>
              <UiInput v-model="form.database" block placeholder="shop" />
            </UiField>
          </div>
          <UiField
            :label="t('datasource.form.password')"
            :hint="form.id ? t('datasource.form.passwordHintEdit') : t('datasource.form.passwordHintCreate')"
          >
            <UiInput v-model="form.password" block type="password" placeholder="••••••••" />
          </UiField>
          <UiField :label="t('datasource.form.query')" required :hint="t('datasource.form.queryHint')">
            <UiInput v-model="form.query" block multiline :rows="3" placeholder="SELECT id, title FROM orders LIMIT 100" />
          </UiField>
        </template>

        <!-- 测试结果 -->
        <p
          v-if="testResult"
          class="mt-[8px] rounded-[var(--r-field)] px-[var(--pad-panel-sm)] py-[8px] text-[11px] leading-[1.5]"
          :class="testResult.ok
            ? 'bg-[var(--state-success-tint)] text-[var(--state-success)]'
            : 'bg-[var(--state-danger-tint)] text-[var(--state-danger)]'"
        >
          {{ testResult.ok ? '✓' : '✕' }} {{ testResult.message }}
          <span v-if="testResult.latencyMs" class="font-[var(--font-mono)]">{{ t('datasource.preview.latency', { ms: testResult.latencyMs }) }}</span>
        </p>
      </div>

      <template #footer>
        <div class="flex items-center gap-[8px]">
          <UiButton variant="secondary" :loading="testing" @click="testDraft()">{{ t('datasource.form.testConnection') }}</UiButton>
          <span class="flex-1" />
          <UiButton variant="ghost" :disabled="saving" @click="editorOpen = false">{{ t('datasource.form.cancel') }}</UiButton>
          <UiButton variant="primary" :loading="saving" @click="save()">
            {{ form.id ? t('datasource.form.saveChanges') : t('datasource.form.create') }}
          </UiButton>
        </div>
      </template>
    </UiDialog>

    <!-- 建立连接（Tableau 式）：主源 + 连接步骤链 + 实时预览 -->
    <UiDialog
      :open="connOpen"
      :title="connForm.id ? t('datasource.connection.editTitle') : t('datasource.connection.createTitle')"
      :width="1100"
      @close="connOpen = false"
    >
      <div class="flex flex-col gap-[10px]">
        <div class="grid grid-cols-2 gap-[var(--pad-panel-md)]">
          <UiField :label="t('datasource.connection.nameField')" required>
            <UiInput v-model="connForm.name" block :placeholder="t('datasource.connection.namePlaceholder')" />
          </UiField>
          <UiField :label="t('datasource.connection.mainSource')" required :hint="t('datasource.connection.mainSourceHint')">
            <UiSelect
              v-model="connForm.baseSourceId"
              block
              :options="connBaseOptions.map((s) => ({ label: `${s.name}（${t(`datasource.types.${s.type}`)}）`, value: s.id }))"
            />
          </UiField>
        </div>
        <div v-if="connColumnsLoading" class="text-[11px] text-3">{{ t('datasource.view.loadingColumns') }}</div>
        <UiField :label="t('datasource.connection.stepsLabel')" :hint="t('datasource.connection.stepsHint')">
          <StepChainEditor
            :steps="connForm.steps"
            :columns="connColumns"
            :sources="connBaseOptions"
            @update:steps="(s) => (connForm.steps = s)"
          />
        </UiField>
        <!-- 实时预览：0.3s 防抖走未落库草稿通道，保存前后同一执行核心 -->
        <div class="flex flex-col gap-[6px] rounded-[var(--r-field)] border border-[var(--border-subtle)] px-[var(--pad-panel-sm)] py-[10px]">
          <div class="flex items-baseline gap-[8px]">
            <span class="text-[12px] font-600 text-1">{{ t('datasource.connection.preview') }}</span>
            <span v-if="connPreview" class="text-[11px] text-3">
              {{ t('datasource.preview.total', { total: connPreview.total }) }} · {{ t('datasource.connection.colCount', { n: connPreviewColumns.length }) }}
            </span>
            <span class="flex-1" />
            <span v-if="connPreviewing" class="text-[11px] text-3">{{ t('datasource.preview.loading') }}</span>
          </div>
          <div v-if="connPreviewDiags.length" class="flex flex-col gap-[4px]">
            <div class="text-[11px] font-600" style="color: var(--text-secondary)">{{ t('datasource.connection.joinDiagTitle') }}</div>
            <div v-for="(d, i) in connPreviewDiags" :key="i" class="text-[11px] leading-snug">
              <span
                class="font-600"
                :style="{ color: d.tone === 'danger' ? 'var(--state-danger, #dc2626)' : d.tone === 'warning' ? 'var(--state-warning, #d97706)' : 'var(--text-secondary)' }"
              >{{ d.label }}</span>
              <span style="color: var(--text-tertiary, var(--text-secondary))"> · {{ d.detail }}</span>
            </div>
          </div>
          <div v-if="connPreviewError" class="rounded-[var(--r-field)] bg-[var(--state-danger-tint)] px-[var(--pad-panel-sm)] py-[6px] text-[11px] text-[var(--state-danger)]">
            ✕ {{ t('datasource.connection.previewFailed') }}：{{ connPreviewError }}
          </div>
          <p v-if="!connForm.baseSourceId" class="m-0 py-[12px] text-center text-[12px] text-3">{{ t('datasource.connection.previewEmpty') }}</p>
          <p v-else-if="stepsIncomplete" class="m-0 py-[12px] text-center text-[12px] text-3">{{ t('datasource.connection.stepsIncompleteHint') }}</p>
          <div v-else-if="connPreview && connPreviewColumns.length" class="max-h-[280px] overflow-auto rounded-[var(--r-field)] border border-[var(--border-subtle)]">
            <table class="w-full border-collapse text-[11px]">
              <thead>
                <tr>
                  <th
                    v-for="col in connPreviewColumns"
                    :key="col"
                    class="sticky top-0 border-b border-[var(--border-default)] bg-[var(--surface-panel)] px-[8px] py-[6px] text-left font-600 text-2"
                  >
                    <span class="block max-w-[180px] truncate" :title="col">{{ col }}</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(row, rIdx) in connPreview.rows" :key="rIdx" class="border-b border-[var(--border-subtle)] last:border-b-0">
                  <td
                    v-for="col in connPreviewColumns"
                    :key="col"
                    class="max-w-[220px] truncate px-[8px] py-[5px] font-[var(--font-mono)] text-2"
                    :title="cellText(row[col])"
                  >
                    {{ cellText(row[col]) }}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <p v-else-if="!connPreviewing && connPreview && !connPreview.rows.length" class="m-0 py-[12px] text-center text-[12px] text-3">{{ t('datasource.preview.empty') }}</p>
        </div>
      </div>
      <template #footer>
        <div class="flex items-center gap-[8px]">
          <span class="flex-1" />
          <UiButton variant="ghost" :disabled="connSaving" @click="connOpen = false">{{ t('datasource.form.cancel') }}</UiButton>
          <UiButton variant="primary" :loading="connSaving" @click="saveConn()">
            {{ connForm.id ? t('datasource.form.saveChanges') : t('datasource.connection.create') }}
          </UiButton>
        </div>
      </template>
    </UiDialog>

    <!-- 预览 -->
    <UiDialog
      :open="previewOpen"
      :title="t('datasource.preview.title', { name: previewName })"
      :width="1200"
      @close="previewOpen = false"
    >
      <div v-if="previewing" class="m-0 px-0 py-[16px] text-center text-[12px] text-3">{{ t('datasource.preview.loading') }}</div>
      <template v-else-if="preview">
        <p class="m-0 mb-[8px] text-[11px] text-2">
          {{ t('datasource.preview.total', { total: preview.total }) }}<template v-if="preview.truncated">{{ t('datasource.preview.truncated', { count: preview.rows.length }) }}</template>
          <template v-if="hasActiveFilter"> · {{ t('datasource.preview.filtered', { count: filteredCount }) }}</template>
        </p>
        <!-- view 管道 join 诊断：连接质量（匹配率 / 未匹配 / 键重复）随预览一并回传 -->
        <div v-if="previewJoinDiags.length" class="mb-[8px] flex flex-col gap-[4px] rounded-[var(--r-field)] border border-[var(--border-subtle)] px-[var(--pad-panel-sm)] py-[8px]">
          <div class="text-[11px] font-600" style="color: var(--text-secondary)">{{ t('board.ppJoinDiagSection') }}</div>
          <div v-for="(d, i) in previewJoinDiags" :key="i" class="text-[11px] leading-snug">
            <span
              class="font-600"
              :style="{ color: d.tone === 'danger' ? 'var(--state-danger, #dc2626)' : d.tone === 'warning' ? 'var(--state-warning, #d97706)' : 'var(--text-secondary)' }"
            >{{ d.label }}</span>
            <span style="color: var(--text-tertiary, var(--text-secondary))"> · {{ d.detail }}</span>
          </div>
        </div>
        <!-- scrollable 模式表头是 sticky th，必须给不透明背景，否则行滚动时从表头底下透出 -->
        <DataTable
          v-model:filters="filterModel"
          :value="preview.rows"
          size="small"
          class="preview-table overflow-hidden rounded-[var(--r-field)]"
          scrollable
          scroll-height="70vh"
          filter-mode="lenient"
          :global-filter-fields="previewColumns"
        >
          <Column
            v-for="(column, cIdx) in previewColumns"
            :key="`${column}-${cIdx}`"
            :field="column"
            sortable
            :show-filter-menu="false"
            filter-match-mode="contains"
            style="min-width: 160px"
            :class="isNumericCol(column) ? 'text-right' : ''"
          >
            <!-- 不设 :header prop：v5 HeaderCell 会把 #header 插槽与 header prop 的 title span 同时渲染，列名出现两遍 -->
            <template #header>
              <div class="flex min-w-0 items-center gap-1">
                <span class="min-w-0 truncate" :title="column">{{ column }}</span>
                <span class="preview-type-tag flex-none">{{ typeTag(column) }}</span>
              </div>
            </template>
            <template #filter="{ filterModel: fm }">
              <UiInput
                :model-value="fm.value ?? ''"
                class="w-full"
                :placeholder="t('datasource.preview.filterPlaceholder')"
                @update:model-value="(v: string) => { fm.value = v }"
              />
            </template>
            <template #body="{ data }">
              <span class="inline-block max-w-[420px] overflow-hidden text-ellipsis whitespace-nowrap">{{ cellText(data[column]) }}</span>
            </template>
          </Column>
        </DataTable>
        <p v-if="!preview.rows.length" class="m-0 px-0 py-[16px] text-center text-[12px] text-3">{{ t('datasource.preview.empty') }}</p>
      </template>
    </UiDialog>

    <!-- 删除确认（自建 ConfirmDialog，与全应用一致） -->
    <ConfirmDialog
      :open="removeTarget !== null"
      :title="t('datasource.remove.title')"
      :description="removeMessage"
      :confirm-text="t('datasource.remove.confirm')"
      danger
      :busy="removing"
      @confirm="confirmRemove"
      @cancel="removeTarget = null"
    />

  </div>
</template>

<style scoped>
/* scrollable 模式的 sticky 表头必须有不透明背景：行从表头底下穿过时避免透叠（暗色主题尤其明显） */
.preview-table :deep(.p-datatable-thead > tr > th),
.preview-table :deep(.p-datatable-header-cell) {
  background: var(--surface-panel);
}
/* 表头底边线贴主题 hairline；sticky th 自带上圆角问题一并压掉 */
.preview-table :deep(.p-datatable-thead > tr > th) {
  border-bottom: 1px solid var(--border-default);
}
/* 类型徽标：小圆角描边 chip，跟 UiBadge neutral 同尺寸语义 */
.preview-type-tag {
  font-size: 10px;
  line-height: 1;
  padding: 2px 4px;
  border-radius: 4px;
  border: 1px solid var(--border-default);
  color: var(--text-tertiary, var(--text-secondary));
  font-weight: 500;
  white-space: nowrap;
}
/* 筛选行（filter row）也 sticky 于表头之下，同样要吃不透明背景 */
.preview-table :deep(.p-datatable-filter-row .p-datatable-header-cell),
.preview-table :deep(tr.p-datatable-filter-row > td) {
  background: var(--surface-panel);
}
/* 数值列筛选输入右对齐跟单元格一致 */
.preview-table :deep(.text-right input) {
  text-align: right;
}
/* 表头收缩链路：th → header-content 都允许收缩，列名 truncate 才生效
   （否则 CJK 列名在窄列下逐字换行竖排）；插槽容器不拉伸，
   徽标与排序图标（header-content 内紧跟插槽）自然贴在字段名旁 */
.preview-table :deep(.p-datatable-thead th) {
  overflow: hidden;
}
.preview-table :deep(.p-datatable-column-header-content) {
  min-width: 0;
  overflow: hidden;
}
/* 排序图标不参与收缩、不换行，贴在类型徽标后 */
.preview-table :deep(.p-datatable-thead .p-datatable-sort-icon) {
  flex: none;
}
</style>
