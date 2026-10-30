<script setup lang="ts">
/**
 * 实例排期时序图（泳道时间轴 · 未来视图）。
 *
 * 不再回放历史日志：以每个实例（项目）的 cron 表达式为源，
 * 在选定的时间窗口（5 ~ 30 分钟）内计算「将要触发」的时间点，
 * 一个实例一条泳道，未来的每次触发画成一枚横条——
 * 不同泳道的横条水平重叠 = 到点后会同时抢跑。
 * 重叠时段以斜纹高亮，头部给出峰值并发数；下次触发用实心条突出。
 *
 * 点击横条 → 抛出 `open`，由父级决定跳转（当前是打开对应项目页）。
 */
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { CronExpressionParser, type CronExpression } from 'cron-parser'
import type { Project } from '@shared/types'
import { api } from '@/lib/api'
import UiIcon from '@/ui/UiIcon.vue'

const emit = defineEmits<{
  open: [{ projectId: string }]
}>()

/** 时间窗口选项：分钟级，专门用来看「实例之间是否会撞车」 */
const WINDOW_OPTIONS = [
  { label: '5分', ms: 5 * 60_000 },
  { label: '10分', ms: 10 * 60_000 },
  { label: '20分', ms: 20 * 60_000 },
  { label: '30分', ms: 30 * 60_000 }
] as const

/** 刻度步长候选：取「窗口内 ≤5 格」的最细步长，保证 4~5 个刻度不拥挤 */
const TICK_STEPS = [30_000, 60_000, 2 * 60_000, 5 * 60_000, 10 * 60_000]

/** 每条泳道最多计算的触发点（窗口 ≤30 分钟、cron 最细为每分钟，32 个足够） */
const MAX_OCCURRENCES = 32
/** 触发点的名义宽度（占窗口百分比）：未来运行没有真实时长，用固定宽度标记「到点」 */
const BAR_PCT = 2

interface OccurrenceItem {
  ts: number
  endTs: number
  leftPct: number
  widthPct: number
  isNext: boolean
}

interface Lane {
  projectId: string
  name: string
  items: OccurrenceItem[]
}

const loading = ref(false)
const projects = ref<Project[]>([])
/** 窗口左端（= 当前时刻）；定时刷新让排期随时间推移 */
const now = ref(Date.now())
const windowMs = ref<number>(WINDOW_OPTIONS[WINDOW_OPTIONS.length - 1].ms)
let clockTimer: number | undefined

const activeWindow = computed(
  () => WINDOW_OPTIONS.find((item) => item.ms === windowMs.value) ?? WINDOW_OPTIONS[WINDOW_OPTIONS.length - 1]
)

function selectWindow(ms: number): void {
  windowMs.value = ms
}

/** 泳道 = 实例（已发布且配置了 cron 的项目），横条 = 窗口内将触发的时间点 */
const lanes = computed<Lane[]>(() => {
  const start = now.value
  const end = start + windowMs.value
  const nominalMs = (windowMs.value * BAR_PCT) / 100

  const out: Lane[] = []
  for (const project of projects.value) {
    if (project.triggerType !== 'cron' || project.status !== 'published') continue
    const expr = project.cronExpr?.trim()
    if (!expr) continue

    let parser: CronExpression | null = null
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
    if (items.length) out.push({ projectId: project.id, name: project.name, items })
  }

  // 下一次触发越早的实例排得越靠上
  return out.sort((a, b) => a.items[0].ts - b.items[0].ts)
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

function openLane(lane: Lane): void {
  emit('open', { projectId: lane.projectId })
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
})

defineExpose({ reload: loadProjects })
</script>

<template>
  <section class="flex w-full flex-col gap-[8px]" aria-label="实例排期时序图">
    <header class="flex items-center justify-between gap-[10px] border-b border-[var(--border-default)] pb-[8px]">
      <div class="min-w-0">
        <h3 class="m-0 text-[12.5px] font-500 text-[var(--text-primary)]">实例排期时序</h3>
        <p class="m-0 mt-[3px] text-[10.5px] text-[var(--text-tertiary)]">
          未来{{ activeWindow.label }} · {{ lanes.length }} 个定时实例 · 峰值并发
          <b class="font-600" :class="peakConcurrency >= 2 ? 'text-[var(--state-warning)]' : ''">{{
            peakConcurrency }}</b>
          · 点横条打开项目
        </p>
      </div>

      <div class="flex flex-none items-center gap-[6px]">
        <!-- 窗口切换：小窗口放大看撞车细节，大窗口看排期全貌 -->
        <div class="flex items-center gap-[2px] rounded-[var(--r-field)] border border-[var(--border-default)] p-[2px]"
          role="group" aria-label="时间窗口">
          <button v-for="option in WINDOW_OPTIONS" :key="option.ms" type="button"
            class="h-[20px] rounded-[calc(var(--r-field)-2px)] px-[7px] text-[10px] transition-colors"
            :class="option.ms === windowMs
              ? 'bg-[var(--surface-inverse)] text-[var(--text-inverse)]'
              : 'text-[var(--text-tertiary)] hover:text-[var(--text-secondary)]'" :aria-pressed="option.ms === windowMs"
            @click="selectWindow(option.ms)">
            {{ option.label }}
          </button>
        </div>

        <button type="button"
          class="inline-flex h-[24px] items-center gap-[4px] rounded-[var(--r-field)] border border-[var(--border-default)] px-[8px] text-[10.5px] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
          :disabled="loading" @click="loadProjects">
          <UiIcon name="refresh" size="11" />
          刷新
        </button>
      </div>
    </header>

    <!-- 时间刻度：左端即当前时刻，向右排未来 -->
    <div class="relative h-[12px]">
      <span class="absolute left-0 top-0 font-[var(--font-mono)] text-[9px] text-[var(--text-secondary)]">现在</span>
      <span v-for="tick in ticks" :key="tick.left"
        class="absolute top-0 -translate-x-1/2 font-[var(--font-mono)] text-[9px] text-[var(--text-tertiary)] whitespace-nowrap"
        :style="{ left: `${tick.left}%` }">{{ tick.label }}</span>
    </div>

    <!-- 时序主体：一行一个实例，横条 = 该实例将要触发的时间点；斜纹带 = 并发撞车时段 -->
    <div v-if="lanes.length" class="flex flex-col">
      <div v-for="lane in lanes" :key="lane.projectId"
        class="group flex items-center rounded-[var(--r-inner)] py-[3px] transition-colors hover:bg-[var(--surface-hover)]">
        <div class="relative min-w-0 flex-1 rounded-[3px] bg-[var(--surface-chip)]" :style="{ height: `${rowHeight}px` }">
          <span v-for="(band, index) in overlaps" :key="index" class="is-overlap absolute inset-y-0"
            :style="{ left: `${band.leftPct}%`, width: `${band.widthPct}%` }" aria-hidden="true" />
          <button v-for="item in lane.items" :key="item.ts" type="button"
            class="absolute inset-y-0 rounded-[3px] transition-[filter] hover:brightness-110"
            :class="item.isNext ? 'is-next' : 'is-plan'"
            :style="{ left: `${item.leftPct}%`, width: `${item.widthPct}%` }"
            :title="`${lane.name} · ${item.isNext ? '下次触发' : '计划触发'} · ${formatClock(item.ts, true)}`"
            @click="openLane(lane)" />
        </div>
      </div>
    </div>

    <div v-else class="flex h-[120px] items-center justify-center text-[11px] text-[var(--text-tertiary)]">
      {{ loading ? '加载中…' : '没有可排期的定时实例（仅展示已发布且配置了 cron 的项目）' }}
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

/* 交叉高亮带：斜纹铺在轨道上，撞车时段一眼可辨 */
.is-overlap {
  background: repeating-linear-gradient(135deg,
      var(--state-warning-tint) 0 4px,
      transparent 4px 8px);
  pointer-events: none;
}
</style>
