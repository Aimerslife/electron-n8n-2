<script setup lang="ts">
/**
 * 输出面板：把一次编排运行的数据摊开给用户看。
 *
 * 三层结构，对应排障时的三种问法：
 *  1. 左列「环节」——哪一步成了、哪一步挂了、各花了多久；
 *  2. 右列顶部「工作流内部步骤」——这一步里面具体哪个节点出的问题；
 *  3. 右列主体「数据视图」——JSON 树 / 表格 / 文件（按数据形状自动选一个默认视图）。
 */
import type { NodeStatus } from '@shared/types'
import type { StepRunState } from '@/lib/project-run'
import { formatDuration } from '@/lib/format'
import { api } from '@/lib/api'
import { useUiStore } from '@/stores/ui'
import UiBadge from '@/ui/UiBadge.vue'
import UiButton from '@/ui/UiButton.vue'
import UiEmpty from '@/ui/UiEmpty.vue'
import UiSegmented from '@/ui/UiSegmented.vue'
import UiStatusDot from '@/ui/UiStatusDot.vue'
import JsonTree from '@/components/common/JsonTree.vue'
import UiIcon from '@/ui/UiIcon.vue'
import UiInlineError from '@/ui/UiInlineError.vue'
import { useI18n } from 'vue-i18n'

type RunUiStatus = 'idle' | 'running' | 'success' | 'failed' | 'stopped'

const props = defineProps<{
  steps: StepRunState[]
  runId: string | null
  runStatus: RunUiStatus
  durationMs: number | null
  error: string | null
}>()

const emit = defineEmits<{ select: [nodeKey: string] }>()

const ui = useUiStore()
const { t } = useI18n()

const RUN_LABEL = computed<Record<RunUiStatus, string>>(() => ({
  idle: t('project.run.idle'),
  running: t('project.run.running'),
  success: t('project.run.success'),
  failed: t('project.run.failed'),
  stopped: t('project.run.stopped')
}))

const RUN_TONE: Record<RunUiStatus, 'muted' | 'running' | 'success' | 'danger'> = {
  idle: 'muted',
  running: 'running',
  success: 'success',
  failed: 'danger',
  stopped: 'muted'
}

const NODE_TONE: Record<NodeStatus, 'muted' | 'running' | 'success' | 'danger' | 'warning'> = {
  pending: 'muted',
  running: 'running',
  success: 'success',
  failed: 'danger',
  skipped: 'muted',
  paused: 'warning'
}

const STATUS_LABEL = computed<Record<NodeStatus, string>>(() => ({
  pending: t('project.status.pending'),
  running: t('project.status.running'),
  success: t('project.status.success'),
  failed: t('project.status.failed'),
  skipped: t('project.status.skipped'),
  paused: t('project.status.paused')
}))

const selectedKey = ref<string | null>(null)
const mode = ref<'json' | 'table' | 'file'>('json')
const expandedStep = ref<string | null>(null)
/** 表格里被展开查看完整数据的行（数据视图的「表格」模式） */
const expandedRow = ref<number | null>(null)

const selected = computed(
  () => props.steps.find((step) => step.nodeKey === selectedKey.value) ?? null
)

const output = computed<unknown>(() => selected.value?.output ?? null)

/** 内层步骤明细（编排节点执行器旁挂在输出里的 `__steps`） */
const innerSteps = computed<Array<Record<string, unknown>>>(() => {
  const value = output.value
  if (!value || typeof value !== 'object') return []
  const steps = (value as Record<string, unknown>).__steps
  return Array.isArray(steps) ? (steps as Array<Record<string, unknown>>) : []
})

/** 把输出里的数组摊成表格：取第一个「对象数组」 */
const tableRows = computed<Array<Record<string, unknown>> | null>(() => {
  const value = output.value
  const pick = (candidate: unknown): Array<Record<string, unknown>> | null => {
    if (!Array.isArray(candidate) || !candidate.length) return null
    if (typeof candidate[0] !== 'object' || candidate[0] === null) return null
    return candidate.slice(0, 200) as Array<Record<string, unknown>>
  }
  if (Array.isArray(value)) return pick(value)
  if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (key === '__steps') continue
      const rows = pick(item)
      if (rows) return rows
    }
  }
  return null
})

const tableColumns = computed<string[]>(() => {
  const rows = tableRows.value ?? []
  const columns: string[] = []
  for (const row of rows.slice(0, 20)) {
    for (const key of Object.keys(row)) if (!columns.includes(key)) columns.push(key)
  }
  return columns
})

/** 输出里的文件路径（截图 / 下载节点的产物） */
const filePaths = computed<Array<{ key: string; path: string }>>(() => {
  const value = output.value
  if (!value || typeof value !== 'object') return []
  return Object.entries(value as Record<string, unknown>)
    .filter(([key, item]) => key !== '__steps' && looksLikePath(item))
    .map(([key, item]) => ({ key, path: String(item) }))
})

function looksLikePath(value: unknown): boolean {
  if (typeof value !== 'string' || value.length < 4) return false
  if (!/^([A-Za-z]:[\\/]|\/)/.test(value)) return false
  return /\.[A-Za-z0-9]{1,5}$/.test(value)
}

function cellText(value: unknown): string {
  if (value === null || value === undefined) return '—'
  if (typeof value === 'object') {
    const json = JSON.stringify(value)
    return json.length > 80 ? `${json.slice(0, 80)}…` : json
  }
  return String(value)
}

/** 摘要列：让「哪一步产出了什么」不用点开也能判断 */
function summaryOf(step: StepRunState): string {
  if (step.status === 'failed') return step.error ?? t('project.output.runFailed')
  if (step.status === 'skipped') return t('project.output.skippedUpstream')
  if (step.status === 'running') return t('project.output.executing')
  const value = step.output
  if (value === null || value === undefined) return '—'
  if (Array.isArray(value)) return t('project.output.arraySummary', { count: value.length })
  if (typeof value === 'object') {
    const keys = Object.keys(value as Record<string, unknown>).filter((key) => key !== '__steps')
    const json = JSON.stringify(value)
    return t('project.output.objectSummary', {
      count: keys.length,
      preview: json.length > 60 ? ` · ${json.slice(0, 60)}…` : ''
    })
  }
  return cellText(value)
}

function statusOfInner(step: Record<string, unknown>): NodeStatus {
  const status = step.status
  return typeof status === 'string' ? (status as NodeStatus) : 'pending'
}

watch(
  () => props.steps.map((step) => `${step.nodeKey}:${step.status}`).join('|'),
  () => {
    const failed = props.steps.find((step) => step.status === 'failed')
    const preferred = failed ?? props.steps.find((step) => step.status === 'success') ?? props.steps[0]
    if (!selectedKey.value && preferred) selectedKey.value = preferred.nodeKey
  },
  { immediate: true }
)

// 切环节时按数据形状挑一个默认视图，用户仍可手动切换
watch(selectedKey, () => {
  expandedStep.value = null
  expandedRow.value = null
  if (filePaths.value.length && !tableRows.value) mode.value = 'file'
  else if (tableRows.value) mode.value = 'table'
  else mode.value = 'json'
})

/** 该行是否有需要展开的对象/数组字段（决定行首箭头的显示） */
function rowHasExpandableCell(row: Record<string, unknown>): boolean {
  return Object.values(row).some((item) => item !== null && typeof item === 'object')
}

function selectStep(nodeKey: string): void {
  selectedKey.value = nodeKey
  emit('select', nodeKey)
}

async function reveal(path: string): Promise<void> {
  try {
    await api.app.revealPath(path)
  } catch (error) {
    ui.toast(t('project.output.revealFailed'), 'danger', error instanceof Error ? error.message : String(error))
  }
}
</script>

<template>
  <section class="output">
    <header class="bar hairline-b">
      <span class="section-label">{{ t('project.output.title') }}</span>
      <UiBadge size="sm" :tone="RUN_TONE[runStatus]">
        <UiStatusDot :status="runStatus" :size="6" />
        {{ RUN_LABEL[runStatus] }}
      </UiBadge>
      <span v-if="durationMs !== null" class="mono meta">{{ formatDuration(durationMs) }}</span>
      <span v-if="runId" class="mono meta">{{ runId }}</span>
      <span class="spacer" />
      <span class="mono meta">{{ t('project.output.stepCount', { count: steps.length }) }}</span>
    </header>

    <div v-if="runStatus === 'idle' && !steps.length" class="placeholder">
      <UiEmpty
        compact
        icon="play"
        :title="t('project.output.emptyTitle')"
        :description="t('project.output.emptyDesc')"
      />
    </div>

    <div v-else class="body">
      <!-- 环节列表 -->
      <div class="steps">
        <button
          v-for="step in steps"
          :key="step.nodeKey"
          class="step"
          :class="{ active: step.nodeKey === selectedKey, [`st-${step.status}`]: true }"
          @click="selectStep(step.nodeKey)"
        >
          <UiStatusDot :status="step.status" :size="7" />
          <span class="step-name">{{ step.name }}</span>
          <span class="step-summary">{{ summaryOf(step) }}</span>
          <span class="step-meta mono">
            <template v-if="step.durationMs !== null">{{ formatDuration(step.durationMs) }}</template>
            <template v-else>{{ STATUS_LABEL[step.status] }}</template>
          </span>
        </button>
      </div>

      <!-- 环节详情 -->
      <div class="detail scroll-area">
        <UiInlineError v-if="error" :detail="error" />

        <template v-if="selected">
          <div class="detail-head">
            <span class="detail-name">{{ selected.name }}</span>
            <UiBadge size="sm" :tone="NODE_TONE[selected.status]">
              {{ STATUS_LABEL[selected.status] }}
            </UiBadge>
            <span class="spacer" />
            <UiSegmented
              v-model="mode"
              size="sm"
              :items="[
                { value: 'json', label: t('project.output.viewJson') },
                { value: 'table', label: t('project.output.viewTable'), disabled: !tableRows },
                { value: 'file', label: t('project.output.viewFile'), disabled: !filePaths.length }
              ]"
            />
          </div>

          <!-- 工作流内部步骤：编排节点内部到底发生了什么 -->
          <div v-if="innerSteps.length" class="inner">
            <div class="inner-title">{{ t('project.output.innerSteps') }}</div>
            <div
              v-for="inner in innerSteps"
              :key="String(inner.key)"
              class="inner-row"
              :class="`st-${statusOfInner(inner)}`"
            >
              <button class="inner-main" @click="expandedStep = expandedStep === inner.key ? null : String(inner.key)">
                <UiStatusDot :status="statusOfInner(inner)" :size="6" />
                <span class="inner-name">{{ inner.name }}</span>
                <span class="inner-type mono">{{ inner.type }}</span>
                <UiIcon
                  :name="expandedStep === inner.key ? 'chevron-down' : 'chevron-right'"
                  class="inner-caret"
                />
              </button>
              <div v-if="expandedStep === inner.key" class="inner-body">
                <JsonTree :data="inner.output" :expand-depth="2" />
              </div>
            </div>
          </div>

          <div class="data">
            <div v-if="mode === 'json'" class="json-box">
              <JsonTree v-if="output !== null" :data="output" :expand-depth="2" />
              <p v-else class="muted">{{ t('project.output.noOutput') }}</p>
            </div>

            <div v-else-if="mode === 'table'" class="table-box">
              <p class="table-hint">{{ t('project.output.tableHint') }}</p>
              <table>
                <thead>
                  <tr>
                    <th v-for="column in tableColumns" :key="column">{{ column }}</th>
                  </tr>
                </thead>
                <tbody>
                  <template v-for="(row, index) in tableRows ?? []" :key="index">
                    <tr
                      class="data-row"
                      :class="{ expanded: expandedRow === index }"
                      @click="expandedRow = expandedRow === index ? null : index"
                    >
                      <td
                        v-for="column in tableColumns"
                        :key="column"
                        :class="{ 'cell-object': row[column] !== null && typeof row[column] === 'object' }"
                        :title="cellText(row[column])"
                      >
                        <UiIcon
                          v-if="column === tableColumns[0] && rowHasExpandableCell(row)"
                          :name="expandedRow === index ? 'chevron-down' : 'chevron-right'"
                          class="row-caret"
                        />
                        {{ cellText(row[column]) }}
                      </td>
                    </tr>
                    <tr v-if="expandedRow === index" class="row-detail">
                      <td :colspan="tableColumns.length">
                        <div class="row-detail-tree">
                          <JsonTree :data="row" :expand-depth="2" />
                        </div>
                      </td>
                    </tr>
                  </template>
                </tbody>
              </table>
            </div>

            <div v-else class="files">
              <div v-for="file in filePaths" :key="file.key" class="file">
                <UiIcon name="file" />
                <div class="file-info">
                  <span class="file-key">{{ file.key }}</span>
                  <span class="file-path mono">{{ file.path }}</span>
                </div>
                <UiButton variant="secondary" size="sm" icon="folder-open" @click="reveal(file.path)">
                  {{ t('project.output.reveal') }}
                </UiButton>
              </div>
            </div>
          </div>
        </template>

        <UiEmpty v-else compact icon="bullseye" :title="t('project.output.selectStep')" />
      </div>
    </div>
  </section>
</template>

<style scoped>
.output {
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
  background: var(--surface-panel);
}

.bar {
  display: flex;
  align-items: center;
  gap: 10px;
  flex: none;
  height: 34px;
  padding: 0 10px;
}

.spacer {
  flex: 1;
}

.meta {
  font-size: 11px;
  color: var(--text-tertiary);
}

.placeholder {
  display: flex;
  align-items: center;
  justify-content: center;
  flex: 1;
  background: var(--surface-sunken);
}

.body {
  display: flex;
  flex: 1;
  min-height: 0;
}

.steps {
  display: flex;
  flex-direction: column;
  flex: none;
  width: 268px;
  min-height: 0;
  border-right: 1px solid var(--border-default);
  overflow: auto;
}

.step {
  display: grid;
  grid-template-columns: 8px minmax(0, 1fr) auto;
  grid-template-areas: 'dot name meta' '. summary summary';
  align-items: center;
  gap: 2px 8px;
  padding: 8px 10px;
  border: none;
  border-bottom: 1px solid var(--border-subtle);
  background: transparent;
  font-family: inherit;
  text-align: left;
  cursor: pointer;
  transition: background var(--t-fast) var(--ease);
}

.step:hover {
  background: var(--surface-chip);
}

.step.active {
  background: var(--surface-chip);
  box-shadow: inset 2px 0 0 var(--surface-inverse);
}

.step :deep(.dot) {
  grid-area: dot;
}

.step-name {
  grid-area: name;
  font-size: 11px;
  font-weight: 500;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.step-summary {
  grid-area: summary;
  font-size: 11px;
  color: var(--text-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.step-meta {
  grid-area: meta;
  font-size: 11px;
  color: var(--text-tertiary);
}

.step.st-failed .step-summary {
  color: var(--state-danger-text);
}

.detail {
  flex: 1;
  min-width: 0;
  padding: 10px 12px;
}

.detail-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 10px;
}

.detail-name {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-primary);
}



.error pre {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
  line-height: 1.6;
}

.inner {
  margin-bottom: 10px;
  border: 1px solid var(--border-default);
  border-radius: var(--r-card);
  overflow: hidden;
}

.inner-title {
  padding: 6px 10px;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--surface-chip);
  font-size: 11px;
  font-weight: 600;
  color: var(--text-secondary);
}

.inner-row {
  border-bottom: 1px solid var(--border-subtle);
}

.inner-row:last-child {
  border-bottom: none;
}

.inner-main {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  padding: 6px 10px;
  border: none;
  background: transparent;
  font-family: inherit;
  text-align: left;
  cursor: pointer;
}

.inner-main:hover {
  background: var(--surface-chip);
}

.inner-name {
  flex: 1;
  min-width: 0;
  font-size: 11px;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.inner-type {
  font-size: 11px;
  color: var(--text-tertiary);
}

.inner-caret {
  font-size: 11px;
  color: var(--text-tertiary);
}

.inner-row.st-failed .inner-name {
  color: var(--state-danger-text);
}

.inner-body {
  padding: 6px 10px 10px;
  background: var(--surface-sunken);
  max-height: 220px;
  overflow: auto;
}

.json-box {
  padding: 10px;
  border: 1px solid var(--border-default);
  border-radius: var(--r-card);
  background: var(--surface-sunken);
  max-height: 320px;
  overflow: auto;
}

.muted {
  margin: 0;
  font-size: 11px;
  color: var(--text-tertiary);
}

.table-box {
  border: 1px solid var(--border-default);
  border-radius: var(--r-card);
  overflow: auto;
  max-height: 320px;
}

.table-hint {
  margin: 0;
  padding: 5px 10px;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--surface-chip);
  font-size: 11px;
  color: var(--text-tertiary);
}

table {
  width: 100%;
  border-collapse: collapse;
  font-size: 11px;
}

th,
td {
  padding: 7px 10px;
  border-bottom: 1px solid var(--border-subtle);
  text-align: left;
  white-space: nowrap;
  max-width: 260px;
  overflow: hidden;
  text-overflow: ellipsis;
}

th {
  position: sticky;
  top: 0;
  background: var(--surface-chip);
  color: var(--text-secondary);
  font-weight: 600;
}

td {
  color: var(--text-secondary);
}

/* 行可点击展开完整数据 */
.data-row {
  cursor: pointer;
}

.data-row:hover td {
  background: var(--surface-chip);
}

.data-row.expanded td {
  background: var(--surface-chip);
}

.row-caret {
  flex: none;
  font-size: 11px;
  color: var(--text-tertiary);
}

td .row-caret {
  margin-right: 4px;
}

/* 对象/数组单元格：等宽字体提示这是一段 JSON */
td.cell-object {
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 11px;
  color: var(--text-tertiary);
}

.row-detail td {
  padding: 0;
  background: var(--surface-sunken);
  white-space: normal;
  max-width: none;
  overflow: visible;
}

.row-detail-tree {
  max-height: 220px;
  overflow: auto;
  padding: 8px 10px;
}

.files {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.file {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px;
  border: 1px solid var(--border-default);
  border-radius: var(--r-card);
}

.file-info {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1;
}

.file-key {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-primary);
}

.file-path {
  font-size: 11px;
  color: var(--text-tertiary);
  word-break: break-all;
}
</style>
