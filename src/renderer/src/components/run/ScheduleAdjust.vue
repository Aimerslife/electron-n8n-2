<script setup lang="ts">
/**
 * 排期微调面板（实例排期时序图内联展开，见 RunTimeline）。
 *
 * 点击泳道横条展开：在调整轴上拖动把手，该实例的 cron 触发相位整体平移
 * （分钟粒度），让到点时刻与其他实例错开 —— 拖动过程中实时预览平移后的
 * 触发序列，并按主图同口径的「名义宽度」判定是否仍会与其他实例同时抢跑。
 * 确认后写回项目的 cron 表达式：project:update 内部会同步重算 nextRunAt，
 * 调度器下一个 tick（≤15s）即按新相位触发。
 *
 * 坐标说明：本组件位于 LabView 的 transform 缩放舞台内，拖动映射统一走
 * getBoundingClientRect 的比例换算 —— rect 与 clientX 同处视觉空间，
 * 比例结果不受祖先 transform 缩放影响，无需除以 stageScale。
 */
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { CronExpressionParser, type CronExpression } from 'cron-parser'
import { api } from '@/lib/api'
import { cnCron } from '@/lib/cron'
import { parseShiftableCron, shiftCron } from '@/lib/cron-shift'
import UiIcon from '@/ui/UiIcon.vue'

interface OtherLane {
  projectId: string
  name: string
  /** 该实例窗口内的触发时刻（ms 时间戳） */
  points: number[]
}

const props = defineProps<{
  projectId: string
  name: string
  cronExpr: string
  timezone: string | null
  /** 原相位的窗口内触发时刻（ms） */
  basePoints: number[]
  /** 其他实例的触发时刻（冲突对照） */
  others: OtherLane[]
  windowMs: number
  /** 窗口左端（= 当前时刻），与主图同源 */
  nowMs: number
  /** 触发点名义宽度（ms），与主图 BAR_PCT 同口径 */
  nominalMs: number
}>()

const emit = defineEmits<{
  /** 已写入新 cron 表达式（父级负责刷新泳道并收起面板） */
  applied: []
  close: []
  open: [{ projectId: string }]
}>()

const { t } = useI18n()

/** 与主图同口径：单实例最多枚举 32 个触发点 */
const MAX_OCCURRENCES = 32
/** 相位平移的钳制范围（分钟）：超出一小时后 mod 60 等效，钳在 ±59 内语义最直观 */
const DELTA_LIMIT = 59

/** 可平移形态解析（null = 该 cron 结构不支持拖动，面板只给引导） */
const plan = computed(() => parseShiftableCron(props.cronExpr))

/** 相位平移量（分钟，可为负） */
const delta = ref(0)
const dragging = ref(false)
const applying = ref(false)
const error = ref('')
const trackEl = ref<HTMLElement | null>(null)

// 切换编辑对象时清掉上一条的拖动状态
watch(
  () => props.projectId,
  () => {
    delta.value = 0
    error.value = ''
  }
)

/** 平移后的窗口内触发时刻；解析失败时退回原序列（不让面板进入矛盾状态） */
const shiftedPoints = computed<number[]>(() => {
  if (!plan.value || delta.value === 0) return props.basePoints
  const expr = shiftCron(props.cronExpr, delta.value)
  if (!expr) return props.basePoints
  let parser: CronExpression | null
  try {
    parser = props.timezone
      ? CronExpressionParser.parse(expr, { currentDate: new Date(props.nowMs), tz: props.timezone })
      : CronExpressionParser.parse(expr, { currentDate: new Date(props.nowMs) })
  } catch {
    parser = null
  }
  if (!parser) return props.basePoints
  const end = props.nowMs + props.windowMs
  const out: number[] = []
  for (let i = 0; i < MAX_OCCURRENCES; i += 1) {
    let next: Date
    try {
      next = parser.next().toDate()
    } catch {
      break
    }
    const ts = next.getTime()
    if (ts > end) break
    out.push(ts)
  }
  return out.length ? out : props.basePoints
})

/** 平移后仍会与其他实例同时到点的触发（同一实例只报第一次命中） */
const conflicts = computed(() => {
  if (delta.value === 0 || !plan.value) return []
  const seen = new Set<string>()
  const out: Array<{ name: string; ts: number }> = []
  for (const ts of shiftedPoints.value) {
    const hit = props.others.find((other) =>
      other.points.some((point) => Math.abs(ts - point) <= props.nominalMs)
    )
    if (hit && !seen.has(hit.projectId)) {
      seen.add(hit.projectId)
      out.push({ name: hit.name, ts })
    }
  }
  return out
})

/** 预览表达式（delta=0 时即原表达式，供文案区复用） */
const previewExpr = computed(() =>
  delta.value === 0 || !plan.value ? props.cronExpr : (shiftCron(props.cronExpr, delta.value) ?? props.cronExpr)
)

function pctOf(ts: number): number {
  return Math.min(100, Math.max(0, ((ts - props.nowMs) / props.windowMs) * 100))
}

function formatClock(ts: number): string {
  const date = new Date(ts)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/* ---------------- 拖动 ---------------- */

function applyPointer(event: PointerEvent): void {
  const track = trackEl.value
  if (!track) return
  const rect = track.getBoundingClientRect()
  const pct = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width))
  const target = props.nowMs + pct * props.windowMs
  const base = props.basePoints[0] ?? props.nowMs
  delta.value = Math.max(-DELTA_LIMIT, Math.min(DELTA_LIMIT, Math.round((target - base) / 60_000)))
}

function onPointerDown(event: PointerEvent): void {
  if (!plan.value || applying.value) return
  dragging.value = true
  // 指针捕获拖出轴外仍持续跟踪；捕获失败（如合成事件无活动指针）不中断拖动
  try {
    trackEl.value?.setPointerCapture(event.pointerId)
  } catch {
    // 无真实活动指针时浏览器抛 NotFoundError，忽略即可
  }
  applyPointer(event)
}

function onPointerMove(event: PointerEvent): void {
  if (dragging.value) applyPointer(event)
}

function onPointerUp(event: PointerEvent): void {
  dragging.value = false
  try {
    trackEl.value?.releasePointerCapture(event.pointerId)
  } catch {
    // 指针已释放（如 pointercancel 后），忽略
  }
}

/** 键盘微调（轴可聚焦，role=slider）：左右箭头 ±1 分钟 */
function nudge(step: number): void {
  if (!plan.value || applying.value) return
  delta.value = Math.max(-DELTA_LIMIT, Math.min(DELTA_LIMIT, delta.value + step))
}

/* ---------------- 应用 ---------------- */

async function apply(): Promise<void> {
  if (!plan.value || applying.value || delta.value === 0) return
  const expr = shiftCron(props.cronExpr, delta.value)
  if (!expr) return
  applying.value = true
  error.value = ''
  try {
    await api.project.update({ id: props.projectId, cronExpr: expr })
    emit('applied')
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    applying.value = false
  }
}
</script>

<template>
  <div class="sa-panel" role="region" :aria-label="t('scheduleAdjust.title', { name })">
    <div class="flex items-center justify-between gap-[8px]">
      <div class="min-w-0">
        <div class="truncate text-[11.5px] font-500 text-[var(--text-primary)]">
          {{ t('scheduleAdjust.title', { name }) }}
        </div>
        <div class="mt-[2px] truncate font-[var(--font-mono)] text-[11px] text-[var(--text-tertiary)]"
          :title="cronExpr">
          {{ cnCron(cronExpr) }}
        </div>
      </div>
      <div class="flex flex-none items-center gap-[4px]">
        <button type="button"
          class="inline-flex h-[22px] items-center gap-[4px] rounded-[var(--r-field)] border border-[var(--border-default)] px-[8px] text-[11px] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
          :title="t('scheduleAdjust.openProjectTitle')"
          @click="emit('open', { projectId })">
          <UiIcon name="pencil" size="10" />
          {{ t('scheduleAdjust.openProject') }}
        </button>
        <button type="button"
          class="inline-flex h-[22px] w-[22px] items-center justify-center rounded-[var(--r-field)] border border-transparent text-[var(--text-tertiary)] transition-colors hover:border-[var(--border-default)] hover:text-[var(--text-primary)]"
          :title="t('scheduleAdjust.collapse')" :aria-label="t('scheduleAdjust.collapse')" @click="emit('close')">
          <UiIcon name="times" size="11" />
        </button>
      </div>
    </div>

    <template v-if="plan">
      <!-- 调整轴：点击/拖动任意位置 = 把相位吸附到该时刻；键盘左右微调 -->
      <div ref="trackEl" class="sa-axis" role="slider" tabindex="0"
        :aria-label="t('scheduleAdjust.sliderLabel', { name })"
        :aria-valuemin="-DELTA_LIMIT" :aria-valuemax="DELTA_LIMIT" :aria-valuenow="delta"
        :aria-valuetext="delta === 0 ? t('scheduleAdjust.notShifted') : t('scheduleAdjust.shifted', { delta })"
        :class="{ 'is-dragging': dragging }"
        @pointerdown="onPointerDown" @pointermove="onPointerMove" @pointerup="onPointerUp"
        @pointercancel="onPointerUp" @keydown.left.prevent="nudge(-1)" @keydown.right.prevent="nudge(1)">
        <!-- 其他实例的到点：灰色细标（要避开的障碍物） -->
        <template v-for="other in others" :key="other.projectId">
          <span v-for="point in other.points" :key="`${other.projectId}:${point}`" class="sa-other"
            :style="{ left: `${pctOf(point)}%` }" :title="`${other.name} · ${formatClock(point)}`"
            aria-hidden="true" />
        </template>
        <!-- 原相位：暖色虚线细标 -->
        <span v-for="point in basePoints" :key="`base-${point}`" class="sa-base"
          :style="{ left: `${pctOf(point)}%` }" aria-hidden="true" />
        <!-- 平移后：实心暖点 -->
        <span v-for="point in shiftedPoints" :key="`shift-${point}`" class="sa-shift"
          :style="{ left: `${pctOf(point)}%` }" aria-hidden="true" />
        <!-- 把手：钉在平移后的首次触发时刻上 -->
        <span class="sa-handle" :class="{ 'is-dragging': dragging }"
          :style="{ left: `${pctOf(shiftedPoints[0] ?? nowMs)}%` }" aria-hidden="true" />
      </div>

      <div class="mt-[var(--pad-chip)] flex min-h-[16px] flex-wrap items-center gap-x-[var(--pad-panel-sm)] gap-y-[2px]">
        <span class="font-[var(--font-mono)] text-[11px]"
          :class="delta === 0 ? 'text-[var(--text-tertiary)]' : 'text-[var(--state-warning)]'">
          {{ delta === 0 ? t('scheduleAdjust.dragHint') : t('scheduleAdjust.shiftLabel', { value: `${delta > 0 ? '+' : ''}${delta}` }) }}
        </span>
        <span v-if="delta !== 0" class="truncate text-[11px] text-[var(--text-secondary)]" :title="previewExpr">
          {{ t('scheduleAdjust.newSchedule', { expr: cnCron(previewExpr) }) }}
        </span>
        <span v-if="conflicts.length" class="text-[11px] text-[var(--state-danger)]">
          {{ t('scheduleAdjust.conflictWarn', { names: conflicts.map((item) => item.name).join('、') }) }}
        </span>
        <span v-else-if="delta !== 0" class="text-[11px] text-[var(--state-success)]">
          {{ t('scheduleAdjust.separated') }}
        </span>
      </div>

      <p v-if="error" class="m-0 mt-[4px] text-[11px] text-[var(--state-danger)]">{{ error }}</p>

      <div class="mt-[8px] flex items-center justify-end gap-[var(--pad-chip)]">
        <button type="button"
          class="inline-flex h-[24px] items-center rounded-[var(--r-field)] border border-[var(--border-default)] px-[var(--pad-panel-sm)] text-[11px] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
          :disabled="delta === 0 || applying" @click="delta = 0">
          {{ t('scheduleAdjust.reset') }}
        </button>
        <button type="button"
          class="inline-flex h-[24px] items-center gap-[4px] rounded-[var(--r-field)] border border-transparent bg-[var(--surface-inverse)] px-[var(--pad-panel-sm)] text-[11px] text-[var(--text-inverse)] transition-[filter] hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40"
          :disabled="delta === 0 || applying" @click="apply">
          {{ applying ? t('scheduleAdjust.applying') : t('scheduleAdjust.apply') }}
        </button>
      </div>
    </template>

    <p v-else class="m-0 mt-[var(--pad-chip)] text-[11px] text-[var(--text-tertiary)]">
      {{ t('scheduleAdjust.notShiftable') }}
    </p>
  </div>
</template>

<style scoped>
.sa-panel {
  margin-top: 4px;
  padding: 10px 12px;
  border: 1px solid var(--border-default);
  border-radius: var(--r-inner);
  background: var(--surface-chip);
}

/* 调整轴：整条可拖；touch-action 关掉浏览器手势让指针事件连续 */
.sa-axis {
  position: relative;
  height: 36px;
  margin-top: 8px;
  border: 1px solid var(--border-default);
  border-radius: 4px;
  background: color-mix(in srgb, var(--surface-inverse) 4%, transparent);
  cursor: ew-resize;
  touch-action: none;
  user-select: none;
}

.sa-axis:focus-visible {
  outline: 2px solid var(--state-warning);
  outline-offset: 1px;
}

/* 轴内标记一律穿透指针事件，拖动目标始终是轴本身 */
.sa-other,
.sa-base,
.sa-shift,
.sa-handle {
  position: absolute;
  pointer-events: none;
}

/* 其他实例的到点：灰色细标（障碍物） */
.sa-other {
  top: 22%;
  bottom: 22%;
  width: 2px;
  margin-left: -1px;
  background: var(--text-tertiary);
  opacity: 0.45;
}

/* 原相位：暖色虚线细标（平移前的影子） */
.sa-base {
  top: 12%;
  bottom: 12%;
  width: 0;
  margin-left: -1px;
  border-left: 1px dashed color-mix(in srgb, var(--state-warning) 55%, transparent);
}

/* 平移后的触发点：实心暖点 */
.sa-shift {
  top: 28%;
  bottom: 28%;
  width: 5px;
  margin-left: -2.5px;
  border-radius: 2px;
  background: var(--state-warning);
}

/* 把手：暖橙竖块 + 抓握纹理，拖动时增亮放大 */
.sa-handle {
  top: -4px;
  bottom: -4px;
  width: 13px;
  margin-left: -6.5px;
  border-radius: 4px;
  background: var(--state-warning);
  box-shadow: 0 1px 4px color-mix(in srgb, var(--state-warning) 45%, transparent);
  transition: transform 0.1s ease, filter 0.1s ease;
}

.sa-handle::after {
  content: '';
  position: absolute;
  inset: 8px 4px;
  border-radius: 1px;
  background: repeating-linear-gradient(90deg,
      color-mix(in srgb, black 30%, transparent) 0 1px,
      transparent 1px 3px);
}

.sa-handle.is-dragging,
.sa-axis.is-dragging .sa-handle {
  transform: scaleY(1.12);
  filter: brightness(1.12);
}
</style>
