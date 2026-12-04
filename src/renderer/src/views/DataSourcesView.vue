<script setup lang="ts">
/**
 * M7 数据源管理页（开发文档 4.7 / 6.7）。
 * 类型：file（CSV/JSON/Excel）/ api（HTTP 拉取）/ sqlite / mysql / postgres / webdav。
 * 安全：SQL 类密码只在保存时经 safeStorage 加密落盘，回显只提示「已设置」。
 */
import type { DataSource, DataSourceType } from '@shared/types'
import type { DataSourcePreviewResult, DataSourceTestResult } from '@shared/api'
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
    webdav: { label: t('datasource.types.webdav'), tone: 'inverse' }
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

/* ---------------- 删除 ---------------- */

async function askRemove(item: DataSource): Promise<void> {
  // 删除前引用检查：仍被工作流引用时在确认框里追加提示（查询失败按无引用处理，不阻塞删除）
  let references: Array<{ workflowId: string; workflowName: string }>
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
      references.map((ref) => `· ${ref.workflowName}`).join('\n')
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
        <UiButton variant="primary" size="sm" icon="plus" @click="openCreate()">{{ t('datasource.create') }}</UiButton>
      </template>
    </ContextBar>

    <div class="flex-1 overflow-auto px-[24px] pb-[24px] pt-[4px] scroll-area">
      <section class="max-w-[1080px]">
        <header class="mb-[var(--pad-panel-md)] mt-[8px] flex items-baseline gap-[8px]">
          <h2 class="m-0 text-[14px] font-600 text-1">{{ t('datasource.connectors') }}</h2>
          <span class="text-[11px] text-3">{{ items.length }}</span>
          <span class="text-[11px] text-3">{{ t('datasource.connectorsHint') }}</span>
        </header>

        <div v-if="items.length" class="grid gap-[var(--pad-panel-md)] grid-cols-[repeat(auto-fill,minmax(320px,1fr))]">
          <article
            v-for="item in items"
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

        <div v-else-if="!loading" class="py-[32px]">
          <UiEmpty
            icon="database"
            :title="t('datasource.empty.title')"
            :description="t('datasource.empty.description')"
          >
            <UiButton variant="primary" size="sm" icon="plus" @click="openCreate()">{{ t('datasource.create') }}</UiButton>
          </UiEmpty>
        </div>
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

    <!-- 预览 -->
    <UiDialog
      :open="previewOpen"
      :title="t('datasource.preview.title', { name: previewName })"
      :width="860"
      @close="previewOpen = false"
    >
      <div v-if="previewing" class="m-0 px-0 py-[16px] text-center text-[12px] text-3">{{ t('datasource.preview.loading') }}</div>
      <template v-else-if="preview">
        <p class="m-0 mb-[8px] text-[11px] text-2">
          {{ t('datasource.preview.total', { total: preview.total }) }}<template v-if="preview.truncated">{{ t('datasource.preview.truncated', { count: preview.rows.length }) }}</template>
        </p>
        <DataTable :value="preview.rows" size="small" class="overflow-hidden rounded-[var(--r-field)]" scrollable scroll-height="380px">
          <Column
            v-for="column in previewColumns"
            :key="column"
            :field="column"
            :header="column"
            style="min-width: 140px"
          >
            <template #body="{ data }">
              <span class="inline-block max-w-[320px] overflow-hidden text-ellipsis whitespace-nowrap">{{ cellText(data[column]) }}</span>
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
