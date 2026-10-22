<script setup lang="ts">
/**
 * 编排检查器：选中节点时看「引用 / 端口 / 本次运行」，未选中时看「项目设置 / 校验清单」。
 *
 * 失败详情按验收要求做到「可查」：错误信息 + 堆栈 + **进入该节点时的上下文快照**，
 * 三者都在同一屏内，不用来回跳界面。
 */
import type { NodeStatus, Project, ProjectIssue, SchedulePreview } from '@shared/types'
import { useI18n } from 'vue-i18n'
import { useProjectStore } from '@/stores/project'
import type { StepRunState } from '@/lib/project-run'
import { formatDuration, formatRelative, formatTime } from '@/lib/format'
import { CRON_TEMPLATES, cnCron } from '@/lib/cron'
import { api } from '@/lib/api'
import { useUiStore } from '@/stores/ui'
import UiBadge from '@/ui/UiBadge.vue'
import UiButton from '@/ui/UiButton.vue'
import UiField from '@/ui/UiField.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiInput from '@/ui/UiInput.vue'
import UiIcon from '@/ui/UiIcon.vue'
import UiInlineError from '@/ui/UiInlineError.vue'
import UiSegmented from '@/ui/UiSegmented.vue'
import UiSelect from '@/ui/UiSelect.vue'
import UiStatusDot from '@/ui/UiStatusDot.vue'
import UiEmpty from '@/ui/UiEmpty.vue'
import JsonTree from '@/components/common/JsonTree.vue'

const props = defineProps<{
  selectedKey: string | null
  steps: StepRunState[]
  statuses: Record<string, NodeStatus>
  runId: string | null
}>()

const emit = defineEmits<{ select: [nodeKey: string] }>()

const store = useProjectStore()
const router = useRouter()
const ui = useUiStore()
const { t } = useI18n()

const tab = ref<'node' | 'project'>('project')

// 点中画布节点就自动切到节点页签：用户的意图已经很明显了
watch(
  () => props.selectedKey,
  (key) => {
    if (key) tab.value = 'node'
  },
  { immediate: true }
)

const state = computed(() => (props.selectedKey ? store.stateOf(props.selectedKey) : undefined))
const step = computed(() => props.steps.find((item) => item.nodeKey === props.selectedKey) ?? null)
const nodeStatus = computed<NodeStatus>(() =>
  props.selectedKey ? (props.statuses[props.selectedKey] ?? 'pending') : 'pending'
)
const nodeIssues = computed<ProjectIssue[]>(() =>
  props.selectedKey ? store.issues.filter((issue) => issue.nodeKey === props.selectedKey) : []
)

const STATUS_LABEL = computed<Record<NodeStatus, string>>(() => ({
  pending: t('project.status.pending'),
  running: t('project.status.running'),
  success: t('project.status.success'),
  failed: t('project.status.failed'),
  skipped: t('project.status.skipped'),
  paused: t('project.status.paused')
}))

const PORT_TYPE_LABEL = computed<Record<string, string>>(() => ({
  string: t('project.portTypes.string'),
  number: t('project.portTypes.number'),
  boolean: t('project.portTypes.boolean'),
  object: t('project.portTypes.object'),
  array: t('project.portTypes.array'),
  file: t('project.portTypes.file'),
  any: t('project.portTypes.any')
}))

const STATUS_TONE: Record<NodeStatus, 'muted' | 'running' | 'success' | 'danger' | 'warning'> = {
  pending: 'muted',
  running: 'running',
  success: 'success',
  failed: 'danger',
  skipped: 'muted',
  paused: 'warning'
}

const projectStatusLabel = computed(() => {
  const status = store.status
  return status === 'published' ? t('project.inspector.published') : status === 'tested' ? t('project.inspector.tested') : t('project.inspector.draft')
})

/* ---------------- 项目级配置 ---------------- */

const nameDraft = ref('')
const descDraft = ref('')

watch(
  () => store.project?.id,
  () => {
    nameDraft.value = store.project?.name ?? ''
    descDraft.value = store.project?.description ?? ''
  },
  { immediate: true }
)

async function saveName(): Promise<void> {
  const next = nameDraft.value.trim()
  if (!store.project || !next || next === store.project.name) return
  await store.patchProject({ name: next })
  ui.toast(t('project.inspector.nameUpdated'), 'success')
}

async function saveDescription(): Promise<void> {
  if (!store.project) return
  const next = descDraft.value.trim() || null
  if (next === store.project.description) return
  await store.patchProject({ description: next })
}

const quota = computed(
  () => store.project?.resource ?? { maxMemoryMB: 1024, maxBrowsers: 1, maxPages: 4 }
)

async function setQuota(key: 'maxMemoryMB' | 'maxBrowsers' | 'maxPages', value: number): Promise<void> {
  if (!store.project || !Number.isFinite(value)) return
  await store.patchProject({ resource: { ...quota.value, [key]: Math.max(0, Math.round(value)) } })
}

/* ---------------- 定时调度（cron，可视化配置） ---------------- */

const cronDraft = ref('')
const tzDraft = ref('')
const preview = ref<SchedulePreview | null>(null)
/** 累积中的项目补丁：几个字段各自防抖，但不能互相覆盖 */
const pendingPatch = ref<Partial<Project>>({})
let patchTimer: number | undefined
let previewTimer: number | undefined

watch(
  () => store.project?.id,
  () => {
    cronDraft.value = store.project?.cronExpr ?? ''
    tzDraft.value = store.project?.timezone ?? ''
    preview.value = null
    void refreshPreview()
  },
  { immediate: true }
)

function queuePatch(patch: Partial<Project>): void {
  pendingPatch.value = { ...pendingPatch.value, ...patch }
  window.clearTimeout(patchTimer)
  // 记住补丁属于哪个项目：快速切换项目时，旧定时器不能把旧草稿写进新项目
  const targetId = store.project?.id ?? null
  patchTimer = window.setTimeout(async () => {
    const next = pendingPatch.value
    pendingPatch.value = {}
    if (!targetId || store.project?.id !== targetId) return
    try {
      await store.patchProject(next)
    } catch (error) {
      ui.toast(t('project.inspector.scheduleSaveFailed'), 'danger', error instanceof Error ? error.message : String(error))
    }
  }, 500)
}

function queuePreview(): void {
  window.clearTimeout(previewTimer)
  previewTimer = window.setTimeout(() => void refreshPreview(), 350)
}

onBeforeUnmount(() => {
  window.clearTimeout(patchTimer)
  window.clearTimeout(previewTimer)
})

async function refreshPreview(): Promise<void> {
  const expr = cronDraft.value.trim()
  if (!expr) {
    preview.value = null
    return
  }
  try {
    preview.value = await api.schedule.preview(expr, tzDraft.value.trim() || null, 3)
  } catch {
    preview.value = null
  }
}

const trigger = computed<'manual' | 'cron'>({
  get: () => (store.project?.triggerType === 'cron' ? 'cron' : 'manual'),
  set: (value) => {
    if (value === 'cron' && !cronDraft.value.trim()) {
      // 首次切到定时：给一个能直接用的默认值，别让用户面对空表达式
      cronDraft.value = '0 9 * * *'
      queuePatch({ triggerType: 'cron', cronExpr: cronDraft.value })
      void refreshPreview()
      return
    }
    queuePatch({ triggerType: value })
  }
})

function applyTemplate(expression: string): void {
  cronDraft.value = expression
  queuePatch({ cronExpr: expression })
  void refreshPreview()
}

function onCronInput(value: string): void {
  cronDraft.value = value
  queuePatch({ cronExpr: value.trim() || null })
  queuePreview()
}

function onTimezoneInput(value: string): void {
  tzDraft.value = value
  queuePatch({ timezone: value.trim() || null })
  queuePreview()
}

const cronText = computed(() => (cronDraft.value.trim() ? cnCron(cronDraft.value.trim()) : ''))
const templateOptions = computed(() =>
  CRON_TEMPLATES.map((item) => ({
    value: item.expression,
    label: `${t(`project.cronTpl.${item.key}`)} · ${item.expression}`
  }))
)
const nextRun = computed(() => store.project?.nextRunAt ?? null)
const lastRun = computed(() => store.project?.lastRunAt ?? null)
/** 只有「已发布 + cron」才会真的被调度：这里把原因说清楚，避免用户以为配了就一定跑 */
const scheduleHint = computed(() => {
  if (trigger.value !== 'cron') return t('project.inspector.hintManual')
  if (store.status !== 'published') return t('project.inspector.hintNotPublished')
  if (!cronText.value) return ''
  return ''
})

/* ---------------- 节点操作 ---------------- */

function openWorkflow(): void {
  if (!state.value) return
  // 带上项目上下文：编辑器据此展示「上游节点输出」面板，可拖拽引用上游数据
  void router.push({
    path: `/workflow/${state.value.workflowId}`,
    query: { project: store.project?.id, node: props.selectedKey }
  })
}

function removeSelected(): void {
  if (!props.selectedKey) return
  store.removeNode(props.selectedKey)
  emit('select', '')
  ui.toast(t('project.inspector.nodeRemoved'), 'neutral')
}

function isPlainObject(value: unknown): boolean {
  return !!value && typeof value === 'object'
}
</script>

<template>
  <aside class="inspector">
    <header class="head hairline-b">
      <UiSegmented
        v-model="tab"
        size="sm"
        :items="[
          { value: 'node', label: t('project.inspector.tabNode'), disabled: !selectedKey },
          { value: 'project', label: t('project.inspector.tabProject') }
        ]"
      />
    </header>

    <div class="body scroll-area">
      <!-- ============ 节点详情 ============ -->
      <template v-if="tab === 'node' && state">
        <section class="block">
          <div class="title-row">
            <h3 class="title" :title="state.name">{{ state.name }}</h3>
            <UiBadge size="sm" :tone="STATUS_TONE[nodeStatus]">
              <UiStatusDot :status="nodeStatus" :size="6" />
              {{ STATUS_LABEL[nodeStatus] }}
            </UiBadge>
          </div>
          <div class="actions">
            <UiButton variant="secondary" size="sm" icon="pen-line" @click="openWorkflow">
              {{ t('project.inspector.editWorkflow') }}
            </UiButton>
            <UiIconButton
              icon="trash"
              size="sm"
              :title="t('project.inspector.removeTooltip')"
              @click="removeSelected"
            />
          </div>
          <p v-if="step?.durationMs != null" class="mono muted">
            {{ t('project.inspector.runDuration', { duration: formatDuration(step.durationMs) }) }}
          </p>
        </section>

        <!-- 输出：节点卡运行按钮的查看入口（画布节点不再展示输入，输出统一在右侧看） -->
        <section class="block">
          <h4 class="block-title">{{ t('project.inspector.blockOutput') }}</h4>
          <div v-if="step && step.status === 'success' && step.output != null" class="json-box">
            <JsonTree :data="step.output" :expand-depth="2" />
          </div>
          <div v-else-if="step && step.status === 'success'" class="output-empty">
            {{ t('project.inspector.noData') }}
          </div>
          <div v-else-if="step && step.status === 'running'" class="output-empty running">
            <UiIcon name="spinner" class="spin" />
            {{ t('project.inspector.runningOutput') }}
          </div>
          <div v-else class="output-empty">
            {{ t('project.inspector.noOutput') }}
          </div>
        </section>

        <!-- 失败详情：验收要求「错误详情可查」 -->
        <section v-if="step && (step.status === 'failed' || step.status === 'skipped')" class="block">
          <h4 class="block-title">{{ t('project.inspector.failDetail') }}</h4>
          <UiInlineError
            icon="exclamation-circle"
            :message="step.error || t('project.inspector.runFailed')"
            :detail="step.stack"
          />

          <h4 class="block-title">{{ t('project.inspector.contextSnapshot') }}</h4>
          <div v-if="isPlainObject(step.inputs)" class="json-box">
            <JsonTree :data="step.inputs" :expand-depth="2" />
          </div>
          <p v-else class="muted">{{ t('project.inspector.noInputs') }}</p>
        </section>

        <section class="block">
          <h4 class="block-title">{{ t('project.inspector.reference') }}</h4>
          <dl class="kv">
            <dt>{{ t('project.inspector.refWorkflow') }}</dt>
            <dd class="mono">{{ state.workflowId }}</dd>
            <dt>{{ t('project.inspector.refNodeKey') }}</dt>
            <dd class="mono">{{ state.nodeKey }}</dd>
            <dt>{{ t('project.inspector.refVersion') }}</dt>
            <dd>
              <template v-if="state.pinnedVersion !== null">
                {{ t('project.inspector.publishedSnapshot', { version: state.pinnedVersion }) }}
                <span v-if="state.draftBehind" class="warn-text">{{ t('project.inspector.draftBehind') }}</span>
              </template>
              <template v-else-if="state.versionId">{{ t('project.inspector.snapshotInvalidRetry') }}</template>
              <template v-else>{{ t('project.inspector.followDraftFull') }}</template>
            </dd>
            <dt>{{ t('project.inspector.refUpdated') }}</dt>
            <dd>{{ state.workflow ? formatRelative(state.workflow.updatedAt) : '—' }}</dd>
          </dl>
        </section>

        <section class="block">
          <h4 class="block-title">{{ t('project.inspector.portsTitle') }}</h4>
          <div class="ports">
            <div class="port">
              <span class="port-dir">{{ t('project.inspector.portIn') }}</span>
              <span class="port-name">{{ t('project.inspector.portIn') }}</span>
              <span class="port-type mono">{{ PORT_TYPE_LABEL.any }}</span>
            </div>
            <div v-for="port in state.ports.outputs" :key="port.key" class="port">
              <span class="port-dir">{{ t('project.inspector.portOut') }}</span>
              <span class="port-name">{{ port.label }}</span>
              <span class="port-type mono">{{ PORT_TYPE_LABEL[port.dataType] }}</span>
            </div>
          </div>
          <p class="muted tiny">
            {{ t('project.inspector.portsNote') }}
          </p>
        </section>

        <section v-if="step && step.logs.length" class="block">
          <h4 class="block-title">{{ t('project.inspector.stepLogs') }}</h4>
          <div class="logs mono">
            <div v-for="(line, index) in step.logs" :key="index" class="log-line">{{ line }}</div>
          </div>
        </section>

        <section v-if="nodeIssues.length" class="block">
          <h4 class="block-title">{{ t('project.inspector.issuesTitle') }}</h4>
          <div v-for="issue in nodeIssues" :key="issue.message" class="issue" :class="issue.level">
            <UiIcon :name="issue.level === 'error' ? 'times-circle' : 'exclamation-triangle'" />
            <span>{{ issue.message }}</span>
          </div>
        </section>
      </template>

      <!-- ============ 项目设置 ============ -->
      <template v-else>
        <section class="block">
          <div class="title-row">
            <h3 class="title">{{ t('project.inspector.settingsTitle') }}</h3>
            <UiBadge size="sm" :tone="store.status === 'published' ? 'inverse' : 'muted'">
              {{ projectStatusLabel }}
            </UiBadge>
          </div>
          <p class="muted tiny">
            {{ t('project.inspector.overview', { nodes: store.canvas.nodes.length, edges: store.canvas.edges.length }) }}
            <template v-if="runId">{{ t('project.inspector.recentRun', { id: runId }) }}</template>
          </p>
        </section>

        <section class="block">
          <UiField :label="t('project.inspector.nameLabel')">
            <UiInput v-model="nameDraft" block @enter="saveName" @blur="saveName" />
          </UiField>
          <UiField :label="t('project.inspector.descLabel')" :hint="t('project.inspector.descHint')">
            <UiInput
              v-model="descDraft"
              block
              :placeholder="t('project.inspector.descPlaceholder')"
              @enter="saveDescription"
              @blur="saveDescription"
            />
          </UiField>
        </section>

        <section class="block">
          <h4 class="block-title">{{ t('project.inspector.triggerTitle') }}</h4>
          <UiSegmented
            v-model="trigger"
            size="sm"
            block
            :items="[
              { value: 'manual', label: t('project.inspector.triggerManual') },
              { value: 'cron', label: t('project.inspector.triggerCron') }
            ]"
          />
          <p v-if="scheduleHint" class="muted tiny">{{ scheduleHint }}</p>

          <template v-if="trigger === 'cron'">
            <UiField :label="t('project.inspector.cronExprLabel')" :hint="t('project.inspector.cronExprHint')">
              <UiInput
                :model-value="cronDraft"
                mono
                block
                placeholder="0 9 * * 1-5"
                @update:model-value="onCronInput"
              />
            </UiField>

            <UiField :label="t('project.inspector.templatesLabel')" :hint="t('project.inspector.templatesHint')">
              <UiSelect
                :model-value="''"
                block
                :placeholder="t('project.inspector.chooseTemplate')"
                :options="templateOptions"
                @update:model-value="applyTemplate"
              />
            </UiField>

            <div class="schedule">
              <template v-if="preview?.valid">
                <div class="state-row">
                  <span class="state-label">{{ t('project.inspector.triggerDescLabel') }}</span>
                  <span class="state-value">{{ cronText }}</span>
                </div>
                <div class="state-row">
                  <span class="state-label">{{ t('project.inspector.upcomingLabel') }}</span>
                  <span class="state-value mono">
                    {{ preview.times.map((time) => formatTime(time).slice(5, 16)).join(' · ') }}
                  </span>
                </div>
              </template>
              <div v-else-if="preview && !preview.valid" class="issue error">
                <UiIcon name="times-circle" />
                <span class="issue-text">{{ preview.error }}</span>
              </div>
            </div>

            <UiField :label="t('project.inspector.timezoneLabel')" :hint="t('project.inspector.timezoneHint')">
              <UiInput
                :model-value="tzDraft"
                mono
                block
                :placeholder="t('project.inspector.systemTimezone')"
                @update:model-value="onTimezoneInput"
                @blur="onTimezoneInput(tzDraft)"
              />
            </UiField>

            <div class="state-row">
              <span class="state-label">{{ t('project.inspector.nextRunLabel') }}</span>
              <span class="state-value mono">
                <template v-if="nextRun">
                  {{ formatTime(nextRun) }}（{{ formatRelative(nextRun) }}）
                </template>
                <template v-else>{{ t('project.inspector.notScheduled') }}</template>
              </span>
            </div>
            <div v-if="lastRun" class="state-row">
              <span class="state-label">{{ t('project.inspector.lastRunLabel') }}</span>
              <span class="state-value mono">
                {{ formatTime(lastRun) }}（{{ formatRelative(lastRun) }}）
              </span>
            </div>
          </template>
        </section>

        <section class="block">
          <h4 class="block-title">{{ t('project.inspector.quotaTitle') }}</h4>
          <div class="quota">
            <UiField :label="t('project.inspector.memoryLabel')" inline>
              <UiInput
                size="sm"
                type="number"
                :model-value="String(quota.maxMemoryMB)"
                @update:model-value="setQuota('maxMemoryMB', Number($event))"
              />
            </UiField>
            <UiField :label="t('project.inspector.browsersLabel')" inline>
              <UiInput
                size="sm"
                type="number"
                :model-value="String(quota.maxBrowsers)"
                @update:model-value="setQuota('maxBrowsers', Number($event))"
              />
            </UiField>
            <UiField :label="t('project.inspector.pagesLabel')" inline>
              <UiInput
                size="sm"
                type="number"
                :model-value="String(quota.maxPages)"
                @update:model-value="setQuota('maxPages', Number($event))"
              />
            </UiField>
          </div>
          <p class="muted tiny">{{ t('project.inspector.quotaNote') }}</p>
        </section>

        <section class="block">
          <h4 class="block-title">{{ t('project.inspector.checklistTitle') }}</h4>
          <div v-if="store.issues.length" class="issues">
            <button
              v-for="issue in store.issues"
              :key="issue.message"
              class="issue clickable"
              :class="issue.level"
              @click="issue.nodeKey && emit('select', issue.nodeKey)"
            >
              <UiIcon :name="issue.level === 'error' ? 'times-circle' : 'exclamation-triangle'" />
              <span class="issue-text">{{ issue.message }}</span>
            </button>
          </div>
          <UiEmpty
            v-else
            compact
            icon="check-circle"
            :title="t('project.inspector.checkOk')"
            :description="t('project.inspector.checkOkDesc')"
          />
        </section>
      </template>
    </div>
  </aside>
</template>

<style scoped>
.inspector {
  display: flex;
  flex-direction: column;
  flex: none;
  min-height: 0;
  border-left: 1px solid var(--border-default);
  background: var(--surface-panel);
}

.head {
  display: flex;
  align-items: center;
  flex: none;
  height: 34px;
  padding: 0 10px;
}

.body {
  flex: 1;
  min-height: 0;
  padding: 12px;
}

.block + .block {
  margin-top: 16px;
  padding-top: 14px;
  border-top: 1px solid var(--border-subtle);
}

.block-title {
  margin: 0 0 8px;
  font-size: 11px;
  font-weight: 600;
  color: var(--text-secondary);
}

.title-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.title {
  min-width: 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.actions {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 10px;
}

.muted {
  margin: 8px 0 0;
  font-size: 11px;
  color: var(--text-tertiary);
}

.tiny {
  font-size: 11px;
  line-height: 1.5;
}

.warn-text {
  color: var(--state-warning-text);
}

.json-box {
  max-height: 260px;
  padding: 8px 10px;
  border: 1px solid var(--border-default);
  border-radius: var(--r-card);
  background: var(--surface-sunken);
  overflow: auto;
}

.output-empty {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 10px 12px;
  border-radius: var(--r-card);
  border: 1px dashed var(--border-default);
  font-size: 11px;
  color: var(--text-tertiary);
}

.output-empty.running {
  color: var(--text-secondary);
}

.output-empty .spin {
  animation: spin 0.9s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

.kv {
  display: grid;
  grid-template-columns: 76px minmax(0, 1fr);
  gap: 6px 10px;
  margin: 0;
  font-size: 11px;
}

.kv dt {
  color: var(--text-tertiary);
}

.kv dd {
  margin: 0;
  color: var(--text-secondary);
  word-break: break-all;
}

.ports {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.port {
  display: grid;
  grid-template-columns: 34px minmax(0, 1fr) auto;
  align-items: center;
  gap: 8px;
  padding: 5px 8px;
  border-radius: var(--r-chip);
  background: var(--surface-chip);
  font-size: 11px;
}

.port-dir {
  color: var(--text-tertiary);
  font-size: 11px;
}

.port-name {
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.port-type {
  color: var(--text-tertiary);
  font-size: 11px;
}

.logs {
  max-height: 200px;
  overflow: auto;
  font-size: 11px;
  line-height: 1.6;
}

.log-line {
  padding: 1px 0;
  color: var(--text-secondary);
  word-break: break-word;
}

.issues {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.issue {
  display: flex;
  gap: 7px;
  width: 100%;
  padding: 8px 9px;
  border: 1px solid var(--border-default);
  border-radius: var(--r-chip);
  background: var(--surface-panel);
  font-family: inherit;
  font-size: 11px;
  line-height: 1.45;
  text-align: left;
  color: var(--text-secondary);
}

.issue.clickable {
  cursor: pointer;
}

.issue.clickable:hover {
  border-color: var(--text-tertiary);
}

.issue.error {
  border-color: var(--state-danger);
  background: var(--state-danger-soft);
  color: var(--text-primary);
}

.issue.warning {
  border-color: var(--state-warning);
  background: var(--state-warning-soft);
  color: var(--text-primary);
}

.issue-text {
  min-width: 0;
  word-break: break-word;
}

.quota {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

/* 调度状态：标签 + 值两列，值一律等宽（时间是数字，抖动会让人误以为在变） */
.schedule {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 10px 0;
}

.state-row {
  display: grid;
  grid-template-columns: 62px minmax(0, 1fr);
  gap: 8px;
  align-items: baseline;
  font-size: 11px;
}

.state-label {
  color: var(--text-tertiary);
}

.state-value {
  color: var(--text-secondary);
  word-break: break-word;
}
</style>
