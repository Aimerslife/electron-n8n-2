<script setup lang="ts">
/**
 * 实例排期时序图（泳道时间轴 · 未来视图）。
 *
 * 以「正在运行的定时实例」为源：已发布 + 配置 cron + 已点亮（正式运行过一次）
 * 才会被调度器推进 cron 队列；再叠加「当前确实有该项目的正式实例在跑
 * （排队/运行/暂停）」这一条 —— 排期泳道只在运行时出现，空闲时空态提示
 * 下一班触发时间，避免「泳道上有实例、运行面板却显示未运行」的观感矛盾。
 * 运行中的实例始终有泳道：左端（= 现在时刻）钉一枚绿色「运行中」标记条，
 * 即使窗口内没有下一班 cron 触发点——cron 稀疏的项目（如一天 3 次）手动
 * 运行时触发点几乎总在窗口外，只按「窗口内有触发点」过滤会把运行中的
 * 实例整个吞掉，表现为「正在运行的实例没有同步显示」。
 * 每个实例一条泳道，未来的每次触发画成一枚横条——不同泳道的横条水平
 * 重叠 = 到点后会同时抢跑。
 * 重叠时段以斜纹高亮，头部给出峰值并发数；下次触发用实心条突出。
 *
 * 点击横条 → 内联展开「排期微调」面板（ScheduleAdjust）：拖动把手整体平移
 * 该实例的 cron 触发相位，与其他实例错峰；面板内保留「打开项目」入口
 * （仍抛出 `open` 由父级跳转）。泳道尾部的「停止自动运行」熄灭该实例的
 * 调度开关（cron 不再自动触发）。
 */
import { computed, onActivated, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { CronExpressionParser, type CronExpression } from 'cron-parser'
import type { Project } from '@shared/types'
import { api } from '@/lib/api'
import { useRunStore } from '@/stores/run'
import UiIcon from '@/ui/UiIcon.vue'
import ScheduleAdjust from './ScheduleAdjust.vue'

const emit = defineEmits<{
  open: [{ projectId: string }]
}>()

const { t } = useI18n()

/** 时间窗口选项：分钟级，专门用来看「实例之间是否会撞车」（label 存词条键） */
const WINDOW_OPTIONS = [
  { labelKey: 'runTimeline.window5m', ms: 5 * 60_000 },
  { labelKey: 'runTimeline.window10m', ms: 10 * 60_000 },
  { labelKey: 'runTimeline.window20m', ms: 20 * 60_000 },
  { labelKey: 'runTimeline.window30m', ms: 30 * 60_000 }
] as const

/** 刻度步长候选：取「窗口内 ≤5 格」的最细步长，保证 4~5 个刻度不拥挤 */
const TICK_STEPS = [30_000, 60_000, 2 * 60_000, 5 * 60_000, 10 * 60_000]

/** 每条泳道最多计算的触发点（窗口 ≤30 分钟、cron 最细为每分钟，32 个足够） */
const MAX_OCCURRENCES = 32
/** 触发点的名义宽度（占窗口百分比）：未来运行没有真实时长，用固定宽度标记「到点」 */
const BAR_PCT = 2
/** 「运行中」标记的宽度（占窗口百分比）：正在跑的实例钉在窗口左端（= 现在时刻） */
const RUN_BAR_PCT = 3

interface OccurrenceItem {
  ts: number
  endTs: number
  leftPct: number
  widthPct: number
  isNext: boolean
  /** 运行中标记：钉在窗口左端（= 现在时刻），表示该实例此刻正在跑（不是 cron 触发点） */
  isRun?: boolean
}

interface Lane {
  projectId: string
  name: string
  cronExpr: string
  timezone: string | null
  /** 该项目当前有正式实例在跑（泳道存在的另一前提） */
  running: boolean
  items: OccurrenceItem[]
}

const loading = ref(false)
const projects = ref<Project[]>([])
/** 窗口左端（= 当前时刻）；定时刷新让排期随时间推移 */
const now = ref(Date.now())
const windowMs = ref<number>(WINDOW_OPTIONS[WINDOW_OPTIONS.length - 1].ms)
let clockTimer: number | undefined

const runStore = useRunStore()

/** 正在运行的正式实例（排队/运行/暂停）对应的项目：排期泳道只为它们显示 */
const runningProjectIds = computed(() => {
  const ids = new Set<string>()
  for (const inst of runStore.instances) {
    if (inst.isTest) continue
    if (inst.status !== 'queued' && inst.status !== 'running' && inst.status !== 'paused') continue
    if (inst.projectId) ids.add(inst.projectId)
  }
  return ids
})

const activeWindow = computed(
  () => WINDOW_OPTIONS.find((item) => item.ms === windowMs.value) ?? WINDOW_OPTIONS[WINDOW_OPTIONS.length - 1]
)

function selectWindow(ms: number): void {
  windowMs.value = ms
}

/** 泳道 = 已启用的定时实例（与调度器 isSchedulable 同口径），横条 = 窗口内将触发的时间点 */
const lanes = computed<Lane[]>(() => {
  const start = now.value
  const end = start + windowMs.value
  const nominalMs = (windowMs.value * BAR_PCT) / 100

  const out: Lane[] = []
  for (const project of projects.value) {
    // 与调度器同口径：已发布 + cron + 已点亮才会被推进 cron 队列；
    // 未点亮（没正式运行过 / 已手动停止）的项目不排期、也不会自动运行
    if (project.triggerType !== 'cron' || project.status !== 'published') continue
    if (project.scheduleArmed !== true) continue
    // 排期只在运行时显示：没有正在运行的实例就不画泳道（空闲态见 standbyNext）
    const running = runningProjectIds.value.has(project.id)
    const expr = project.cronExpr?.trim()
    if (!expr) continue

    let parser: CronExpression | null
    try {
      parser = CronExpressionParser.parse(
        expr,
        project.timezone
          ? { currentDate: new Date(start), tz: project.timezone }
          : { currentDate: new Date(start) }
      )
    } catch {
      parser = null
    }
    if (!parser) continue

    const items: OccurrenceItem[] = []
    for (let i = 0; i < MAX_OCCURRENCES; i += 1) {
      let next: Date
      try {
        next = parser.next().toDate()
      } catch {
        break
      }
      const ts = next.getTime()
      if (ts > end) break
      items.push({
        ts,
        endTs: ts + nominalMs,
        leftPct: ((ts - start) / windowMs.value) * 100,
        widthPct: BAR_PCT,
        isNext: items.length === 0
      })
    }
    // 运行中的实例必须始终有泳道：在左端（= 现在时刻）钉一枚「运行中」标记条。
    // 只按「窗口内有未来触发点」过滤会在 cron 稀疏时（如一天 3 次）把运行中的
    // 实例整个吞掉——表现为「正在运行的实例不同步 / 时序图说没有实例在运行」。
    if (running) {
      items.unshift({
        ts: start,
        endTs: start + (windowMs.value * RUN_BAR_PCT) / 100,
        leftPct: 0,
        widthPct: RUN_BAR_PCT,
        isNext: false,
        isRun: true
      })
    }
    if (!items.length) continue
    out.push({
      projectId: project.id,
      name: project.name,
      cronExpr: expr,
      timezone: project.timezone ?? null,
      running,
      items
    })
  }

  // 下一次动作越早的实例排得越靠上（运行中标记钉在左端，天然排最前）
  return out.sort((a, b) => a.items[0].ts - b.items[0].ts)
})

/** 正在运行的正式实例数（不分是否已启用排期）：空态文案据此保证「没有在运行」的说法永远为真 */
const formalRunningCount = computed(
  () =>
    runStore.instances.filter(
      (inst) =>
        !inst.isTest && (inst.status === 'queued' || inst.status === 'running' || inst.status === 'paused')
    ).length
)

/** 空闲时的下一班：有已启用的定时实例但都没在运行，提示最近一次自动触发的时间 */
const standbyNext = computed(() => {
  let best: { name: string; ts: number } | null = null
  for (const project of projects.value) {
    if (project.triggerType !== 'cron' || project.status !== 'published') continue
    if (project.scheduleArmed !== true) continue
    const ts = project.nextRunAt ? Date.parse(project.nextRunAt) : NaN
    if (!Number.isFinite(ts) || ts < now.value) continue
    if (!best || ts < best.ts) best = { name: project.name, ts }
  }
  return best
})

/** 交叉高亮带：不同实例的触发点在时间上重叠（并发 ≥2）的区间，画在每行轨道上 */
const overlaps = computed(() => {
  const events: Array<[number, number]> = []
  for (const lane of lanes.value) {
    for (const item of lane.items) {
      events.push([item.ts, 1], [item.endTs, -1])
    }
  }
  // 同一时刻先减后加：前一个刚结束、下一个刚开始不算交叉
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1])

  const bands: Array<{ leftPct: number; widthPct: number }> = []
  let depth = 0
  let bandStart = 0
  for (const [ts, delta] of events) {
    const prev = depth
    depth += delta
    if (prev < 2 && depth >= 2) bandStart = ts
    if (prev >= 2 && depth < 2) {
      const leftPct = ((bandStart - now.value) / windowMs.value) * 100
      bands.push({
        leftPct,
        widthPct: Math.max(0.3, Math.min(100 - leftPct, ((ts - bandStart) / windowMs.value) * 100))
      })
    }
  }
  return bands
})

/** 峰值并发：同一时刻最多有几个实例会同时触发 */
const peakConcurrency = computed(() => {
  const events: Array<[number, number]> = []
  for (const lane of lanes.value) {
    for (const item of lane.items) {
      events.push([item.ts, 1], [item.endTs, -1])
    }
  }
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  let depth = 0
  let peak = 0
  for (const [, delta] of events) {
    depth += delta
    if (depth > peak) peak = depth
  }
  return peak
})

/** 条形厚度随实例数自适应：只有一两个实例时条更粗，一眼可辨 */
const rowHeight = computed(() => {
  const count = lanes.value.length
  if (count <= 1) return 26
  if (count <= 3) return 22
  if (count <= 6) return 18
  return 14
})

/** 刻度：步长随窗口自适应，对齐到整秒/整分钟；步长带秒时标签也带秒 */
const ticks = computed(() => {
  const start = now.value
  const step = TICK_STEPS.find((value) => windowMs.value / value <= 5) ?? TICK_STEPS[TICK_STEPS.length - 1]
  const end = start + windowMs.value
  const out: Array<{ left: number; label: string }> = []
  let ts = Math.ceil(start / step) * step
  while (ts <= end) {
    out.push({ left: ((ts - start) / windowMs.value) * 100, label: formatClock(ts, step < 60_000) })
    ts += step
  }
  return out
})

function formatClock(ts: number, withSeconds = false): string {
  const date = new Date(ts)
  const pad = (value: number): string => String(value).padStart(2, '0')
  const hm = `${pad(date.getHours())}:${pad(date.getMinutes())}`
  return withSeconds ? `${hm}:${pad(date.getSeconds())}` : hm
}

/** 泳道标签副文本：有未来触发点 →「下次触发 hh:mm:ss」；纯运行中（窗口内无后续触发）→「运行中」 */
function laneSubtitle(lane: Lane): string {
  for (const item of lane.items) {
    if (!item.isRun) return t('runTimeline.laneNext', { time: formatClock(item.ts, true) })
  }
  return t('runTimeline.laneRunning')
}

/** 横条悬浮说明：运行中标记与计划触发点分别描述 */
function barTitle(lane: Lane, item: OccurrenceItem): string {
  if (item.isRun) return t('runTimeline.barRunning', { name: lane.name })
  return t('runTimeline.barPlan', {
    name: lane.name,
    kind: item.isNext ? t('runTimeline.nextTrigger') : t('runTimeline.planTrigger'),
    time: formatClock(item.ts, true)
  })
}

/* ---------------- 排期微调面板 ---------------- */

/** 正在微调的泳道 id（null = 全部收起）；再点同一条横条可收起 */
const editingId = ref<string | null>(null)

const editingLane = computed(() => lanes.value.find((lane) => lane.projectId === editingId.value) ?? null)

/** 冲突对照：其余实例的窗口内触发时刻 */
const editingOthers = computed(() => {
  const lane = editingLane.value
  if (!lane) return []
  return lanes.value
    .filter((item) => item.projectId !== lane.projectId)
    .map((item) => ({
      projectId: item.projectId,
      name: item.name,
      // 运行中标记不是 cron 触发点，不进微调面板的冲突对照
      points: item.items.filter((entry) => !entry.isRun).map((entry) => entry.ts)
    }))
})

const editingNominalMs = computed(() => (windowMs.value * BAR_PCT) / 100)

function editLane(lane: Lane): void {
  editingId.value = editingId.value === lane.projectId ? null : lane.projectId
}

/** 面板已写入新 cron 表达式：刷新泳道（新相位立即可见）并收起面板 */
async function onScheduleApplied(): Promise<void> {
  editingId.value = null
  await loadProjects()
}

/** 熄灭中的泳道 id：按钮转圈防重复点击 */
const disarming = ref<string | null>(null)

/** 停止自动运行：熄灭调度开关，cron 不再触发该项目（不影响正在进行的运行） */
async function disarm(lane: Lane): Promise<void> {
  if (disarming.value) return
  disarming.value = lane.projectId
  try {
    await api.project.armSchedule(lane.projectId, false)
    await loadProjects()
  } finally {
    disarming.value = null
  }
}

async function loadProjects(): Promise<void> {
  loading.value = true
  try {
    projects.value = await api.project.list()
    now.value = Date.now()
  } finally {
    loading.value = false
  }
}

onMounted(() => {
  void loadProjects()
  // 每分钟推进一次窗口左端，排期随时间滚动
  clockTimer = window.setInterval(() => {
    now.value = Date.now()
  }, 60_000)
})

onUnmounted(() => {
  if (clockTimer) window.clearInterval(clockTimer)
  if (syncTimer) window.clearTimeout(syncTimer)
})

/* ---------------- 状态同步：实例生命周期 / 页面激活 → 泳道 ---------------- */

/** 上一次实例签名：运行中的采样广播（约 1.5s 一拍）不改签名，不触发无谓的 project.list */
let instanceSig = ''
let syncTimer: number | undefined
let firstActivation = true

function syncFromInstances(): void {
  const sig = runStore.instances.map((item) => `${item.runId}:${item.status}`).join('|')
  if (sig === instanceSig) return
  instanceSig = sig
  if (syncTimer) window.clearTimeout(syncTimer)
  syncTimer = window.setTimeout(() => {
    syncTimer = undefined
    void loadProjects()
  }, 400)
}

// 正式运行点亮 / 停止熄灭 scheduleArmed 都先反映为实例增删，泳道随之同口径刷新
watch(() => runStore.instances, syncFromInstances)

// KeepAlive 缓存的页面再次进入不触发 onMounted：激活时重拉一次，
// 清掉缓存期间外部熄灭/点亮（画布改动、撤定时配置、泳道按钮）留下的过期排期
onActivated(() => {
  if (firstActivation) {
    firstActivation = false
    return
  }
  void loadProjects()
})

defineExpose({ reload: loadProjects })
</script>

<template>
  <section class="flex w-full flex-col gap-[8px]" :aria-label="t('runTimeline.ariaTitle')">
    <header class="flex items-center justify-between gap-[10px] border-b border-[var(--border-default)] pb-[8px]">
      <div class="min-w-0">
        <h3 class="m-0 text-[12.5px] font-500 text-[var(--text-primary)]">{{ t('runTimeline.title') }}</h3>
        <i18n-t keypath="runTimeline.headerSummary" tag="p" class="m-0 mt-[3px] block text-[10.5px] text-[var(--text-tertiary)]">
          <template #win>{{ t(activeWindow.labelKey) }}</template>
          <template #count>{{ lanes.length }}</template>
          <template #peak>
            <b class="font-600" :class="peakConcurrency >= 2 ? 'text-[var(--state-warning)]' : ''">{{ peakConcurrency }}</b>
          </template>
        </i18n-t>
      </div>

      <div class="flex flex-none items-center gap-[6px]">
        <!-- 窗口切换：小窗口放大看撞车细节，大窗口看排期全貌 -->
        <div class="flex items-center gap-[2px] rounded-[var(--r-field)] border border-[var(--border-default)] p-[2px]"
          role="group" :aria-label="t('runTimeline.now')">
          <button v-for="option in WINDOW_OPTIONS" :key="option.ms" type="button"
            class="h-[20px] rounded-[calc(var(--r-field)-2px)] px-[7px] text-[10px] transition-colors"
            :class="option.ms === windowMs
              ? 'bg-[var(--surface-inverse)] text-[var(--text-inverse)]'
              : 'text-[var(--text-tertiary)] hover:text-[var(--text-secondary)]'" :aria-pressed="option.ms === windowMs"
            @click="selectWindow(option.ms)">
            {{ t(option.labelKey) }}
          </button>
        </div>

        <button type="button"
          class="inline-flex h-[24px] items-center gap-[4px] rounded-[var(--r-field)] border border-[var(--border-default)] px-[8px] text-[10.5px] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
          :disabled="loading" @click="loadProjects">
          <UiIcon name="refresh" size="11" />
          {{ t('runTimeline.refresh') }}
        </button>
      </div>
    </header>

    <!-- 时间刻度：左端即当前时刻，向右排未来 -->
    <div class="relative h-[12px]">
      <span class="absolute left-0 top-0 font-[var(--font-mono)] text-[9px] text-[var(--text-secondary)]">{{ t('runTimeline.now') }}</span>
      <span v-for="tick in ticks" :key="tick.left"
        class="absolute top-0 -translate-x-1/2 font-[var(--font-mono)] text-[9px] text-[var(--text-tertiary)] whitespace-nowrap"
        :style="{ left: `${tick.left}%` }">{{ tick.label }}</span>
    </div>

    <!-- 时序主体：一行一个实例，横条 = 该实例将要触发的时间点；斜纹带 = 并发撞车时段 -->
    <div v-if="lanes.length" class="flex flex-col">
      <div v-for="lane in lanes" :key="lane.projectId" class="tl-row flex flex-col">
        <div class="group flex items-center gap-[8px] rounded-[var(--r-inner)] py-[3px] transition-colors hover:bg-[var(--surface-hover)]">
          <!-- 泳道标签：项目名 + 下次触发时刻，让「停止自动运行」有的放矢 -->
          <span class="w-[128px] flex-none truncate text-[11px] text-[var(--text-secondary)]"
            :title="`${lane.name} · ${laneSubtitle(lane)}`">{{ lane.name }}</span>
          <div class="relative min-w-0 flex-1 rounded-[3px] bg-[var(--surface-chip)]" :style="{ height: `${rowHeight}px` }">
            <span v-for="(band, index) in overlaps" :key="index" class="is-overlap absolute inset-y-0"
              :style="{ left: `${band.leftPct}%`, width: `${band.widthPct}%` }" aria-hidden="true" />
            <button v-for="item in lane.items" :key="item.ts" type="button"
              class="absolute inset-y-0 rounded-[3px] transition-[filter] hover:brightness-110"
              :class="item.isRun ? 'is-run' : item.isNext ? 'is-next' : 'is-plan'"
              :style="{ left: `${item.leftPct}%`, width: `${item.widthPct}%` }" :title="barTitle(lane, item)"
              @click="editLane(lane)" />
          </div>
          <!-- 停止自动运行：熄灭该实例的调度开关（hover 显示，不影响点击横条） -->
          <button type="button"
            class="inline-flex h-[20px] flex-none items-center gap-[3px] rounded-[var(--r-field)] border border-[var(--border-default)] px-[7px] text-[10px] text-[var(--text-tertiary)] opacity-0 transition-all hover:border-[var(--state-danger)] hover:text-[var(--state-danger)] group-hover:opacity-100"
            :disabled="disarming === lane.projectId"
            :title="t('runTimeline.disarmTitle', { name: lane.name })"
            @click.stop="disarm(lane)">
            <UiIcon name="stop" size="9" />
            {{ disarming === lane.projectId ? t('runTimeline.disarming') : t('runTimeline.disarm') }}
          </button>
        </div>

        <!-- 排期微调面板：拖动平移触发相位，与其他实例错峰 -->
        <ScheduleAdjust v-if="editingId === lane.projectId && editingLane" :key="`adjust-${lane.projectId}`"
          :project-id="editingLane.projectId" :name="editingLane.name" :cron-expr="editingLane.cronExpr"
          :timezone="editingLane.timezone"
          :base-points="editingLane.items.filter((item) => !item.isRun).map((item) => item.ts)"
          :others="editingOthers" :window-ms="windowMs" :now-ms="now" :nominal-ms="editingNominalMs"
          @applied="onScheduleApplied" @close="editingId = null" @open="(payload) => emit('open', payload)" />
      </div>
    </div>

    <div v-else class="flex h-[120px] items-center justify-center px-[24px] text-center text-[11px] text-[var(--text-tertiary)]">
      {{ loading
        ? t('runTimeline.emptyLoading')
        : formalRunningCount > 0
          ? t('runTimeline.emptyRunningNoSchedule', { count: formalRunningCount })
          : standbyNext
            ? t('runTimeline.emptyStandby', { name: standbyNext.name, time: formatClock(standbyNext.ts, true) })
            : t('runTimeline.emptyNone') }}
    </div>
  </section>
</template>

<style scoped>
/* 下次触发：实心暖条，一眼锁定最近的动作 */
button.is-next {
  background: var(--state-warning);
}

/* 后续计划触发：暖色描边空心条 */
button.is-plan {
  background: color-mix(in srgb, var(--state-warning) 22%, transparent);
  border: 1px solid color-mix(in srgb, var(--state-warning) 75%, transparent);
}

/* 运行中：绿色实心条钉在左端（= 现在时刻），呼吸闪烁表示「此刻在跑」 */
button.is-run {
  background: var(--state-success);
  animation: run-pulse 1.8s ease-in-out infinite;
}

@keyframes run-pulse {
  0%,
  100% {
    filter: brightness(1);
  }

  50% {
    filter: brightness(1.4);
  }
}

/* 交叉高亮带：斜纹铺在轨道上，撞车时段一眼可辨 */
.is-overlap {
  background: repeating-linear-gradient(135deg,
      var(--state-warning-tint) 0 4px,
      transparent 4px 8px);
  pointer-events: none;
}
</style>
