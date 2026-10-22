<script setup lang="ts">
/**
 * M10 运行日志中心：筛选 → 列表 → 节点级详情（时间线 + 错误堆栈 + 输入输出快照）。
 */
import ContextBar from '@/components/shell/ContextBar.vue'
import UiButton from '@/ui/UiButton.vue'
import UiChip from '@/ui/UiChip.vue'
import UiInput from '@/ui/UiInput.vue'
import UiBadge from '@/ui/UiBadge.vue'
import UiEmpty from '@/ui/UiEmpty.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiSelect from '@/ui/UiSelect.vue'
import UiStatusDot from '@/ui/UiStatusDot.vue'
import UiMono from '@/ui/UiMono.vue'
import UiIcon from '@/ui/UiIcon.vue'
import UiLoading from '@/ui/UiLoading.vue'
import UiInlineError from '@/ui/UiInlineError.vue'
import UiDialog from '@/ui/UiDialog.vue'
import UiSegmented from '@/ui/UiSegmented.vue'
import RunMemoryChart from '@/components/log/RunMemoryChart.vue'
import ConfirmDialog from '@/components/common/ConfirmDialog.vue'
import JsonTree from '@/components/common/JsonTree.vue'
import { useLogStore, type TimeRange } from '@/stores/log'
import { useUiStore } from '@/stores/ui'
import { api } from '@/lib/api'
import { formatDuration, formatMemory, formatTime, shortPath } from '@/lib/format'
import type { Project, RunStatus, TriggerType } from '@shared/types'
import { useI18n } from 'vue-i18n'

const route = useRoute()
const router = useRouter()
const log = useLogStore()
const ui = useUiStore()
const { t } = useI18n()

/* 选项文案随语言切换重建，所以用 computed 而不是模块级常量 */
const STATUS_FILTERS = computed(() => [
  { value: 'all' as const, label: t('logs.filters.all') },
  { value: 'success' as const, label: t('logs.filters.success') },
  { value: 'failed' as const, label: t('logs.filters.failed') },
  { value: 'stopped' as const, label: t('logs.filters.stopped') },
  { value: 'running' as const, label: t('logs.filters.running') }
])

const TRIGGER_OPTIONS = computed(() => [
  { value: 'all', label: t('logs.triggers.all') },
  { value: 'manual', label: t('logs.triggers.manual') },
  { value: 'cron', label: t('logs.triggers.cron') },
  { value: 'upstream', label: t('logs.triggers.upstream') }
])

const RANGE_OPTIONS = computed(() => [
  { value: 'all', label: t('logs.ranges.all') },
  { value: 'today', label: t('logs.ranges.today') },
  { value: '7d', label: t('logs.ranges.last7d') }
])

const projects = ref<Project[]>([])
const projectOptions = computed(() => [
  { value: '', label: t('logs.allProjects') },
  ...projects.value.map((item) => ({ value: item.id, label: item.name }))
])

const TONE: Record<string, 'running' | 'success' | 'warning' | 'danger' | 'neutral'> = {
  running: 'running',
  paused: 'warning',
  queued: 'neutral',
  success: 'success',
  failed: 'danger',
  stopped: 'neutral'
}

/** 状态词与筛选条保持一致（成功/失败/中止/运行中），暂停与排队沿用运行卡片的说法 */
const STATUS_LABEL = computed<Record<string, string>>(() => ({
  running: t('logs.filters.running'),
  paused: t('runCard.status.paused'),
  queued: t('runCard.status.queued'),
  success: t('logs.filters.success'),
  failed: t('logs.filters.failed'),
  stopped: t('logs.filters.stopped')
}))

const TRIGGER_KEYS = new Set(['manual', 'cron', 'upstream'])

/** 库里存的是 manual/cron/upstream，显示时翻译；未知值原样给出。 */
function triggerLabel(trigger: string): string {
  return TRIGGER_KEYS.has(trigger) ? t(`logs.triggers.${trigger}`) : trigger
}

const clearOpen = ref(false)

/* ---------------- 导出（S5：M10 导出） ---------------- */
const exportOpen = ref(false)
const exportFormat = ref<'csv' | 'json'>('csv')
const exporting = ref(false)

async function doExport(): Promise<void> {
  exporting.value = true
  try {
    const path = await api.log.export({ ...log.query, format: exportFormat.value })
    if (path) {
      exportOpen.value = false
      ui.toast(t('logs.toast.exported'), 'success', shortPath(path))
    }
  } catch (error) {
    ui.toast(t('logs.toast.exportFailed'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    exporting.value = false
  }
}

/* ---------------- 虚拟滚动（S6：日志万级虚拟滚动） ---------------- */
const ROW_HEIGHT = 48
/** 视口上下各多渲染几行：快速滚动时不会看到空白，也不会把整页 DOM 都建出来 */
const OVERSCAN = 8
const scrollEl = ref<HTMLElement | null>(null)
const scrollTop = ref(0)
const viewportHeight = ref(600)

const visibleRange = computed(() => {
  const count = log.items.length
  const start = Math.max(0, Math.floor(scrollTop.value / ROW_HEIGHT) - OVERSCAN)
  const end = Math.min(
    count,
    Math.ceil((scrollTop.value + viewportHeight.value) / ROW_HEIGHT) + OVERSCAN
  )
  return { start, end }
})

const visibleRows = computed(() =>
  log.items
    .slice(visibleRange.value.start, visibleRange.value.end)
    .map((record, index) => ({
      record,
      top: (visibleRange.value.start + index) * ROW_HEIGHT
    }))
)

const canvasHeight = computed(() => log.items.length * ROW_HEIGHT)

/**
 * 视口没被填满时继续拉下一批。
 * 首屏只有 100 条、窗口很高时，用户看不到滚动条也就没法触发「滚动加载」。
 */
function maybeFill(): void {
  const el = scrollEl.value
  if (!el || !log.hasMore || log.loadingMore) return
  if (el.scrollHeight <= el.clientHeight + ROW_HEIGHT * 2) void log.loadMore()
}

function measure(): void {
  const el = scrollEl.value
  if (!el) return
  viewportHeight.value = el.clientHeight
  maybeFill()
}

function onScroll(event: Event): void {
  const el = event.target as HTMLElement
  scrollTop.value = el.scrollTop
  viewportHeight.value = el.clientHeight
  if (el.scrollTop + el.clientHeight >= canvasHeight.value - ROW_HEIGHT * 4) {
    void log.loadMore()
  }
}

/** 重新筛选后回到顶部，并重新测量视口（可能同时需要补拉） */
watch(
  () => log.revision,
  async () => {
    scrollTop.value = 0
    if (scrollEl.value) scrollEl.value.scrollTop = 0
    await nextTick()
    measure()
  }
)

watch(
  () => log.items.length,
  () => void nextTick(measure)
)

const detailEvents = computed(() => log.detail?.events ?? [])

/* ---------------- 失败截图 ---------------- */

/** 运行级错误与节点事件里都可能带截图路径（编排运行失败在深层节点时走后者） */
const screenshotPaths = computed<string[]>(() => {
  const paths: string[] = []
  const fromError = log.detail?.record.error?.screenshotPath
  if (fromError) paths.push(fromError)
  for (const event of detailEvents.value) {
    if (!event.payload || typeof event.payload !== 'object') continue
    const value = (event.payload as { screenshotPath?: unknown }).screenshotPath
    if (typeof value === 'string' && value && !paths.includes(value)) paths.push(value)
  }
  return paths
})

const screenshots = ref<Array<{ path: string; dataUrl: string | null }>>([])
const shotLoading = ref(false)

watch(
  () => screenshotPaths.value.join('|'),
  async () => {
    screenshots.value = []
    if (!screenshotPaths.value.length) return
    shotLoading.value = true
    try {
      screenshots.value = await Promise.all(
        screenshotPaths.value.map(async (path) => ({ path, dataUrl: await log.screenshot(path) }))
      )
    } finally {
      shotLoading.value = false
    }
  },
  { immediate: true }
)

/* ---------------- 节点级输出与上下文快照 ---------------- */

/**
 * 节点级输出取 `record.context.nodeOutputs`（完整数据），
 * 而不是时间线里的事件 payload —— 后者为了不撑爆 IPC/DB 会被引擎截到 2000 字符。
 */
const nodeOutputs = computed(() => {
  const context = log.detail?.record.context as { nodeOutputs?: Record<string, unknown> } | null
  const outputs = context?.nodeOutputs ?? {}
  const names = new Map<string, string>()
  for (const event of detailEvents.value) {
    if (event.nodeKey && event.nodeName) names.set(event.nodeKey, event.nodeName)
  }
  return Object.entries(outputs).map(([key, output]) => ({
    key,
    name: names.get(key) ?? key,
    output
  }))
})

/** 失败节点进入时的输入快照（引擎在 node:failed 事件里附带的） */
const errorInputSnapshot = computed<unknown>(() => {
  const failed = detailEvents.value.find((event) => event.event === 'failed' && event.payload)
  if (!failed?.payload || typeof failed.payload !== 'object') return null
  return (failed.payload as { inputs?: unknown }).inputs ?? null
})

async function revealShot(path: string): Promise<void> {
  try {
    await api.app.revealPath(path)
  } catch (error) {
    ui.toast(t('logs.toast.revealFailed'), 'danger', error instanceof Error ? error.message : String(error))
  }
}

async function copyShot(path: string): Promise<void> {
  await api.clipboard.writeText(path)
  ui.toast(t('logs.toast.copiedPath'), 'success')
}

watch(
  () => route.query.runId,
  (runId) => {
    if (typeof runId === 'string') void log.open(runId)
  },
  { immediate: true }
)

onMounted(async () => {
  void log.refresh()
  projects.value = await api.project.list().catch(() => [])
  // 等首屏数据渲染完再测量一次，决定是否需要立刻续拉
  await nextTick()
  measure()
})

async function removeOne(runId: string): Promise<void> {
  await log.removeRuns([runId])
  ui.toast(t('logs.toast.deleted'), 'neutral')
}

async function confirmClear(): Promise<void> {
  const removed = await log.clearAll()
  clearOpen.value = false
  ui.toast(t('logs.toast.cleared', { count: removed }), 'neutral')
}
</script>

<template>
  <div class="page">
    <ContextBar :title="t('logs.title')">
      <div class="filters">
        <UiChip
          v-for="item in STATUS_FILTERS"
          :key="item.value"
          clickable
          :active="log.query.status === item.value"
          @click="log.setStatus(item.value as RunStatus | 'all')"
        >
          {{ item.label }}
        </UiChip>
        <span class="divider" />
        <UiInput
          v-model="log.query.keyword as string"
          class="filter-input"
          size="sm"
          prefix-icon="search"
          :placeholder="t('logs.searchPlaceholder')"
          clearable
          @enter="log.refresh()"
        />
        <UiSelect
          class="filter-select"
          size="sm"
          :model-value="log.query.projectId ?? ''"
          :options="projectOptions"
          @update:model-value="log.setProject"
        />
        <UiSelect
          class="filter-select trigger"
          size="sm"
          :model-value="log.query.trigger ?? 'all'"
          :options="TRIGGER_OPTIONS"
          @update:model-value="log.setTrigger($event as TriggerType | 'all')"
        />
        <UiSelect
          class="filter-select range"
          size="sm"
          :model-value="log.range"
          :options="RANGE_OPTIONS"
          @update:model-value="log.setRange($event as TimeRange)"
        />
        <UiChip
          clickable
          :active="!!log.query.onlyFailures"
          @click="log.query.onlyFailures = !log.query.onlyFailures; log.refresh()"
        >
          {{ t('logs.onlyFailures') }}
        </UiChip>
        <UiChip
          clickable
          :active="log.query.isTest === null"
          :title="t('logs.includeTestsHint')"
          @click="log.setIncludeTests(log.query.isTest !== null)"
        >
          {{ t('logs.includeTests') }}
        </UiChip>
      </div>

      <template #actions>
        <UiIconButton icon="refresh" :title="t('logs.refresh')" @click="log.refresh()" />
        <UiButton variant="secondary" size="sm" icon="download" @click="exportOpen = true">
          {{ t('logs.export') }}
        </UiButton>
        <UiButton variant="secondary" size="sm" icon="eraser" @click="clearOpen = true">
          {{ t('logs.clear') }}
        </UiButton>
      </template>
    </ContextBar>

    <div class="split">
      <!-- 列表 -->
      <div class="list">
        <div class="table-head">
          <span>{{ t('logs.table.status') }}</span>
          <span>{{ t('logs.table.name') }}</span>
          <span>{{ t('logs.table.trigger') }}</span>
          <span class="right">{{ t('logs.table.started') }}</span>
          <span class="right">{{ t('logs.table.duration') }}</span>
          <span class="right">{{ t('logs.table.peakMemory') }}</span>
          <span />
        </div>

        <div ref="scrollEl" class="table-body scroll-area" @scroll.passive="onScroll">
          <!-- 只渲染可视窗口内的行：滚动容器高度由总条数撑开，行用 absolute + translateY 定位 -->
          <div class="v-canvas" :style="{ height: `${canvasHeight}px` }">
            <button
              v-for="entry in visibleRows"
              :key="entry.record.id"
              class="row v-row"
              :class="{ active: entry.record.id === log.selectedId }"
              :style="{ transform: `translateY(${entry.top}px)` }"
              @click="log.open(entry.record.id)"
            >
              <span class="cell">
                <UiBadge :tone="TONE[entry.record.status] ?? 'neutral'" size="sm">
                  <UiStatusDot :status="entry.record.status" :size="6" />
                  {{ STATUS_LABEL[entry.record.status] ?? entry.record.status }}
                </UiBadge>
              </span>
              <span class="cell stack">
                <!-- 项目级运行没有 workflowName（它横跨多条工作流），退回项目名；
                     工作流被删后两者都为空，给一个明确说法而不是「—」 -->
                <span class="strong">
                  {{ entry.record.workflowName ?? entry.record.projectName ?? t('logs.table.sourceDeleted') }}
                </span>
                <span class="sub mono">
                  {{ entry.record.projectName ?? t('logs.table.testRun')
                  }}{{ entry.record.isTest ? t('logs.table.testSuffix') : '' }}
                </span>
              </span>
              <span class="cell">{{ triggerLabel(entry.record.trigger) }}</span>
              <span class="cell right mono">{{ formatTime(entry.record.startedAt) }}</span>
              <span class="cell right mono">{{ formatDuration(entry.record.durationMs) }}</span>
              <span class="cell right mono">{{ formatMemory(entry.record.peakMemoryMb) }}</span>
              <span class="cell right ops">
                <UiIconButton
                  icon="trash"
                  size="sm"
                  :title="t('logs.table.deleteRecord')"
                  @click.stop="removeOne(entry.record.id)"
                />
              </span>
            </button>
          </div>

          <UiEmpty
            v-if="!log.items.length && !log.loading"
            icon="align-left"
            :title="t('logs.empty.listTitle')"
            :description="t('logs.empty.listDesc')"
          />

          <UiLoading v-if="log.loadingMore" compact :text="t('logs.loadingMore')" />
        </div>

        <footer class="table-foot">
          <span class="mono">
            {{ t('logs.footerLoaded', { total: log.total, loaded: log.items.length }) }}
          </span>
          <span class="mono foot-hint">
            {{ log.hasMore ? t('logs.footerMore') : t('logs.footerDone') }}
          </span>
        </footer>
      </div>

      <!-- 详情 -->
      <aside class="detail" :class="{ empty: !log.detail }">
        <template v-if="log.detail">
          <header class="detail-head">
            <div class="detail-title">
              <h3>
                {{
                  log.detail.record.workflowName ??
                  log.detail.record.projectName ??
                  t('logs.detail.title')
                }}
              </h3>
              <UiBadge :tone="TONE[log.detail.record.status] ?? 'neutral'" size="sm">
                {{ STATUS_LABEL[log.detail.record.status] ?? log.detail.record.status }}
              </UiBadge>
            </div>
            <UiIconButton
              icon="times"
              size="md"
              :title="t('logs.detail.close')"
              @click="log.closeDetail()"
            />
          </header>

          <div class="detail-body scroll-area">
            <dl class="facts">
              <div>
                <dt>{{ t('logs.detail.runId') }}</dt>
                <dd><UiMono :text="log.detail.record.id" copyable /></dd>
              </div>
              <div>
                <dt>{{ t('logs.detail.trigger') }}</dt>
                <dd>{{ triggerLabel(log.detail.record.trigger) }}</dd>
              </div>
              <div>
                <dt>{{ t('logs.detail.started') }}</dt>
                <dd class="mono">{{ formatTime(log.detail.record.startedAt) }}</dd>
              </div>
              <div>
                <dt>{{ t('logs.detail.ended') }}</dt>
                <dd class="mono">{{ formatTime(log.detail.record.endedAt) }}</dd>
              </div>
              <div>
                <dt>{{ t('logs.detail.duration') }}</dt>
                <dd class="mono">{{ formatDuration(log.detail.record.durationMs) }}</dd>
              </div>
              <div>
                <dt>{{ t('logs.detail.peakMemory') }}</dt>
                <dd class="mono">{{ formatMemory(log.detail.record.peakMemoryMb) }}</dd>
              </div>
            </dl>

            <RunMemoryChart
              :samples="log.samples"
              :peak="log.detail.record.peakMemoryMb"
            />

            <section v-if="log.detail.record.error" class="error-block">
              <h4 class="block-title">{{ t('logs.detail.error') }}</h4>
              <UiInlineError
                icon="exclamation-circle"
                :message="log.detail.record.error.message"
                :detail="log.detail.record.error.stack"
              />
            </section>

            <section v-if="screenshots.length || shotLoading" class="shot-block">
              <h4 class="block-title">{{ t('logs.detail.screenshots') }}</h4>
              <p class="hint">{{ t('logs.detail.screenshotsHint') }}</p>
              <div v-for="shot in screenshots" :key="shot.path" class="shot">
                <img
                  v-if="shot.dataUrl"
                  :src="shot.dataUrl"
                  :alt="t('logs.detail.screenshotAlt')"
                />
                <div v-else class="shot-missing">{{ t('logs.detail.screenshotMissing') }}</div>
                <div class="shot-foot">
                  <span class="shot-path mono" :title="shot.path">{{ shortPath(shot.path, 46) }}</span>
                  <div class="shot-ops">
                    <UiIconButton
                      icon="folder-open"
                      size="sm"
                      :title="t('logs.detail.reveal')"
                      @click="revealShot(shot.path)"
                    />
                    <UiIconButton
                      icon="copy"
                      size="sm"
                      :title="t('logs.detail.copyPath')"
                      @click="copyShot(shot.path)"
                    />
                  </div>
                </div>
              </div>
            </section>

            <section v-if="errorInputSnapshot" class="snapshot-block">
              <h4 class="block-title">{{ t('logs.detail.snapshot') }}</h4>
              <p class="hint">{{ t('logs.detail.snapshotHint') }}</p>
              <div class="json-box">
                <JsonTree :data="errorInputSnapshot" :expand-depth="2" />
              </div>
            </section>

            <section v-if="nodeOutputs.length" class="outputs-block">
              <h4 class="block-title">
                {{ t('logs.detail.outputs', { count: nodeOutputs.length }) }}
              </h4>
              <p class="hint">{{ t('logs.detail.outputsHint') }}</p>
              <details v-for="item in nodeOutputs" :key="item.key" class="output-item">
                <summary>
                  <span class="output-name">{{ item.name }}</span>
                  <span class="output-key mono">{{ item.key }}</span>
                </summary>
                <div class="json-box">
                  <JsonTree :data="item.output" :expand-depth="1" />
                </div>
              </details>
            </section>

            <section class="timeline-block">
              <h4 class="block-title">
                {{ t('logs.detail.events', { count: detailEvents.length }) }}
              </h4>
              <ol class="timeline">
                <li v-for="event in detailEvents" :key="event.id" class="event">
                  <span class="rail">
                    <UiStatusDot :status="event.status" :size="7" />
                  </span>
                  <div class="event-main">
                    <div class="event-head">
                      <span class="event-node">{{ event.nodeName || event.nodeKey }}</span>
                      <span class="event-meta mono">
                        {{ event.event }}
                        <template v-if="event.durationMs !== null"> · {{ formatDuration(event.durationMs) }}</template>
                      </span>
                    </div>
                    <p v-if="event.message" class="event-message">{{ event.message }}</p>
                    <pre v-if="event.payload" class="event-payload mono">{{
                      JSON.stringify(event.payload, null, 2)
                    }}</pre>
                  </div>
                </li>
              </ol>
            </section>
          </div>
        </template>

        <UiEmpty
          v-else
          icon="eye-dropper"
          :title="t('logs.empty.detailTitle')"
          :description="t('logs.empty.detailDesc')"
        />
      </aside>
    </div>

    <ConfirmDialog
      :open="clearOpen"
      danger
      :title="t('logs.clearTitle')"
      :description="t('logs.clearDesc')"
      :confirm-text="t('logs.clearConfirm')"
      @cancel="clearOpen = false"
      @confirm="confirmClear"
    />

    <UiDialog
      :open="exportOpen"
      :title="t('logs.exportTitle')"
      :description="t('logs.exportDesc')"
      @close="exportOpen = false"
    >
      <UiSegmented
        v-model="exportFormat"
        :items="[
          { value: 'csv', label: t('logs.exportCsv') },
          { value: 'json', label: t('logs.exportJson') }
        ]"
      />
      <p class="export-summary">{{ t('logs.exportSummary', { count: log.total }) }}</p>
      <template #footer>
        <UiButton variant="secondary" :disabled="exporting" @click="exportOpen = false">
          {{ t('common.cancel') }}
        </UiButton>
        <UiButton variant="primary" icon="download" :loading="exporting" @click="doExport">
          {{ t('logs.exportChoose') }}
        </UiButton>
      </template>
    </UiDialog>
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

/* 筛选控件：宽屏按设计尺寸；窄屏等比收缩而不是把表格挤没 */
.filter-input {
  width: 164px;
}

.filter-select {
  width: 152px;
}

.filter-select.trigger {
  width: 132px;
}

.filter-select.range {
  width: 118px;
}

@media (max-width: 1280px) {
  .filter-input,
  .filter-select,
  .filter-select.trigger,
  .filter-select.range {
    flex: 0 1 140px;
    width: auto;
    min-width: 96px;
  }
}

.export-summary {
  margin: 12px 0 0;
  font-size: 12px;
  color: var(--text-secondary);
}

.divider {
  width: 1px;
  height: 16px;
  margin: 0 4px;
  background: var(--border-default);
}

/* ---- 失败截图 / 节点级输出 ---- */
.shot-block,
.snapshot-block,
.outputs-block {
  margin-bottom: 18px;
}

.hint {
  margin: 0 0 8px;
  font-size: 11px;
  line-height: 1.5;
  color: var(--text-tertiary);
}

.shot {
  overflow: hidden;
  border: 1px solid var(--border-default);
  border-radius: var(--r-card);
  background: var(--surface-sunken);
}

.shot + .shot {
  margin-top: 8px;
}

/**
 * 截图按原始比例缩放：只给上下限、**不强制 width: 100%**。
 * 强制宽度会在窄面板里把 1280×800 的整页截图压扁（实测踩过），
 * 交给浏览器按 max-width/max-height 等比缩才是最稳的。
 */
.shot img {
  display: block;
  max-width: 100%;
  max-height: 320px;
  margin: 0 auto;
  object-fit: contain;
}

.shot-missing {
  padding: 18px;
  font-size: 11px;
  color: var(--text-tertiary);
  text-align: center;
}

.shot-foot {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px 6px 10px;
  border-top: 1px solid var(--border-default);
  background: var(--surface-panel);
}

.shot-path {
  flex: 1;
  min-width: 0;
  font-size: 11px;
  color: var(--text-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.shot-ops {
  display: flex;
  gap: 2px;
  flex: none;
}

.json-box {
  max-height: 320px;
  padding: 8px 10px;
  overflow: auto;
  border-radius: var(--r-card);
  background: var(--surface-sunken);
}

.output-item {
  margin-bottom: 6px;
  border: 1px solid var(--border-default);
  border-radius: var(--r-card);
  overflow: hidden;
}

.output-item summary {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 10px;
  font-size: 11px;
  color: var(--text-primary);
  cursor: pointer;
}

.output-item summary:hover {
  background: var(--surface-hover);
}

.output-item[open] summary {
  border-bottom: 1px solid var(--border-default);
}

.output-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.output-key {
  flex: none;
  font-size: 11px;
  color: var(--text-tertiary);
}

.output-item .json-box {
  border-radius: 0;
}

.split {
  display: flex;
  flex: 1;
  min-height: 0;
}

.list {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  background: var(--surface-panel);
}

.table-head,
.row {
  display: grid;
  grid-template-columns: 104px minmax(0, 1fr) 72px 148px 84px 96px 40px;
  align-items: center;
  gap: 10px;
  /* Aura：行的水平内边距 = 面板内边距，列表从面板边缘「通到底」 */
  padding: 0 var(--pad-panel);
}

.table-head {
  height: 40px;
  font-size: 11px;
  font-weight: 500;
  color: var(--text-secondary);
  border-bottom: 1px solid var(--border-default);
}

.table-body {
  flex: 1;
  min-height: 0;
}

/* 虚拟滚动：容器按总高度撑开，行绝对定位、只渲染窗口内的条目 */
.v-canvas {
  position: relative;
  width: 100%;
}

.v-row {
  position: absolute;
  top: 0;
  left: 0;
  will-change: transform;
}

.foot-hint {
  font-size: 11px;
  color: var(--text-tertiary);
}

.row {
  height: 48px;
  width: 100%;
  border: none;
  border-bottom: 1px solid var(--border-default);
  background: transparent;
  font-family: inherit;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: var(--text-body);
  text-align: left;
  cursor: pointer;
  transition: background var(--t-fast) var(--ease);
}

.row:last-child {
  border-bottom: 0;
}

.row:hover {
  background: var(--surface-hover);
}

.row.active {
  background: var(--surface-selected);
}

.cell {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cell.stack {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.cell.right {
  text-align: right;
}

.cell.ops {
  text-align: right;
}

.strong {
  font-size: 12px;
  color: var(--text-primary);
}

.sub {
  font-size: 11px;
  color: var(--text-tertiary);
}

.table-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 40px;
  padding: 0 var(--pad-panel);
  border-top: 1px solid var(--border-default);
  font-size: 11px;
  color: var(--text-secondary);
}

/* ---- 详情 ---- */
.detail {
  display: flex;
  flex-direction: column;
  width: 460px;
  flex: none;
  border-left: 1px solid var(--border-default);
  background: var(--surface-panel);
}

/* 窄窗口优先保列表：详情按两档收窄，1024 以下再让列表勉强可用 */
@media (max-width: 1280px) {
  .detail {
    width: 380px;
  }
}

@media (max-width: 1024px) {
  .detail {
    width: 320px;
  }
}

.detail.empty {
  align-items: center;
  justify-content: center;
}

.detail-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex: none;
  height: 44px;
  padding: 0 12px;
  border-bottom: 1px solid var(--border-default);
}

.detail-title {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.detail-title h3 {
  font-size: 13px;
  font-weight: 700;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.detail-body {
  flex: 1;
  min-height: 0;
  padding: 14px;
}

.facts {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px 14px;
  margin: 0 0 18px;
}

.facts > div {
  min-width: 0;
}

.facts dt {
  font-size: 11px;
  font-weight: 500;
  color: var(--text-tertiary);
}

.facts dd {
  margin: 3px 0 0;
  font-size: 11px;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
}

.block-title {
  margin: 0 0 8px;
  font-size: 11px;
  font-weight: 700;
  color: var(--text-primary);
}

/* 外边距留给分节节奏，内框由 UiInlineError 负责 */
.error-block {
  margin-bottom: 18px;
}

.timeline {
  margin: 0;
  padding: 0 0 0 4px;
  list-style: none;
}

.event {
  display: flex;
  gap: 10px;
  padding-bottom: 12px;
}

.event .rail {
  position: relative;
  flex: none;
  display: flex;
  justify-content: center;
  width: 12px;
  padding-top: 4px;
}

.event .rail::after {
  content: '';
  position: absolute;
  top: 14px;
  bottom: -12px;
  width: 1px;
  background: var(--border-default);
}

.event:last-child .rail::after {
  display: none;
}

.event-main {
  flex: 1;
  min-width: 0;
}

.event-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}

.event-node {
  font-size: 12px;
  font-weight: 500;
  color: var(--text-primary);
}

.event-meta {
  font-size: 11px;
  color: var(--text-tertiary);
  white-space: nowrap;
}

.event-message {
  margin: 4px 0 0;
  font-size: 11px;
  color: var(--text-secondary);
  word-break: break-word;
}

.event-payload {
  max-height: 200px;
  margin: 6px 0 0;
  padding: 8px;
  overflow: auto;
  border-radius: var(--r-card);
  background: var(--surface-sunken);
  font-size: 11px;
  line-height: 1.55;
  color: var(--text-secondary);
  white-space: pre-wrap;
}
</style>
