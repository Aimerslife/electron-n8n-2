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
import UiLoading from '@/ui/UiLoading.vue'
import UiInlineError from '@/ui/UiInlineError.vue'
import UiDialog from '@/ui/UiDialog.vue'
import UiSegmented from '@/ui/UiSegmented.vue'
import Accordion from 'primevue/accordion'
import AccordionPanel from 'primevue/accordionpanel'
import AccordionHeader from 'primevue/accordionheader'
import AccordionContent from 'primevue/accordioncontent'
import RunMemoryChart from '@/components/log/RunMemoryChart.vue'
import ConfirmDialog from '@/components/common/ConfirmDialog.vue'
import JsonTree from '@/components/common/JsonTree.vue'
import JsonTableDialog from '@/components/common/JsonTableDialog.vue'
import { hasTableData } from '@/lib/table-view'
import { createFreshnessGate } from '@/lib/freshness'
import { unwrapJsonForDisplay } from '@/lib/preview'
import { useLogStore, type TimeRange } from '@/stores/log'
import { useUiStore } from '@/stores/ui'
import { api } from '@/lib/api'
import { formatDuration, formatMemory, formatTime, shortPath } from '@/lib/format'
import { classifyError, httpStatusOf } from '@/lib/error-friendly'
import type { Project, RunStatus, TriggerType } from '@shared/types'
import { useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'

const route = useRoute()
const router = useRouter()
const log = useLogStore()
const ui = useUiStore()
const { t } = useI18n()

/** 详情面板错误的归类（人话摘要用）；无错误时为 unknown 不渲染 */
const errorKind = computed(() => classifyError(log.detail?.record.error?.message ?? ''))
const errorCode = computed(() => httpStatusOf(log.detail?.record.error?.message ?? ''))

/**
 * 登录失效错误的「打开工作流重新登录」入口：
 * 凭证与登录态在工作流编辑器里维护，跳转后可在原地重新登录。
 */
const authWorkflowLink = computed<{ path: string; query: Record<string, string> } | null>(() => {
  const rec = log.detail?.record
  if (!rec?.workflowId) return null
  const query: Record<string, string> = {}
  if (rec.projectId) query.project = rec.projectId
  const nodeKey = rec.error?.nodeKey
  if (nodeKey) query.node = nodeKey
  return { path: `/workflow/${rec.workflowId}`, query }
})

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

let screenshotLoadSeq = 0
watch(
  () => screenshotPaths.value.join('|'),
  async () => {
    screenshots.value = []
    if (!screenshotPaths.value.length) return
    // 连续打开两条运行记录时，慢的旧请求不能覆盖新记录的截图列表
    const seq = ++screenshotLoadSeq
    shotLoading.value = true
    try {
      const loaded = await Promise.all(
        screenshotPaths.value.map(async (path) => ({ path, dataUrl: await log.screenshot(path) }))
      )
      if (seq !== screenshotLoadSeq) return
      screenshots.value = loaded
    } finally {
      if (seq === screenshotLoadSeq) shotLoading.value = false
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
    output,
    /** 有数组才给「表格」入口，判定与表格弹窗共用同一套规则 */
    tableable: hasTableData(output)
  }))
})

/* ---------------- 数组表格弹窗 ---------------- */

const tableOpen = ref(false)
const tableTitle = ref('')
const tableData = ref<unknown>(null)

function openTable(title: string, data: unknown): void {
  tableTitle.value = title
  tableData.value = data
  tableOpen.value = true
}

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

// 页面被 KeepAlive 缓存：切走再回来 onMounted 不再触发，3s 门控兜底重拉
const activationFresh = createFreshnessGate()
onActivated(() => {
  if (activationFresh()) void log.refresh()
})

// 删除失败的 IPC 错误必须提示，否则确认弹窗停在原处却毫无反馈
const removing = ref(false)
async function removeOne(runId: string): Promise<void> {
  if (removing.value) return
  removing.value = true
  try {
    await log.removeRuns([runId])
    ui.toast(t('logs.toast.deleted'), 'neutral')
  } catch (error) {
    ui.toast(t('logs.title'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    removing.value = false
  }
}

async function confirmClear(): Promise<void> {
  try {
    const removed = await log.clearAll()
    clearOpen.value = false
    ui.toast(t('logs.toast.cleared', { count: removed }), 'neutral')
  } catch (error) {
    ui.toast(t('logs.title'), 'danger', error instanceof Error ? error.message : String(error))
  }
}
</script>

<template>
  <div class="flex flex-1 min-h-0 flex-col">
    <ContextBar :title="t('logs.title')">
      <div class="flex items-center gap-[var(--pad-chip)]">
        <UiChip
          v-for="item in STATUS_FILTERS"
          :key="item.value"
          clickable
          :active="log.query.status === item.value"
          @click="log.setStatus(item.value as RunStatus | 'all')"
        >
          {{ item.label }}
        </UiChip>
        <span class="mx-[4px] h-[16px] w-px bg-[var(--border-default)]" />
        <UiInput
          v-model="log.query.keyword as string"
          class="w-[164px] [@media(max-width:1280px)]:w-auto [@media(max-width:1280px)]:min-w-[96px] [@media(max-width:1280px)]:flex-[0_1_140px]"
          size="sm"
          prefix-icon="search"
          :placeholder="t('logs.searchPlaceholder')"
          clearable
          @enter="log.refresh()"
        />
        <UiSelect
          class="w-[152px] [@media(max-width:1280px)]:w-auto [@media(max-width:1280px)]:min-w-[96px] [@media(max-width:1280px)]:flex-[0_1_140px]"
          size="sm"
          :model-value="log.query.projectId ?? ''"
          :options="projectOptions"
          @update:model-value="log.setProject"
        />
        <UiSelect
          class="w-[132px] [@media(max-width:1280px)]:w-auto [@media(max-width:1280px)]:min-w-[96px] [@media(max-width:1280px)]:flex-[0_1_140px]"
          size="sm"
          :model-value="log.query.trigger ?? 'all'"
          :options="TRIGGER_OPTIONS"
          @update:model-value="log.setTrigger($event as TriggerType | 'all')"
        />
        <UiSelect
          class="w-[118px] [@media(max-width:1280px)]:w-auto [@media(max-width:1280px)]:min-w-[96px] [@media(max-width:1280px)]:flex-[0_1_140px]"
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

    <div class="flex flex-1 min-h-0">
      <!-- 列表 -->
      <div class="flex flex-1 min-w-0 flex-col bg-surface">
        <div class="grid grid-cols-[104px_minmax(0,1fr)_72px_148px_84px_96px_40px] items-center gap-[var(--pad-panel-sm)] h-[40px] [border-bottom:0.5px_solid_var(--border-subtle)] px-[var(--pad-panel)] text-[11px] font-500 text-2">
          <span>{{ t('logs.table.status') }}</span>
          <span>{{ t('logs.table.name') }}</span>
          <span>{{ t('logs.table.trigger') }}</span>
          <span class="text-right">{{ t('logs.table.started') }}</span>
          <span class="text-right">{{ t('logs.table.duration') }}</span>
          <span class="text-right">{{ t('logs.table.peakMemory') }}</span>
          <span />
        </div>

        <div ref="scrollEl" class="flex-1 min-h-0 scroll-area" @scroll.passive="onScroll">
          <!-- 只渲染可视窗口内的行：滚动容器高度由总条数撑开，行用 absolute + translateY 定位 -->
          <div class="relative w-full" :style="{ height: `${canvasHeight}px` }">
            <UiButton
              v-for="entry in visibleRows"
              :key="entry.record.id"
              variant="bare"
              class="absolute left-0 top-0 grid w-full grid-cols-[104px_minmax(0,1fr)_72px_148px_84px_96px_40px] cursor-pointer items-center gap-[var(--pad-panel-sm)] h-[48px] px-[var(--pad-panel)] text-left text-[12px] tabular text-body transition-colors duration-[var(--t-fast)] will-change-transform [border-bottom:0.5px_solid_var(--border-subtle)] hover:bg-[var(--surface-hover)] last:border-b-0 focus-ring"
              :class="entry.record.id === log.selectedId && 'bg-[var(--surface-selected)]'"
              :style="{ transform: `translateY(${entry.top}px)` }"
              @click="log.open(entry.record.id)"
            >
              <span class="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
                <UiBadge :tone="TONE[entry.record.status] ?? 'neutral'" size="sm">
                  <UiStatusDot :status="entry.record.status" :size="6" />
                  {{ STATUS_LABEL[entry.record.status] ?? entry.record.status }}
                </UiBadge>
              </span>
              <span class="flex min-w-0 flex-col gap-[2px] overflow-hidden text-ellipsis whitespace-nowrap">
                <!-- 项目级运行没有 workflowName（它横跨多条工作流），退回项目名；
                     工作流被删后两者都为空，给一个明确说法而不是「—」 -->
                <span class="text-[12px] text-1">
                  {{ entry.record.workflowName ?? entry.record.projectName ?? t('logs.table.sourceDeleted') }}
                </span>
                <span class="font-[var(--font-mono)] text-[11px] text-3">
                  {{ entry.record.projectName ?? t('logs.table.testRun')
                  }}{{ entry.record.isTest ? t('logs.table.testSuffix') : '' }}
                </span>
              </span>
              <span class="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">{{ triggerLabel(entry.record.trigger) }}</span>
              <span class="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-right font-[var(--font-mono)]">{{ formatTime(entry.record.startedAt) }}</span>
              <span class="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-right font-[var(--font-mono)]">{{ formatDuration(entry.record.durationMs) }}</span>
              <span class="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-right font-[var(--font-mono)]">{{ formatMemory(entry.record.peakMemoryMb) }}</span>
              <span class="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-right">
                <UiIconButton
                  icon="trash"
                  size="sm"
                  :title="t('logs.table.deleteRecord')"
                  @click.stop="removeOne(entry.record.id)"
                />
              </span>
            </UiButton>
          </div>

          <UiEmpty
            v-if="!log.items.length && !log.loading"
            icon="align-left"
            :title="t('logs.empty.listTitle')"
            :description="t('logs.empty.listDesc')"
          />

          <UiLoading v-if="log.loadingMore" compact :text="t('logs.loadingMore')" />
        </div>

        <footer class="flex h-[40px] items-center justify-between [border-top:0.5px_solid_var(--border-subtle)] px-[var(--pad-panel)] text-[11px] text-2">
          <span class="font-[var(--font-mono)]">
            {{ t('logs.footerLoaded', { total: log.total, loaded: log.items.length }) }}
          </span>
          <span class="font-[var(--font-mono)] text-[11px] text-3">
            {{ log.hasMore ? t('logs.footerMore') : t('logs.footerDone') }}
          </span>
        </footer>
      </div>

      <!-- 详情 -->
      <aside
        class="flex w-[460px] flex-none flex-col border-l border-hairline bg-surface [@media(max-width:1280px)]:w-[380px] [@media(max-width:1024px)]:w-[320px]"
        :class="!log.detail && 'items-center justify-center'"
      >
        <template v-if="log.detail">
          <header class="flex h-[44px] flex-none items-center justify-between gap-[8px] [border-bottom:0.5px_solid_var(--border-subtle)] px-[var(--pad-panel-md)]">
            <div class="flex min-w-0 items-center gap-[8px]">
              <h3 class="overflow-hidden text-ellipsis whitespace-nowrap text-[13px] font-600">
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

          <div class="flex-1 min-h-0 p-[var(--pad-row)] scroll-area">
            <dl class="m-0 mb-[18px] grid grid-cols-2 gap-x-[var(--pad-row)] gap-y-[var(--pad-panel-sm)] [&>div]:min-w-0 [&_dd]:m-0 [&_dd]:mt-[3px] [&_dd]:overflow-hidden [&_dd]:text-ellipsis [&_dd]:text-[11px] [&_dd]:text-1 [&_dt]:text-[11px] [&_dt]:font-500 [&_dt]:text-3">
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
                <dd class="font-[var(--font-mono)]">{{ formatTime(log.detail.record.startedAt) }}</dd>
              </div>
              <div>
                <dt>{{ t('logs.detail.ended') }}</dt>
                <dd class="font-[var(--font-mono)]">{{ formatTime(log.detail.record.endedAt) }}</dd>
              </div>
              <div>
                <dt>{{ t('logs.detail.duration') }}</dt>
                <dd class="font-[var(--font-mono)]">{{ formatDuration(log.detail.record.durationMs) }}</dd>
              </div>
              <div>
                <dt>{{ t('logs.detail.peakMemory') }}</dt>
                <dd class="font-[var(--font-mono)]">{{ formatMemory(log.detail.record.peakMemoryMb) }}</dd>
              </div>
            </dl>

            <RunMemoryChart
              :samples="log.samples"
              :peak="log.detail.record.peakMemoryMb"
            />

            <section v-if="log.detail.record.error" class="mb-[18px]">
              <h4 class="mb-[8px] text-[11px] font-600 text-1">{{ t('errors.summaryTitle') }}</h4>
              <!-- 人话摘要：按错误归类给标题与建议动作；{code} 插值 HTTP 状态码 -->
              <div class="mb-[8px] border border-hairline rounded-[var(--r-card)] bg-[var(--surface-sunken)] px-[var(--pad-panel-md)] py-[var(--pad-panel-sm)]">
                <p class="m-0 text-[13px] font-600 text-1">
                  {{ t(`errors.${errorKind}.title`, { code: errorCode ?? '' }) }}
                </p>
                <p class="mb-0 mt-[4px] text-[11px] leading-[1.5] text-2">{{ t(`errors.${errorKind}.hint`) }}</p>
                <!-- 带失败原因跳 AI 聊天（单工作流可增量修复，项目运行做诊断） -->
                <UiButton
                  v-if="log.detail.record.status === 'failed'"
                  class="mt-[8px]"
                  variant="secondary"
                  size="sm"
                  icon="sparkles"
                  @click="router.push({ path: '/chat', query: { aiFixRun: log.detail.record.id } })"
                >
                  {{ t('runCard.aiFix') }}
                </UiButton>
                <!-- 登录失效：直达工作流编辑器重登（凭证与登录态在工作流里维护） -->
                <UiButton
                  v-if="errorKind === 'auth' && authWorkflowLink"
                  class="ml-[8px] mt-[8px]"
                  variant="secondary"
                  size="sm"
                  icon="lock"
                  @click="router.push(authWorkflowLink)"
                >
                  {{ t('errors.auth.openWorkflow') }}
                </UiButton>
              </div>
              <!-- 原始错误与堆栈：默认折叠，需要排查时展开 -->
              <details>
                <summary class="cursor-pointer select-none text-[11px] font-500 text-3 hover:text-2">
                  {{ t('errors.rawTitle') }}
                </summary>
                <UiInlineError
                  class="mt-[var(--pad-chip)]"
                  icon="exclamation-circle"
                  :message="log.detail.record.error.message"
                  :detail="log.detail.record.error.stack"
                />
              </details>
            </section>

            <section v-if="screenshots.length || shotLoading" class="mb-[18px]">
              <h4 class="mb-[8px] text-[11px] font-600 text-1">{{ t('logs.detail.screenshots') }}</h4>
              <p class="m-0 mb-[8px] text-[11px] leading-[1.5] text-3">{{ t('logs.detail.screenshotsHint') }}</p>
              <div
                v-for="shot in screenshots"
                :key="shot.path"
                class="mt-[8px] overflow-hidden border border-hairline rounded-[var(--r-card)] bg-[var(--surface-sunken)] first:mt-0"
              >
                <img
                  v-if="shot.dataUrl"
                  :src="shot.dataUrl"
                  :alt="t('logs.detail.screenshotAlt')"
                  class="mx-auto block max-h-[320px] max-w-full object-contain"
                />
                <div v-else class="px-0 py-[18px] text-center text-[11px] text-3">{{ t('logs.detail.screenshotMissing') }}</div>
                <div class="flex items-center gap-[8px] [border-top:0.5px_solid_var(--border-subtle)] bg-surface px-[8px] py-[var(--pad-chip)] pl-[var(--pad-panel-sm)]">
                  <span class="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap font-[var(--font-mono)] text-[11px] text-3" :title="shot.path">{{ shortPath(shot.path, 46) }}</span>
                  <div class="flex flex-none gap-[2px]">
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

            <section v-if="errorInputSnapshot" class="mb-[18px]">
              <h4 class="mb-[8px] text-[11px] font-600 text-1">{{ t('logs.detail.snapshot') }}</h4>
              <p class="m-0 mb-[8px] text-[11px] leading-[1.5] text-3">{{ t('logs.detail.snapshotHint') }}</p>
              <div class="max-h-[320px] overflow-auto rounded-[var(--r-card)] bg-[var(--surface-sunken)] px-[var(--pad-panel-sm)] py-[8px]">
                <JsonTree :data="errorInputSnapshot" :expand-depth="2" />
              </div>
            </section>

            <section v-if="nodeOutputs.length" class="mb-[18px]">
              <h4 class="mb-[8px] text-[11px] font-600 text-1">
                {{ t('logs.detail.outputs', { count: nodeOutputs.length }) }}
              </h4>
              <p class="m-0 mb-[8px] text-[11px] leading-[1.5] text-3">{{ t('logs.detail.outputsHint') }}</p>
              <Accordion
                multiple
                class="[&_.p-accordionpanel]:mb-[var(--pad-chip)] [&_.p-accordionpanel]:!overflow-hidden [&_.p-accordionpanel]:!rounded-[var(--r-card)] [&_.p-accordionpanel]:!border [&_.p-accordionpanel]:!border-hairline [&_.p-accordionpanel:last-child]:mb-0 [&_.p-accordionheader]:!px-[var(--pad-panel-sm)] [&_.p-accordionheader]:!py-[7px] [&_.p-accordionheader]:!text-[11px] [&_.p-accordionheader]:!font-500 [&_.p-accordionheader]:!items-center [&_.p-accordioncontent]:!p-0 [&_.p-accordioncontent-content]:!p-0"
              >
                <AccordionPanel v-for="item in nodeOutputs" :key="item.key" :value="item.key">
                  <AccordionHeader>
                    <span class="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap">{{ item.name }}</span>
                    <UiIconButton
                      v-if="item.tableable"
                      icon="grid-2"
                      size="xs"
                      :title="t('common.jsonTable.tableView')"
                      @click.stop="openTable(item.name, item.output)"
                    />
                    <span class="flex-none font-[var(--font-mono)] text-[11px] text-3">{{ item.key }}</span>
                  </AccordionHeader>
                  <AccordionContent>
                    <div class="max-h-[320px] overflow-auto bg-[var(--surface-sunken)] px-[var(--pad-panel-sm)] py-[8px]">
                      <JsonTree :data="item.output" :expand-depth="1" />
                    </div>
                  </AccordionContent>
                </AccordionPanel>
              </Accordion>
            </section>

            <section>
              <h4 class="mb-[8px] text-[11px] font-600 text-1">
                {{ t('logs.detail.events', { count: detailEvents.length }) }}
              </h4>
              <ol class="m-0 list-none p-0 pl-[4px]">
                <li v-for="(event, index) in detailEvents" :key="event.id" class="flex gap-[var(--pad-panel-sm)] pb-[var(--pad-panel-md)]">
                  <span class="relative flex w-[12px] flex-none justify-center pt-[4px]">
                    <UiStatusDot :status="event.status" :size="7" />
                    <!-- 时间线竖线：最后一条不画，避免拖尾 -->
                    <span
                      v-if="index < detailEvents.length - 1"
                      class="absolute top-[14px] -bottom-[12px] w-px bg-[var(--border-default)]"
                    />
                  </span>
                  <div class="min-w-0 flex-1">
                    <div class="flex items-baseline justify-between gap-[8px]">
                      <span class="text-[12px] font-500 text-1">{{ event.nodeName || event.nodeKey }}</span>
                      <span class="whitespace-nowrap font-[var(--font-mono)] text-[11px] text-3">
                        {{ event.event }}
                        <template v-if="event.durationMs !== null"> · {{ formatDuration(event.durationMs) }}</template>
                      </span>
                    </div>
                    <p v-if="event.message" class="mt-[4px] break-words text-[11px] text-2">{{ event.message }}</p>
                    <pre v-if="event.payload && event.event !== 'start'" class="mt-[var(--pad-chip)] max-h-[200px] overflow-auto whitespace-pre-wrap rounded-[var(--r-card)] bg-[var(--surface-sunken)] p-[8px] font-[var(--font-mono)] text-[11px] leading-[1.55] text-2">{{
                      JSON.stringify(unwrapJsonForDisplay(event.payload), null, 2)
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
      <p class="mt-[var(--pad-panel-md)] text-[12px] text-2">{{ t('logs.exportSummary', { count: log.total }) }}</p>
      <template #footer>
        <UiButton variant="secondary" :disabled="exporting" @click="exportOpen = false">
          {{ t('common.cancel') }}
        </UiButton>
        <UiButton variant="primary" icon="download" :loading="exporting" @click="doExport">
          {{ t('logs.exportChoose') }}
        </UiButton>
      </template>
    </UiDialog>

    <JsonTableDialog
      :open="tableOpen"
      :title="tableTitle"
      :data="tableData"
      @close="tableOpen = false"
    />
  </div>
</template>
