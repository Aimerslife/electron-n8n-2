<script setup lang="ts">
/**
 * M2 空间面板：项目概览 + 工作流 CRUD 入口。
 * M3 的「新建工作流」也在这里落地（统一入口 + 类型选择）。
 */
import ContextBar from '@/components/shell/ContextBar.vue'
import UiButton from '@/ui/UiButton.vue'
import UiChip from '@/ui/UiChip.vue'
import UiInput from '@/ui/UiInput.vue'
import UiEmpty from '@/ui/UiEmpty.vue'
import UiBadge from '@/ui/UiBadge.vue'
import UiField from '@/ui/UiField.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiDialog from '@/ui/UiDialog.vue'
import UiIcon from '@/ui/UiIcon.vue'
import type { IconName } from '@/ui/icons'
import ConfirmDialog from '@/components/common/ConfirmDialog.vue'
import RenameWorkflowDialog from '@/components/workflow/RenameWorkflowDialog.vue'
import { useI18n } from 'vue-i18n'
import { useWorkflowStore } from '@/stores/workflow'
import { useUiStore } from '@/stores/ui'
import { api } from '@/lib/api'
import { formatDuration, formatPercent, formatRelative, formatTime } from '@/lib/format'
import type { WorkflowSummary, WorkflowType } from '@shared/types'

const router = useRouter()
const store = useWorkflowStore()
const ui = useUiStore()
const { t } = useI18n()

const keyword = ref('')

const TYPE_META = computed<Record<WorkflowType, { label: string; icon: IconName; hint: string }>>(
  () => ({
    page: {
      label: t('workspace.types.page.label'),
      icon: 'globe',
      hint: t('workspace.types.page.hint')
    },
    http: {
      label: t('workspace.types.http.label'),
      icon: 'arrow-right-arrow-left',
      hint: t('workspace.types.http.hint')
    },
    script: {
      label: t('workspace.types.script.label'),
      icon: 'code',
      hint: t('workspace.types.script.hint')
    }
  })
)

const filters = computed(() => [
  { value: 'all' as const, label: t('workspace.filters.all'), count: store.counts.all },
  { value: 'page' as const, label: t('workspace.filters.page'), count: store.counts.page },
  { value: 'http' as const, label: t('workspace.filters.http'), count: store.counts.http },
  { value: 'script' as const, label: t('workspace.filters.script'), count: store.counts.script }
])

/** 项目状态是枚举值，界面必须显示本地化文案而不是 `published` 原文 */
function projectStatusLabel(status: string): string {
  const key = `workspace.projectStatus.${status}`
  return t(key) === key ? status : t(key)
}

/** 最近一次运行的状态同样来自枚举，复用运行面板的状态词条 */
function runStatusLabel(status: string): string {
  const key = `dashboard.status.${status}`
  return t(key) === key ? status : t(key)
}

const rows = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  return store.summaries.filter((item) => {
    if (!store.includeArchived && item.archived) return false
    if (store.filter !== 'all' && item.type !== store.filter) return false
    if (!kw) return true
    return (
      item.name.toLowerCase().includes(kw) ||
      (item.targetUrl ?? '').toLowerCase().includes(kw) ||
      item.tags.some((tag) => tag.toLowerCase().includes(kw))
    )
  })
})

/* ---------------- 新建工作流（M3） ---------------- */
const createOpen = ref(false)
const creating = ref(false)
const form = ref<{ name: string; type: WorkflowType; description: string }>({
  name: '',
  type: 'page',
  description: ''
})

function openCreate(type: WorkflowType = 'page'): void {
  form.value = { name: '', type, description: '' }
  createOpen.value = true
}

async function submitCreate(): Promise<void> {
  if (!form.value.name.trim()) {
    ui.toast(t('workspace.toast.nameRequired'), 'warning')
    return
  }
  creating.value = true
  try {
    const created = await store.create({
      name: form.value.name.trim(),
      type: form.value.type,
      description: form.value.description.trim() || null
    })
    createOpen.value = false
    ui.toast(t('workspace.toast.created', { name: created.name }), 'success')
    void router.push(`/workflow/${created.id}`)
  } catch (error) {
    ui.toast(
      t('workspace.toast.createFailed'),
      'danger',
      error instanceof Error ? error.message : String(error)
    )
  } finally {
    creating.value = false
  }
}

/* ---------------- 新建项目（M6 编排入口） ---------------- */
const projectOpen = ref(false)
const creatingProject = ref(false)
const projectForm = ref({ name: '', description: '' })

function openProject(): void {
  projectForm.value = { name: '', description: '' }
  projectOpen.value = true
}

async function submitProject(): Promise<void> {
  if (!projectForm.value.name.trim()) {
    ui.toast(t('workspace.toast.projectNameRequired'), 'warning')
    return
  }
  creatingProject.value = true
  try {
    const created = await api.project.create(
      projectForm.value.name.trim(),
      projectForm.value.description.trim() || undefined
    )
    projectOpen.value = false
    await store.refresh()
    ui.toast(
      t('workspace.toast.projectCreated', { name: created.name }),
      'success',
      t('workspace.toast.projectCreatedDetail')
    )
    void router.push(`/project/${created.id}`)
  } catch (error) {
    ui.toast(
      t('workspace.toast.createFailed'),
      'danger',
      error instanceof Error ? error.message : String(error)
    )
  } finally {
    creatingProject.value = false
  }
}

/* ---------------- 行操作 ---------------- */
const confirmTarget = ref<{ id: string; name: string } | null>(null)
const blocking = ref<string[]>([])

function askDelete(id: string, name: string): void {
  confirmTarget.value = { id, name }
  blocking.value = []
}

/* ---------------- 重命名 ---------------- */

const renameTarget = ref<WorkflowSummary | null>(null)

async function confirmDelete(): Promise<void> {
  if (!confirmTarget.value) return
  const result = await store.remove(confirmTarget.value.id)
  if (!result.removed) {
    blocking.value = result.blockedBy
    ui.toast(t('workspace.toast.blocked'), 'warning', result.blockedBy.join('、'))
    return
  }
  ui.toast(t('workspace.toast.deleted'), 'neutral')
  confirmTarget.value = null
}

async function duplicate(id: string): Promise<void> {
  const copy = await store.duplicate(id)
  ui.toast(t('workspace.toast.copied', { name: copy.name }), 'success')
}

async function archive(id: string, archived: boolean): Promise<void> {
  await store.archive(id, archived)
  ui.toast(archived ? t('workspace.toast.archived') : t('workspace.toast.unarchived'), 'neutral')
}

onMounted(() => store.refresh())

function setFilter(value: WorkflowType | 'all'): void {
  store.filter = value
  void store.refresh()
}
</script>

<template>
  <div class="page">
    <ContextBar :title="t('workspace.title')" :breadcrumb="[{ label: t('workspace.breadcrumb') }]">
      <div class="filters">
        <UiChip v-for="item in filters" :key="item.value" clickable :active="store.filter === item.value"
          @click="setFilter(item.value)">
          {{ item.label }}
          <span class="chip-count">{{ item.count }}</span>
        </UiChip>
        <span class="divider" />
        <UiInput v-model="keyword" size="sm" prefix-icon="search" :placeholder="t('workspace.searchPlaceholder')"
          clearable style="width: 240px" />
      </div>
      <template #actions>
        <UiIconButton :icon="store.includeArchived ? 'eye' : 'eye-slash'"
          :title="store.includeArchived ? t('workspace.hideArchived') : t('workspace.showArchived')"
          @click="store.includeArchived = !store.includeArchived" />
        <UiButton variant="primary" size="sm" icon="plus" @click="openCreate()">
          {{ t('workspace.newWorkflow') }}
        </UiButton>
      </template>
    </ContextBar>

    <div class="content scroll-area">
      <!-- 项目 -->
      <section class="section">
        <header class="section-head">
          <h2 class="section-title">{{ t('workspace.projects.title') }}</h2>
          <span class="section-count">{{ store.projects.length }}</span>
          <span class="section-hint">{{ t('workspace.projects.hint') }}</span>
          <span class="spacer" />
          <UiButton variant="secondary" size="sm" icon="plus" @click="openProject()">
            {{ t('workspace.projects.newProject') }}
          </UiButton>
        </header>

        <div v-if="store.projects.length" class="project-grid">
          <button v-for="project in store.projects" :key="project.id" class="project-card"
            @click="router.push(`/project/${project.id}`)">
            <div class="project-top">
              <span class="project-name">{{ project.name }}</span>
              <UiBadge :tone="project.status === 'published' ? 'inverse' : 'muted'" size="sm">
                {{ projectStatusLabel(project.status) }}
              </UiBadge>
            </div>
            <div class="project-canvas">
              <span class="canvas-hint">
                {{ t('workspace.projects.workflowCount', { count: project.canvas.nodes.length }) }}
              </span>
              <span class="canvas-open">
                <UiIcon name="sitemap" />
                {{ t('workspace.projects.openCanvas') }}
              </span>
            </div>
            <div class="project-foot">
              <span class="mono">
                <template v-if="project.triggerType === 'cron'">
                  {{
                    project.nextRunAt
                      ? t('workspace.projects.nextRun', {
                          time: formatTime(project.nextRunAt).slice(5, 16)
                        })
                      : t('workspace.projects.cronUnscheduled')
                  }}
                </template>
                <template v-else>{{ t('workspace.projects.manual') }}</template>
              </span>
              <span class="mono">{{ formatRelative(project.updatedAt) }}</span>
            </div>
          </button>
        </div>

        <div v-else class="project-empty">
          <UiEmpty compact icon="th-large" :title="t('workspace.projects.emptyTitle')"
            :description="t('workspace.projects.emptyDesc')">
            <UiButton variant="primary" size="sm" icon="plus" @click="openProject()">
              {{ t('workspace.projects.newProject') }}
            </UiButton>
          </UiEmpty>
        </div>
      </section>

      <!-- 工作流 -->
      <section class="section">
        <header class="section-head">
          <h2 class="section-title">{{ t('workspace.workflows.title') }}</h2>
          <span class="section-count">{{ rows.length }}</span>
        </header>

        <div v-if="rows.length" class="wf-list">
          <div v-for="item in rows" :key="item.id" class="wf-row" :class="{ archived: item.archived }">
            <span class="type-chip" :title="TYPE_META[item.type].hint">
              <span :class="TYPE_META[item.type].icon" />
              {{ TYPE_META[item.type].label }}
            </span>

            <div class="wf-title-cell">
              <div class="wf-name-row">
                <button
                  class="wf-name-btn"
                  :title="item.name"
                  @click="router.push(`/workflow/${item.id}`)"
                >
                  {{ item.name }}
                </button>
                <UiIconButton
                  class="wf-rename"
                  icon="pencil"
                  size="sm"
                  :title="t('common.rename')"
                  :iconSize="13"
                  @click="renameTarget = item"
                />
              </div>
              <button class="wf-sub" @click="router.push(`/workflow/${item.id}`)">
                <template v-if="item.targetUrl">{{ item.targetUrl }}</template>
                <template v-else>
                  {{ t('workspace.workflows.noTarget', { count: item.nodeCount }) }}
                </template>
              </button>
            </div>

            <div class="wf-stat">
              <span class="stat-value">{{ formatPercent(item.stat.successRate) }}</span>
              <span class="stat-label">
                {{
                  t('workspace.workflows.runStats', {
                    count: item.stat.runCount,
                    duration: formatDuration(item.stat.avgDurationMs)
                  })
                }}
              </span>
            </div>

            <div class="wf-last">
              <template v-if="item.lastRun">
                <UiBadge size="sm"
                  :tone="item.lastRun.status === 'success' ? 'success' : item.lastRun.status === 'failed' ? 'danger' : 'neutral'">
                  {{ runStatusLabel(item.lastRun.status) }}
                </UiBadge>
                <span class="last-time mono">{{ formatRelative(item.lastRun.startedAt) }}</span>
              </template>
              <span v-else class="last-time mono t3">{{ t('workspace.workflows.neverRun') }}</span>
            </div>

            <div class="wf-ops">
              <UiIconButton icon="pen-line" :title="t('common.edit')"
                @click="router.push(`/workflow/${item.id}`)" />
              <UiIconButton icon="copy" :title="t('common.duplicate')" @click="duplicate(item.id)" />
              <UiIconButton :icon="item.archived ? 'replay' : 'box'"
                :title="item.archived ? t('common.unarchive') : t('common.archive')"
                @click="archive(item.id, !item.archived)" />
              <UiIconButton icon="trash" :title="t('common.delete')" @click="askDelete(item.id, item.name)" />
            </div>
          </div>
        </div>

        <UiEmpty v-else icon="file-plus" :title="t('workspace.workflows.emptyTitle')"
          :description="t('workspace.workflows.emptyDesc')">
          <div class="empty-actions">
            <UiButton variant="primary" icon="globe" @click="openCreate('page')">
              {{ t('workspace.types.page.label') }}
            </UiButton>
            <UiButton variant="secondary" icon="arrow-right-arrow-left" @click="openCreate('http')">
              {{ t('workspace.types.http.label') }}
            </UiButton>
            <UiButton variant="secondary" icon="code" @click="openCreate('script')">
              {{ t('workspace.types.script.label') }}
            </UiButton>
          </div>
        </UiEmpty>
      </section>
    </div>

    <!-- 新建工作流 -->
    <UiDialog :open="createOpen" :title="t('workspace.dialogs.createTitle')"
      :description="t('workspace.dialogs.createDesc')" @close="createOpen = false">
      <div class="form">
        <UiField :label="t('workspace.dialogs.name')" required>
          <UiInput v-model="form.name" block :placeholder="t('workspace.dialogs.namePlaceholder')"
            @enter="submitCreate" />
        </UiField>

        <UiField :label="t('workspace.dialogs.type')">
          <div class="type-grid">
            <button v-for="(meta, key) in TYPE_META" :key="key" class="type-option"
              :class="{ active: form.type === key }" @click="form.type = key as WorkflowType">
              <span :class="meta.icon" class="type-icon" />
              <span class="type-label">{{ meta.label }}</span>
              <span class="type-hint">{{ meta.hint }}</span>
            </button>
          </div>
        </UiField>

        <UiField :label="t('workspace.dialogs.description')"
          :hint="t('workspace.dialogs.descriptionHint')">
          <UiInput v-model="form.description" block
            :placeholder="t('workspace.dialogs.descriptionPlaceholder')" />
        </UiField>
      </div>

      <template #footer>
        <UiButton variant="secondary" @click="createOpen = false">{{ t('common.cancel') }}</UiButton>
        <UiButton variant="primary" :loading="creating" @click="submitCreate">
          {{ t('workspace.dialogs.createAndOpen') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- 新建项目（进入 M6 编排画布） -->
    <UiDialog :open="projectOpen" :title="t('workspace.dialogs.projectTitle')"
      :description="t('workspace.dialogs.projectDesc')" @close="projectOpen = false">
      <div class="form">
        <UiField :label="t('workspace.dialogs.name')" required>
          <UiInput v-model="projectForm.name" block
            :placeholder="t('workspace.dialogs.projectNamePlaceholder')" @enter="submitProject" />
        </UiField>

        <UiField :label="t('workspace.dialogs.description')"
          :hint="t('workspace.dialogs.projectDescriptionHint')">
          <UiInput v-model="projectForm.description" block
            :placeholder="t('workspace.dialogs.projectDescriptionPlaceholder')" />
        </UiField>
      </div>

      <template #footer>
        <UiButton variant="secondary" @click="projectOpen = false">{{ t('common.cancel') }}</UiButton>
        <UiButton variant="primary" :loading="creatingProject" @click="submitProject">
          {{ t('workspace.dialogs.createAndEnter') }}
        </UiButton>
      </template>
    </UiDialog>

    <ConfirmDialog :open="!!confirmTarget" danger :title="t('workspace.dialogs.deleteTitle')"
      :description="t('workspace.dialogs.deleteDesc', { name: confirmTarget?.name ?? '' })"
      :confirm-text="t('common.delete')" @cancel="confirmTarget = null"
      @confirm="confirmDelete" />

    <RenameWorkflowDialog
      :open="!!renameTarget"
      :workflow="renameTarget"
      @update:open="renameTarget = null"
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

.filters {
  display: flex;
  align-items: center;
  gap: 6px;
}

.chip-count {
  font-family: var(--font-mono);
  font-size: 11px;
  opacity: 0.65;
}

.divider {
  width: 1px;
  height: 16px;
  margin: 0 4px;
  background: var(--border-default);
}

.content {
  flex: 1;
  min-height: 0;
  padding: 18px 20px 28px;
  background: var(--surface-sunken);
}

.section+.section {
  margin-top: 26px;
}

.section-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin-bottom: 10px;
}

.section-title {
  font-size: 18px;
  /* 700 只留给页面标题与 KPI 数字，分节标题统一 600 */
  font-weight: 600;
  color: var(--text-primary);
}

.section-count {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-tertiary);
}

.section-hint {
  font-size: 11px;
  color: var(--text-tertiary);
}

.spacer {
  flex: 1;
}

/* ---- 项目卡 ---- */
.project-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: 12px;
}

.project-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: var(--pad-panel);
  border: 1px solid var(--border-default);
  border-radius: var(--r-card);
  background: var(--surface-panel);
  font-family: inherit;
  text-align: left;
  cursor: pointer;
  transition: transform var(--t-base) var(--ease), box-shadow var(--t-base) var(--ease);
}

.project-card:hover {
  transform: translateY(-2px);
  box-shadow: var(--shadow-1);
}

.project-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.project-name {
  font-size: 14px;
  font-weight: 700;
  color: var(--text-primary);
}

/* 缩略区：Aura 的凹陷填充是一块平的 #f1f5f9，不放点阵等装饰图形 */
.project-canvas {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 72px;
  border-radius: var(--r-inner);
  background-color: var(--surface-chip);
}

.canvas-hint {
  font-size: 12px;
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
}

.canvas-open {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  color: var(--text-tertiary);
}

.project-card:hover .canvas-open {
  color: var(--text-primary);
}

.project-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11px;
  color: var(--text-tertiary);
}

/* Aura 的拖放/新建位用「凹陷填充」表达，不用虚线描边 */
.project-empty {
  border: 1px solid transparent;
  border-radius: var(--r-card);
  background: var(--surface-chip);
}

/* ---- 工作流行 ---- */
.wf-list {
  border: 1px solid var(--border-default);
  border-radius: var(--r-card);
  background: var(--surface-panel);
  overflow: hidden;
}

.wf-row {
  display: grid;
  grid-template-columns: 132px minmax(0, 1fr) 130px 150px 128px;
  align-items: center;
  gap: 12px;
  min-height: 52px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--border-subtle);
  transition: background var(--t-fast) var(--ease);
}

.wf-row:last-child {
  border-bottom: none;
}

/* hover 一律用 chip 色阶：亮色下是浅灰、暗色下是提亮，两个主题都保证「hover 更亮」 */
.wf-row:hover {
  background: var(--surface-chip);
}

.wf-row.archived {
  opacity: 0.55;
}

.type-chip {
  width:fit-content;
  display: inline-flex;
  align-items: center;
  height: 24px;
  padding: 0 10px;
  /* Aura：分类标签 6px —— 分类永不按颜色或形状区分 */
  border-radius: var(--r-chip);
  background: var(--surface-chip);
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
}

/* 名字单元格：名字行（紧贴文字的重命名铅笔）+ 副标题行，两行均可点入编辑器 */
.wf-title-cell {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.wf-name-row {
  display: flex;
  align-items: center;
  gap: 2px;
  min-width: 0;
}

.wf-name-btn {
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  border: none;
  background: transparent;
  padding: 0;
  font-family: inherit;
  font-size: 13px;
  font-weight: 500;
  color: var(--text-primary);
  text-align: left;
  cursor: pointer;
}

.wf-name-btn:hover {
  text-decoration: underline;
  text-underline-offset: 2px;
}

.wf-rename {
  opacity: 0;
  transition: opacity var(--t-fast) var(--ease);
}

.wf-name-row:hover .wf-rename,
.wf-name-row:focus-within .wf-rename {
  opacity: 1;
}

/* 浅色铅笔：默认灰阶三级，hover 才回到 Ink */
.wf-name-row .wf-rename.p-button {
  color: var(--text-tertiary);
}

.wf-name-row .wf-rename.p-button:hover {
  color: var(--text-primary);
}

.wf-sub {
  border: none;
  background: transparent;
  padding: 0;
  font-family: inherit;
  font-size: 11px;
  color: var(--text-tertiary);
  text-align: left;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: pointer;
}

.wf-stat,
.wf-last {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.wf-last {
  flex-direction: row;
  align-items: center;
  gap: 6px;
}

.stat-value {
  font-size: 13px;
  font-weight: 700;
  color: var(--text-primary);
}

.stat-label,
.last-time {
  font-size: 11px;
  color: var(--text-tertiary);
  white-space: nowrap;
}

.wf-ops {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 2px;
}

.empty-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  justify-content: center;
}

/* ---- 新建表单 ---- */
.form {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.type-grid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 8px;
}

.type-option {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
  padding: 10px;
  border: 1px solid var(--border-default);
  border-radius: var(--r-card);
  background: var(--surface-panel);
  font-family: inherit;
  text-align: left;
  cursor: pointer;
  transition: border-color var(--t-fast) var(--ease), background var(--t-fast) var(--ease);
}

.type-option:hover {
  border-color: var(--text-tertiary);
}

/* 选项卡片的选中态：Aura 的卡片式单选用「白底 + Ink 描边环」，而不是染实心 */
.type-option.active {
  border-color: var(--surface-inverse);
  background: var(--surface-panel);
  color: var(--text-primary);
  box-shadow: 0 0 0 1px var(--surface-inverse);
}

.type-icon {
  font-size: var(--icon-lg);
  color: inherit;
}

.type-label {
  font-size: 12px;
  font-weight: 700;
}

.type-hint {
  font-size: 11px;
  line-height: 1.4;
  opacity: 0.65;
}
</style>
