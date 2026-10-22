<script setup lang="ts">
/**
 * M7 数据源管理页（开发文档 4.7 / 6.7）。
 * 类型：file（CSV/JSON/Excel）/ api（HTTP 拉取）/ sqlite / mysql。
 * 安全：mysql 密码只在保存时经 safeStorage 加密落盘，回显只提示「已设置」。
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
import ConfirmDialog from '@/components/common/ConfirmDialog.vue'

const { t } = useI18n()
const ui = useUiStore()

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
    mysql: { label: t('datasource.types.mysql'), tone: 'warning' }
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
      return `${text('user') || '?'}@${text('host') || '?'}:${Number(config.port) || 3306}/${text('database') || '?'}`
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
  /** sqlite */
  sqliteFile: string
  /** mysql */
  host: string
  port: string
  user: string
  database: string
  password: string
  /** sqlite / mysql 共用 */
  query: string
}

const editorOpen = ref(false)
const saving = ref(false)

const form = reactive<DraftForm>({
  id: null,
  name: '',
  type: 'file',
  path: '',
  delimiter: 'auto',
  header: true,
  sheet: '',
  url: '',
  method: 'GET',
  dataPath: '',
  timeoutMs: '30000',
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
  { value: 'mysql', label: t('datasource.typeOptions.mysql') }
])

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

function openCreate(): void {
  Object.assign(form, {
    id: null,
    name: '',
    type: 'file',
    path: '',
    delimiter: 'auto',
    header: true,
    sheet: '',
    url: '',
    method: 'GET',
    dataPath: '',
    timeoutMs: '30000',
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
  Object.assign(form, {
    id: item.id,
    name: item.name,
    type: item.type,
    path: text('path'),
    delimiter: text('delimiter') || 'auto',
    header: config.header !== false,
    sheet: text('sheet'),
    url: text('url'),
    method: (text('method') || 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET',
    dataPath: text('dataPath'),
    timeoutMs: String(Number(config.timeoutMs) || 30000),
    sqliteFile: text('file'),
    host: text('host') || '127.0.0.1',
    port: String(Number(config.port) || 3306),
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
  switch (form.type) {
    case 'file':
      return { path: form.path, delimiter: form.delimiter, header: form.header, sheet: form.sheet }
    case 'api':
      return {
        url: form.url,
        method: form.method,
        dataPath: form.dataPath,
        timeoutMs: Math.max(1000, Number(form.timeoutMs) || 30000)
      }
    case 'sqlite':
      return { file: form.sqliteFile, query: form.query }
    case 'mysql':
      return {
        host: form.host,
        port: Math.max(1, Number(form.port) || 3306),
        user: form.user,
        database: form.database,
        query: form.query
      }
    default:
      return {}
  }
}

function validateDraft(): string | null {
  if (!form.name.trim()) return t('datasource.validate.name')
  switch (form.type) {
    case 'file':
      return form.path.trim() ? null : t('datasource.validate.pickFile')
    case 'api':
      return /^https?:\/\//i.test(form.url.trim()) ? null : t('datasource.validate.urlPrefix')
    case 'sqlite':
      if (!form.sqliteFile.trim()) return t('datasource.validate.pickSqliteFile')
      return form.query.trim() ? null : t('datasource.validate.query')
    case 'mysql':
      if (!form.user.trim()) return t('datasource.validate.user')
      if (!form.database.trim()) return t('datasource.validate.database')
      return form.query.trim() ? null : t('datasource.validate.query')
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
    if (form.id) {
      const password = form.type === 'mysql' ? (form.password ? form.password : undefined) : undefined
      await api.datasource.update({ id: form.id, name: form.name, config, password })
      ui.toast(t('datasource.toast.updated'), 'success')
    } else {
      const password = form.type === 'mysql' ? form.password || undefined : undefined
      await api.datasource.create({ name: form.name, type: form.type, config, password })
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
    testResult.value = await api.datasource.test({
      type: form.type,
      config: buildConfig(),
      password: form.type === 'mysql' ? form.password || null : null
    })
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

const removeTarget = ref<DataSource | null>(null)
const removing = ref(false)

async function confirmRemove(): Promise<void> {
  if (!removeTarget.value) return
  removing.value = true
  try {
    await api.datasource.remove(removeTarget.value.id)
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
  if (kind === 'sqlite') form.sqliteFile = path
  else {
    form.path = path
    if (!form.name.trim()) {
      const base = path.split(/[\\/]/).pop() ?? ''
      form.name = base.replace(/\.[^.]+$/, '')
    }
  }
}
</script>

<template>
  <div class="page">
    <ContextBar :title="t('datasource.title')" :subtitle="t('datasource.subtitle')">
      <template #actions>
        <UiButton variant="primary" size="sm" icon="plus" @click="openCreate()">{{ t('datasource.create') }}</UiButton>
      </template>
    </ContextBar>

    <div class="content scroll-area">
      <section class="section">
        <header class="section-head">
          <h2 class="section-title">{{ t('datasource.connectors') }}</h2>
          <span class="section-count">{{ items.length }}</span>
          <span class="section-hint">{{ t('datasource.connectorsHint') }}</span>
        </header>

        <div v-if="items.length" class="ds-grid">
          <article v-for="item in items" :key="item.id" class="ds-card">
            <div class="ds-top">
              <span class="ds-icon"><UiIcon name="database" /></span>
              <span class="ds-name" :title="item.name">{{ item.name }}</span>
              <UiBadge :tone="TYPE_META[item.type].tone" size="sm">{{ TYPE_META[item.type].label }}</UiBadge>
            </div>
            <p class="ds-summary">{{ summarize(item) }}</p>
            <p class="ds-meta mono">
              <span v-if="item.type === 'mysql' && item.hasPassword">{{ t('datasource.passwordSaved') }} · </span>
              {{ t('datasource.updatedAt', { time: item.updatedAt.slice(0, 16).replace('T', ' ') }) }}
            </p>
            <div class="ds-actions">
              <UiButton variant="secondary" size="sm" @click="openPreview(item)">{{ t('datasource.actions.preview') }}</UiButton>
              <UiButton variant="secondary" size="sm" @click="openEdit(item)">{{ t('datasource.actions.edit') }}</UiButton>
              <UiButton variant="ghost" size="sm" class="danger-text" @click="removeTarget = item">
                {{ t('datasource.actions.delete') }}
              </UiButton>
            </div>
          </article>
        </div>

        <div v-else-if="!loading" class="ds-empty-state">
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
      <div class="form">
        <div class="form-row">
          <UiField :label="t('datasource.form.name')" required>
            <UiInput v-model="form.name" block :placeholder="t('datasource.form.namePlaceholder')" />
          </UiField>
          <UiField :label="t('datasource.form.type')" required :hint="t('datasource.form.typeHint')">
            <UiSelect
              v-model="form.type"
              block
              :options="TYPE_OPTIONS"
              :disabled="Boolean(form.id)"
              @update:model-value="testResult = null"
            />
          </UiField>
        </div>

        <!-- file -->
        <template v-if="form.type === 'file'">
          <UiField :label="t('datasource.form.filePath')" required>
            <div class="path-row">
              <UiInput v-model="form.path" block placeholder="D:\data\orders.csv" class="path-input" />
              <UiButton variant="secondary" size="sm" @click="browseFile('data')">{{ t('datasource.form.browse') }}</UiButton>
            </div>
          </UiField>
          <div class="form-row">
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
          <div class="form-row">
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
        </template>

        <!-- sqlite -->
        <template v-else-if="form.type === 'sqlite'">
          <UiField :label="t('datasource.form.sqliteFile')" required>
            <div class="path-row">
              <UiInput v-model="form.sqliteFile" block placeholder="D:\data\app.db" class="path-input" />
              <UiButton variant="secondary" size="sm" @click="browseFile('sqlite')">{{ t('datasource.form.browse') }}</UiButton>
            </div>
          </UiField>
          <UiField :label="t('datasource.form.query')" required :hint="t('datasource.form.queryHint')">
            <UiInput v-model="form.query" block multiline :rows="3" placeholder="SELECT id, name FROM users LIMIT 100" />
          </UiField>
        </template>

        <!-- mysql -->
        <template v-else>
          <div class="form-row">
            <UiField :label="t('datasource.form.host')">
              <UiInput v-model="form.host" block placeholder="127.0.0.1" />
            </UiField>
            <UiField :label="t('datasource.form.port')">
              <UiInput v-model="form.port" block type="number" />
            </UiField>
          </div>
          <div class="form-row">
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
        <p v-if="testResult" class="test-result" :class="testResult.ok ? 'ok' : 'fail'">
          {{ testResult.ok ? '✓' : '✕' }} {{ testResult.message }}
          <span v-if="testResult.latencyMs" class="mono">{{ t('datasource.preview.latency', { ms: testResult.latencyMs }) }}</span>
        </p>
      </div>

      <template #footer>
        <div class="footer-row">
          <UiButton variant="secondary" :loading="testing" @click="testDraft()">{{ t('datasource.form.testConnection') }}</UiButton>
          <span class="spacer" />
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
      <div v-if="previewing" class="preview-hint">{{ t('datasource.preview.loading') }}</div>
      <template v-else-if="preview">
        <p class="preview-meta">
          {{ t('datasource.preview.total', { total: preview.total }) }}<template v-if="preview.truncated">{{ t('datasource.preview.truncated', { count: preview.rows.length }) }}</template>
        </p>
        <DataTable :value="preview.rows" size="small" class="preview-table" scrollable scroll-height="380px">
          <Column
            v-for="column in previewColumns"
            :key="column"
            :field="column"
            :header="column"
            style="min-width: 140px"
          >
            <template #body="{ data }">
              <span class="cell">{{ cellText(data[column]) }}</span>
            </template>
          </Column>
        </DataTable>
        <p v-if="!preview.rows.length" class="preview-hint">{{ t('datasource.preview.empty') }}</p>
      </template>
    </UiDialog>

    <!-- 删除确认 -->
    <ConfirmDialog
      :open="Boolean(removeTarget)"
      :title="t('datasource.remove.title')"
      :description="t('datasource.remove.description', { name: removeTarget?.name ?? '' })"
      :confirm-text="t('datasource.remove.confirm')"
      danger
      :busy="removing"
      @confirm="confirmRemove()"
      @cancel="removeTarget = null"
    />
  </div>
</template>

<style scoped>
/* 页面骨架与 WorkspaceView 同构：ContextBar + 滚动内容区 */
.page {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-width: 0;
}

.content {
  flex: 1;
  padding: 4px 24px 24px;
  overflow: auto;
}

.section {
  max-width: 1080px;
}

.section-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin: 8px 0 12px;
}

.section-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  color: var(--text-heading);
}

.section-count {
  font-size: 11px;
  color: var(--text-tertiary);
}

.section-hint {
  font-size: 11px;
  color: var(--text-tertiary);
}

/* 卡片网格 */
.ds-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
  gap: 12px;
}

.ds-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 14px 16px;
  border: 1px solid var(--border-default);
  border-radius: var(--r-card);
  background: var(--surface-panel);
}

.ds-top {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.ds-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 28px;
  height: 28px;
  border-radius: var(--r-field);
  background: var(--surface-inset);
  color: var(--text-secondary);
}

.ds-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  font-weight: 600;
  color: var(--text-heading);
}

.ds-summary {
  margin: 0;
  font-size: 11px;
  line-height: 1.5;
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ds-meta {
  margin: 0;
  font-size: 11px;
  color: var(--text-tertiary);
}

.ds-actions {
  display: flex;
  gap: 8px;
  margin-top: 2px;
}

.danger-text {
  color: var(--state-danger);
}

.ds-empty-state {
  padding: 32px 0;
}

/* 表单 */
.form {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.form-row {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}

.path-row {
  display: flex;
  gap: 8px;
  align-items: center;
}

.path-input {
  flex: 1;
}

.test-result {
  margin: 8px 0 0;
  padding: 8px 10px;
  border-radius: var(--r-field);
  font-size: 11px;
  line-height: 1.5;
}

.test-result.ok {
  background: var(--state-success-tint);
  color: var(--state-success);
}

.test-result.fail {
  background: var(--state-danger-tint);
  color: var(--state-danger);
}

.footer-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.spacer {
  flex: 1;
}

/* 预览 */
.preview-meta {
  margin: 0 0 8px;
  font-size: 11px;
  color: var(--text-secondary);
}

.preview-hint {
  margin: 0;
  padding: 16px 0;
  text-align: center;
  font-size: 12px;
  color: var(--text-tertiary);
}

.preview-table {
  border: 1px solid var(--border-default);
  border-radius: var(--r-field);
  overflow: hidden;
}

.cell {
  display: inline-block;
  max-width: 320px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
