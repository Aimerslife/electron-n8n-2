<script setup lang="ts">
/**
 * 测试页：MANIFOLD Hero（PrimeVue + UnoCSS）。
 *
 * 布局改为正常文档流：
 *  - 导航 + 主容器，主容器内用 12 列 Grid 排布文案 / 看板 / 机器人 / 流程链 / 矩阵；
 *  - 不再使用固定 1440 舞台、transform 缩放或元素级绝对定位；
 *  - 窄窗口自动堆叠，高窗口内容不足时由外层背景补齐。
 */
import Button from 'primevue/button'
import Card from 'primevue/card'
import type { WorkspaceStats } from '@shared/types'
import { api } from '@/lib/api'
import { formatMemory, formatPercent } from '@/lib/format'
import UiIcon from '@/ui/UiIcon.vue'
import imgRobot0 from '@/assets/0.png'
import imgRobot15 from '@/assets/15.png'
import imgRobot30 from '@/assets/30.png'
import imgRobot45 from '@/assets/45.png'

const router = useRouter()

function enterConsole(): void {
  void router.push('/')
}

/* ---------------- 右下运行矩阵：模拟真实状态 ---------------- */

type MatrixStatus = 'running' | 'low' | 'paused' | 'error'

/** 颜色刻意压淡；模糊与闪烁都交给 CSS，状态切换只换类名 */
const MATRIX_CLASS: Record<MatrixStatus, string> = {
  running: 'bg-[var(--state-success-tint)] shadow-[0_0_4px_1px_rgba(80,190,135,0.7)] animate-[fp-matrix-blink_2.6s_ease-in-out_infinite]',
  low: 'bg-[var(--state-warning-tint)] shadow-[0_0_4px_1px_rgba(210,170,70,0.7)] animate-[fp-matrix-blink_3.2s_ease-in-out_infinite]',
  error: 'bg-[var(--state-danger-tint)] shadow-[0_0_4px_1px_rgba(220,100,100,0.6)] animate-[fp-matrix-blink_1.8s_ease-in-out_infinite]',
  paused: 'bg-[var(--state-idle-tint)] shadow-[0_0_3px_1px_rgba(140,145,155,0.5)] opacity-80'
}

const MATRIX_LEGEND: Array<{ key: MatrixStatus; label: string; dot: string }> = [
  { key: 'running', label: '正常', dot: 'bg-[var(--state-success)]' },
  { key: 'low', label: '内存不足', dot: 'bg-[var(--state-warning)]' },
  { key: 'error', label: '错误', dot: 'bg-[var(--state-danger)]' },
  { key: 'paused', label: '暂停', dot: 'bg-[var(--state-idle)]' }
]

function seedMatrixStatus(): MatrixStatus {
  const roll = Math.random()
  if (roll < 0.04) return 'error'
  if (roll < 0.12) return 'low'
  if (roll < 0.32) return 'paused'
  return 'running'
}

/** 3 行 × 24 列，按真实运行情况滚动变化 */
const matrixCells = ref<MatrixStatus[]>(Array.from({ length: 72 }, () => seedMatrixStatus()))
let matrixTimer: number | undefined

const matrixCounts = computed(() => {
  const counts: Record<MatrixStatus, number> = { running: 0, low: 0, paused: 0, error: 0 }
  for (const status of matrixCells.value) counts[status] += 1
  return counts
})

function stepMatrix(): void {
  if (document.hidden) return
  const next = matrixCells.value.slice()
  const changes = 2 + Math.floor(Math.random() * 2)
  for (let index = 0; index < changes; index += 1) {
    next[Math.floor(Math.random() * next.length)] = seedMatrixStatus()
  }
  matrixCells.value = next
}

/* ---------------- 实时数据：整机指标 + 工作流运行 ---------------- */

const stats = ref<WorkspaceStats | null>(null)
let statsTimer: number | undefined

async function refreshStats(): Promise<void> {
  try {
    stats.value = await api.app.stats()
  } catch {
    // 保留上一帧，避免瞬时 IPC 失败把看板清空
  }
}

const systemCpu = computed(() => stats.value?.systemCpuPercent ?? 0)
const memoryUsedMb = computed(() => stats.value?.systemMemoryUsedMb ?? 0)
const memoryTotalMb = computed(() => stats.value?.systemMemoryTotalMb ?? 0)
const memoryPercent = computed(() => {
  if (!memoryTotalMb.value) return 0
  return Math.min(100, Math.round((memoryUsedMb.value / memoryTotalMb.value) * 100))
})
const memoryText = computed(() =>
  memoryTotalMb.value
    ? `${formatMemory(memoryUsedMb.value)} / ${formatMemory(memoryTotalMb.value)}`
    : '—'
)

const runToday = computed(() => stats.value?.runCountToday ?? 0)
const successText = computed(() =>
  stats.value?.runCountToday ? formatPercent(stats.value.successRateToday) : '—'
)
const runningCount = computed(() => stats.value?.runningCount ?? 0)
const queuedCount = computed(() => stats.value?.queuedCount ?? 0)
const workflowCount = computed(() => stats.value?.workflowCount ?? 0)
const projectCount = computed(() => stats.value?.projectCount ?? 0)

/* 60s 波形：30 点 × 2s 采样 */
const WAVE_W = 260
const WAVE_H = 48
const WAVE_PAD = 3
const HISTORY_SIZE = 30

const cpuHistory = ref<number[]>([])
const memHistory = ref<number[]>([])

function waveY(value: number): number {
  const clamped = Math.min(100, Math.max(0, value))
  return WAVE_H - WAVE_PAD - (clamped / 100) * (WAVE_H - WAVE_PAD * 2)
}

/** 平滑折线：相邻点用水平控制柄连接，视觉上更像示波器波形 */
function waveLine(values: number[]): string {
  if (!values.length) return ''
  const stepX = WAVE_W / Math.max(1, values.length - 1)
  const points = values.map((value, index) => [index * stepX, waveY(value)] as const)
  let path = `M ${points[0][0]},${points[0][1]}`
  for (let index = 1; index < points.length; index += 1) {
    const [x0, y0] = points[index - 1]
    const [x1, y1] = points[index]
    const controlX = (x0 + x1) / 2
    path += ` C ${controlX},${y0} ${controlX},${y1} ${x1},${y1}`
  }
  return path
}

function waveArea(values: number[]): string {
  if (!values.length) return ''
  return `${waveLine(values)} L ${WAVE_W},${WAVE_H} L 0,${WAVE_H} Z`
}

const cpuPath = computed(() => waveLine(cpuHistory.value))
const cpuArea = computed(() => waveArea(cpuHistory.value))
const memPath = computed(() => waveLine(memHistory.value))
const memArea = computed(() => waveArea(memHistory.value))

function pushSample(): void {
  cpuHistory.value = [...cpuHistory.value.slice(-(HISTORY_SIZE - 1)), systemCpu.value]
  memHistory.value = [...memHistory.value.slice(-(HISTORY_SIZE - 1)), memoryPercent.value]
}

function seedHistory(): void {
  cpuHistory.value = Array.from({ length: HISTORY_SIZE }, () => systemCpu.value)
  memHistory.value = Array.from({ length: HISTORY_SIZE }, () => memoryPercent.value)
}

onMounted(async () => {
  matrixTimer = window.setInterval(stepMatrix, 1600)
  seedRobotMotes()
  attachRobotParallax()
  robotRender()

  await refreshStats()
  seedHistory()
  statsTimer = window.setInterval(() => {
    void refreshStats().then(pushSample)
  }, 2000)
})

onBeforeUnmount(() => {
  window.clearInterval(statsTimer)
  window.clearInterval(matrixTimer)
  robotJob = null
  robotParallaxCleanup?.()
})

const CARD_PT = {
  root: {
    class:
      '!h-full !w-full !rounded-[18px] !border !border-[var(--border-default)] !bg-[var(--surface-overlay)] !p-[14px_18px_16px] !shadow-[var(--shadow-float)] backdrop-blur-[18px]'
  },
  body: { class: '!h-full !p-0' },
  content: { class: '!h-full !p-0' }
}

/* ---------------- 机器人：铁皮七号 · 芯核点亮 ---------------- */

const ROBOT_FRAMES = [imgRobot0, imgRobot15, imgRobot30, imgRobot45]

const robotRoot = ref<HTMLElement | null>(null)
const robotMotesEl = ref<HTMLElement | null>(null)

const robotLift = ref(0)
const robotLight = ref(0)
type RobotState = 'idle' | 'waking' | 'awake' | 'sleeping'
const robotState = ref<RobotState>('idle')

/** 时间线：0° → 15° → 30° → 45°，逐段起身、停顿、再起身 */
const ROBOT_SEGMENTS = [
  { from: 0, to: 1, dur: 950, hold: 420 },
  { from: 1, to: 2, dur: 950, hold: 420 },
  { from: 2, to: 3, dur: 1100, hold: 0 }
]
const ROBOT_WAKE_TOTAL = ROBOT_SEGMENTS.reduce((sum, s) => sum + s.dur + s.hold, 0)

const robotClamp = (v: number, a: number, b: number): number => Math.min(b, Math.max(a, v))
const robotEaseInOutCubic = (x: number): number => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2)
const robotEaseOutCubic = (x: number): number => 1 - Math.pow(1 - x, 3)
const robotSmooth = (a: number, b: number, v: number): number => {
  const t = robotClamp((v - a) / (b - a), 0, 1)
  return t * t * (3 - 2 * t)
}

function robotLiftAt(elapsed: number): number {
  let acc = 0
  for (const s of ROBOT_SEGMENTS) {
    if (elapsed < acc + s.dur) {
      const k = (elapsed - acc) / s.dur
      return s.from + (s.to - s.from) * robotEaseInOutCubic(k)
    }
    acc += s.dur
    if (elapsed < acc + s.hold) return s.to
    acc += s.hold
  }
  return 3
}

function robotLightAt(elapsed: number): number {
  const p = elapsed / ROBOT_WAKE_TOTAL
  const ramp = robotSmooth(0.12, 0.88, p)
  if (elapsed < 2000) {
    const n = Math.abs(Math.sin(elapsed * 0.021) * Math.cos(elapsed * 0.013 + 1.2))
    return robotClamp(ramp * (0.45 + 0.55 * n), 0, 1)
  }
  return robotClamp(ramp, 0, 1)
}

function robotRender(): void {
  const root = robotRoot.value
  if (!root) return
  const layers = Array.from(root.querySelectorAll('.robot-frame__img')) as HTMLImageElement[]
  if (!layers.length) return
  const lift = robotLift.value
  const light = robotLight.value
  const i = Math.min(layers.length - 2, Math.floor(lift))
  const f = Math.min(1, lift - i)
  const blurPx = 4.0 * f * (1 - f)
  for (let k = 0; k < layers.length; k += 1) {
    let opacity = 0
    let blur = 0
    if (k === i) opacity = 1
    if (k === i + 1) {
      opacity = f
      blur = blurPx
    }
    layers[k].style.opacity = opacity.toFixed(3)
    layers[k].style.filter = blur > 0.05
      ? `brightness(${(0.55 + 0.3 * light).toFixed(3)}) sepia(.42) contrast(${(1.03 + 0.06 * light).toFixed(3)}) saturate(${(0.61 + 0.82 * light).toFixed(3)}) blur(${blur.toFixed(2)}px)`
      : ''
  }
  root.style.setProperty('--lift', lift.toFixed(3))
  root.style.setProperty('--light', light.toFixed(3))
}

type RobotStep = (elapsed: number) => { lift: number; light: number; done: boolean }
let robotJob: { t0: number; step: RobotStep; done?: () => void } | null = null

function robotRun(step: RobotStep, done?: () => void): void {
  const job = { t0: performance.now(), step, done }
  robotJob = job
  const tick = (now: number): void => {
    if (robotJob !== job) return
    const s = step(now - job.t0)
    robotLift.value = s.lift
    robotLight.value = s.light
    robotRender()
    if (s.done) {
      robotJob = null
      done?.()
      return
    }
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
}

function robotWake(): void {
  if (robotState.value === 'waking' || robotState.value === 'awake') return
  const from = robotLift.value
  robotState.value = 'waking'
  if (from < 0.01) {
    robotRun(
      (elapsed) => ({
        lift: robotLiftAt(elapsed),
        light: robotLightAt(elapsed),
        done: elapsed >= ROBOT_WAKE_TOTAL
      }),
      robotFinishWake
    )
  } else {
    const d = 1900 * (1 - from / 3)
    robotRun((elapsed) => {
      const k = robotClamp(elapsed / d, 0, 1)
      return {
        lift: from + (3 - from) * robotEaseInOutCubic(k),
        light: Math.max(robotLight.value, robotEaseOutCubic(k)),
        done: k >= 1
      }
    }, robotFinishWake)
  }
}

function robotFinishWake(): void {
  robotState.value = 'awake'
  robotLift.value = 3
  robotLight.value = 1
  robotRender()
}

function robotSleep(): void {
  if (robotState.value !== 'awake' && robotState.value !== 'waking') return
  const fromLift = robotLift.value
  const fromLight = robotLight.value
  robotState.value = 'sleeping'
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  const d = reduce ? 260 : 1500
  robotRun(
    (elapsed) => {
      const k = robotClamp(elapsed / d, 0, 1)
      const e = robotEaseInOutCubic(k)
      return {
        lift: fromLift * (1 - e),
        light: fromLight * (1 - robotEaseOutCubic(k)),
        done: k >= 1
      }
    },
    () => {
      robotState.value = 'idle'
      robotLift.value = 0
      robotLight.value = 0
      robotRender()
    }
  )
}

function toggleRobot(): void {
  if (robotState.value === 'awake' || robotState.value === 'waking') robotSleep()
  else robotWake()
}

let robotParallaxCleanup: (() => void) | null = null

function seedRobotMotes(): void {
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  const container = robotMotesEl.value
  if (reduce || !container) return
  const frag = document.createDocumentFragment()
  for (let i = 0; i < 20; i += 1) {
    const d = document.createElement('span')
    d.className = 'robot-mote'
    d.style.left = `${10 + Math.random() * 80}%`
    d.style.top = `${34 + Math.random() * 60}%`
    d.style.setProperty('--dx', `${(Math.random() * 40 - 20).toFixed(0)}px`)
    d.style.animationDuration = `${(7 + Math.random() * 9).toFixed(1)}s`
    d.style.animationDelay = `${(-Math.random() * 12).toFixed(1)}s`
    d.style.opacity = '0'
    d.style.transform = `scale(${(0.6 + Math.random()).toFixed(2)})`
    frag.appendChild(d)
  }
  container.appendChild(frag)
}

function attachRobotParallax(): void {
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  if (reduce || !window.matchMedia('(hover:hover)').matches) return
  const el = robotRoot.value
  if (!el) return
  let tx = 0
  let ty = 0
  let cx = 0
  let cy = 0
  let raf = 0
  const tick = (): void => {
    cx += (tx - cx) * 0.08
    cy += (ty - cy) * 0.08
    el.style.setProperty('--px', cx.toFixed(3))
    el.style.setProperty('--py', cy.toFixed(3))
    raf = Math.abs(tx - cx) + Math.abs(ty - cy) > 0.001 ? requestAnimationFrame(tick) : 0
  }
  const move = (e: PointerEvent): void => {
    const r = el.getBoundingClientRect()
    tx = ((e.clientX - r.left) / r.width - 0.5) * 2
    ty = ((e.clientY - r.top) / r.height - 0.5) * 2
    if (!raf) raf = requestAnimationFrame(tick)
  }
  const leave = (): void => {
    tx = 0
    ty = 0
    if (!raf) raf = requestAnimationFrame(tick)
  }
  el.addEventListener('pointermove', move)
  el.addEventListener('pointerleave', leave)
  robotParallaxCleanup = () => {
    el.removeEventListener('pointermove', move)
    el.removeEventListener('pointerleave', leave)
  }
}
</script>

<template>
  <div
    class="flex-1 min-h-0 overflow-hidden bg-[var(--surface-app)] text-[13px] leading-[1.6] text-[var(--text-primary)] [font-family:var(--font-sans)]">
    <div class="flex h-full flex-col">
      <!-- 导航（全屏页里兼作窗口拖拽区） -->
      <header class="h-[64px] flex-none [-webkit-app-region:drag]">
        <div class="mx-auto flex h-full w-full max-w-[1440px] items-center gap-5 px-[80px]">
          <span
            class="[font-family:var(--font-mono)] text-[15px] font-600 tracking-[0.14em] text-[var(--text-primary)]">
            MANIFOLD
          </span>
          <Button unstyled
            class="group inline-flex cursor-pointer items-center gap-[8px] border-0 bg-transparent p-0 text-[13px] font-500 text-[var(--text-primary)] [-webkit-app-region:no-drag]"
            @click="enterConsole">
            进入控制台
            <UiIcon name="arrow-right"
              class="text-[14px] transition-transform duration-[250ms] group-hover:translate-x-[3px]" />
          </Button>
        </div>
      </header>

      <div class="h-px flex-none bg-[var(--border-default)]" />

      <main class="mx-auto flex w-full min-h-0 flex-1 flex-col justify-center overflow-hidden px-[80px] pt-[20px] pb-[20px]">
        <div class="grid grid-cols-1 gap-x-[32px] gap-y-[20px] lg:grid-cols-12">
          <div class="lg:col-span-4">
            <div
              class="[font-family:var(--font-mono)] text-[10px] font-600 tracking-[0.18em] text-[var(--text-tertiary)]">
              WORKFLOW AUTOMATION
            </div>
            <h1
              class="m-0 mt-[10px] text-[30px] font-600 leading-[1.3] tracking-[-0.005em] text-[var(--text-primary)]">
              流程会自己往前走
            </h1>
            <p class="m-0 mt-[10px]  text-[13px] leading-[23px] text-[var(--text-secondary)]">
              你写下规则，它负责跑完。编排、重试、回报，都在后台自己发生。
            </p>
          </div>

          <!-- 右上角看板：大卡波形 + 小卡数字 -->
          <div
            class="flex w-full flex-col gap-[16px] sm:flex-row lg:col-span-7 lg:col-start-6 lg:row-start-1 lg:self-start">
            <!-- 大：真实整机 CPU / 内存波形 -->
            <div class="min-w-0 flex-1">
              <Card :pt="CARD_PT">
                <template #content>
                  <div class="flex items-center justify-between">
                    <span class="text-[12.5px] font-500 text-[var(--text-primary)]">系统负载</span>
                    <span class="inline-flex items-center gap-[5px] text-[10.5px] text-[var(--text-primary)]">
                      <span class="h-[5px] w-[5px] rounded-full bg-[var(--text-primary)]" />
                      本机实时
                    </span>
                  </div>

                  <div class="mt-[10px]">
                    <div class="flex items-baseline justify-between">
                      <span
                        class="[font-family:var(--font-mono)] text-[9px] tracking-[0.1em] text-[var(--text-tertiary)]">CPU</span>
                      <span class="[font-family:var(--font-mono)] text-[15px] font-600 text-[var(--text-primary)]">{{
                        systemCpu
                      }}%</span>
                    </div>
                    <svg class="mt-[4px] block h-[34px] w-full" viewBox="0 0 260 48" preserveAspectRatio="none"
                      aria-hidden="true">
                      <path d="M0 12 H260 M0 24 H260 M0 36 H260" fill="none" stroke="var(--canvas-grid)"
                        stroke-width="0.5" />
                      <path v-if="cpuArea" :d="cpuArea" fill="var(--text-primary)" fill-opacity="0.05" />
                      <path v-if="cpuPath" :d="cpuPath" fill="none" stroke="var(--text-primary)" stroke-width="1.4"
                        vector-effect="non-scaling-stroke" />
                    </svg>
                  </div>

                  <div class="mt-[8px]">
                    <div class="flex items-baseline justify-between gap-[8px]">
                      <span
                        class="[font-family:var(--font-mono)] text-[9px] tracking-[0.1em] text-[var(--text-tertiary)]">内存</span>
                      <span class="flex items-baseline gap-[10px]">
                        <em class="[font-family:var(--font-mono)] text-[9px] not-italic text-[var(--text-tertiary)]">{{
                          memoryText }}</em>
                        <b class="[font-family:var(--font-mono)] text-[15px] font-600 text-[var(--text-primary)]">{{
                          memoryPercent }}%</b>
                      </span>
                    </div>
                    <svg class="mt-[4px] block h-[34px] w-full" viewBox="0 0 260 48" preserveAspectRatio="none"
                      aria-hidden="true">
                      <path d="M0 12 H260 M0 24 H260 M0 36 H260" fill="none" stroke="var(--canvas-grid)"
                        stroke-width="0.5" />
                      <path v-if="memArea" :d="memArea" fill="var(--text-tertiary)" fill-opacity="0.08" />
                      <path v-if="memPath" :d="memPath" fill="none" stroke="var(--text-tertiary)" stroke-width="1.4"
                        vector-effect="non-scaling-stroke" />
                    </svg>
                  </div>
                </template>
              </Card>
            </div>

            <!-- 小：工作流运行数字 -->
            <div class="w-full flex-none sm:w-[220px]">
              <Card :pt="CARD_PT">
                <template #content>
                  <div class="flex h-full flex-col">
                    <div class="flex items-center justify-between">
                      <span class="text-[12.5px] font-500 text-[var(--text-primary)]">工作流运行</span>
                      <span class="inline-flex items-center gap-[5px] text-[10.5px] text-[var(--text-primary)]">
                        <span class="h-[5px] w-[5px] rounded-full bg-[var(--text-primary)]" />
                        实时
                      </span>
                    </div>
                    <div class="mt-[10px] grid flex-1 grid-cols-2 gap-x-[12px] gap-y-[10px]">
                      <div>
                        <b
                          class="block [font-family:var(--font-mono)] text-[22px] font-600 leading-[1.15] text-[var(--text-primary)]">{{
                            runToday }}</b>
                        <span class="mt-[2px] block text-[10.5px] text-[var(--text-tertiary)]">今日运行</span>
                      </div>
                      <div>
                        <b
                          class="block [font-family:var(--font-mono)] text-[22px] font-600 leading-[1.15] text-[var(--text-primary)]">{{
                            successText }}</b>
                        <span class="mt-[2px] block text-[10.5px] text-[var(--text-tertiary)]">今日成功率</span>
                      </div>
                      <div>
                        <b
                          class="block [font-family:var(--font-mono)] text-[22px] font-600 leading-[1.15] text-[var(--text-primary)]">{{
                            runningCount }}</b>
                        <span class="mt-[2px] block text-[10.5px] text-[var(--text-tertiary)]">运行中</span>
                      </div>
                      <div>
                        <b
                          class="block [font-family:var(--font-mono)] text-[22px] font-600 leading-[1.15] text-[var(--text-primary)]">{{
                            queuedCount }}</b>
                        <span class="mt-[2px] block text-[10.5px] text-[var(--text-tertiary)]">排队</span>
                      </div>
                    </div>

                    <div
                      class="mt-[10px] border-t border-[var(--border-subtle)] pt-[8px] [font-family:var(--font-mono)] text-[9px] tracking-[0.08em] text-[var(--text-tertiary)]">
                      {{ workflowCount }} FLOWS · {{ projectCount }} PROJECTS
                    </div>
                  </div>
                </template>
              </Card>
            </div>
          </div>

          <!-- 机器人：铁皮七号 · 芯核点亮（点击抬头 / 低头） -->
          <div class="lab-robot relative mx-auto w-[400px] lg:col-span-4 lg:row-start-2 lg:mx-0 lg:self-end">
            <div ref="robotRoot" class="robot-stage" role="button" tabindex="0" aria-label="点击机器人，让它抬起头或低下头"
              @click="toggleRobot" @keydown.enter.prevent="toggleRobot" @keydown.space.prevent="toggleRobot">
              <div class="robot-visual">
                <div class="robot-frame">
                  <img v-for="(src, index) in ROBOT_FRAMES" :key="index" class="robot-frame__img" :src="src"
                    :alt="index === 0 ? '铁皮机器人' : ''" />
                </div>
              </div>

              <div class="robot-lights">
                <div class="robot-lit robot-c-off" />
                <div class="robot-lit robot-c-cone" />
                <div class="robot-lit robot-c-bloom" />
                <div class="robot-lit robot-c-pool" />
                <div class="robot-lit robot-c-flare" />
                <div class="robot-lit robot-c-halo" />
                <div class="robot-lit robot-c-core" />
                <div class="robot-lit robot-eye robot-eye--l" />
                <div class="robot-lit robot-eye robot-eye--r" />
                <div ref="robotMotesEl" class="robot-motes" :class="{ 'is-on': robotState === 'awake' }" />
              </div>

              <!-- 投影仪光路：从芯核（投影镜头）打向右侧成像区，内容只作为「被投出的光」存在 -->
              <span class="rp-beam" aria-hidden="true" />

              <div class="robot-projection" aria-hidden="true">
                <div class="rp-screen">
                  <header class="rp-head">
                    <span class="rp-live" />
                    <span class="rp-kicker">PROJECTION</span>
                    <span class="rp-clock">09:41:02</span>
                  </header>

                  <div class="rp-metrics">
                    <div class="rp-metric">
                      <b>128</b>
                      <span>今日运行</span>
                    </div>
                    <div class="rp-metric">
                      <b>99.2<span class="rp-unit">%</span></b>
                      <span>成功率</span>
                    </div>
                    <div class="rp-metric">
                      <b>4</b>
                      <span>运行中</span>
                    </div>
                  </div>

                  <svg class="rp-wave" viewBox="0 0 220 34" preserveAspectRatio="none" aria-hidden="true">
                    <path d="M0 24 H220 M0 12 H220" stroke="currentColor" stroke-opacity=".16" stroke-width=".6" />
                    <path
                      d="M0 22 C14 22 16 10 30 11 C44 12 46 26 60 24 C74 22 76 6 90 8 C104 10 106 20 120 18 C134 16 136 4 150 7 C164 10 166 24 180 21 C194 18 198 9 220 12"
                      fill="none" stroke="currentColor" stroke-width="1.3" vector-effect="non-scaling-stroke" />
                  </svg>

                  <ul class="rp-list">
                    <li><i class="rp-dot is-ok" /><span class="rp-name">数据采集</span><span class="rp-lead" /><em>2.4s</em></li>
                    <li><i class="rp-dot is-run" /><span class="rp-name">AI 处理</span><span class="rp-lead" /><em>运行中</em></li>
                    <li><i class="rp-dot is-warn" /><span class="rp-name">回写飞书</span><span class="rp-lead" /><em>重试 1</em></li>
                  </ul>

                  <footer class="rp-foot"><span class="rp-src">CORE_01</span> · 点击机器人收起投影</footer>
                </div>
              </div>
            </div>
          </div>

          <!-- 流程链 -->
          <!-- <div class="w-full lg:col-span-7 lg:col-start-5 lg:row-start-2 lg:self-center">
            <div
              class="[font-family:var(--font-mono)] text-[10px] font-500 tracking-[0.16em] text-[var(--text-tertiary)]">
              运行中的流程
            </div>

            <div class="mt-[16px] flex w-full items-center" role="list" aria-label="工作流节点">
              <div
                class="flex h-[42px] flex-1 basis-0 items-center justify-center rounded-[14px] border border-[var(--border-default)] bg-[var(--surface-overlay)] text-[11px] text-[var(--text-secondary)] transition-colors duration-[200ms] hover:border-[var(--border-strong)] hover:text-[var(--text-body)]"
                role="listitem">
                触发器
              </div>

              <div class="relative h-[42px] flex-[0_0_51px]" aria-hidden="true">
                <span class="absolute left-0 right-0 top-1/2 h-px bg-[var(--border-default)]" />
                <span
                  class="absolute left-1/2 top-1/2 -ml-[3px] -mt-[3px] h-[6px] w-[6px] rounded-full bg-[var(--text-primary)]" />
              </div>

              <div
                class="flex h-[42px] flex-1 basis-0 items-center justify-center rounded-[14px] border border-[var(--border-default)] bg-[var(--surface-overlay)] text-[11px] text-[var(--text-secondary)] transition-colors duration-[200ms] hover:border-[var(--border-strong)] hover:text-[var(--text-body)]"
                role="listitem">
                条件判断
              </div>

              <div class="relative h-[42px] flex-[0_0_51px]" aria-hidden="true">
                <span class="absolute left-0 right-0 top-1/2 h-px bg-[var(--border-default)]" />
                <span
                  class="absolute left-1/2 top-1/2 -ml-[3px] -mt-[3px] h-[6px] w-[6px] rounded-full bg-[var(--text-primary)]" />
              </div>

              <div
                class="flex h-[42px] flex-1 basis-0 items-center justify-center rounded-[14px] border border-[var(--surface-inverse)] bg-[var(--surface-inverse)] text-[10.5px] font-500 text-[var(--text-inverse)]"
                role="listitem">
                AI 处理 · 运行中
              </div>

              <div class="relative h-[42px] flex-[0_0_51px]" aria-hidden="true">
                <span class="absolute left-0 right-0 top-1/2 h-px bg-[var(--border-default)]" />
                <span
                  class="absolute left-1/2 top-1/2 -ml-[3px] -mt-[3px] h-[6px] w-[6px] rounded-full bg-[var(--text-primary)]" />
              </div>

              <div
                class="flex h-[42px] flex-1 basis-0 items-center justify-center rounded-[14px] border border-[var(--border-default)] bg-[var(--surface-overlay)] text-[11px] text-[var(--text-secondary)] transition-colors duration-[200ms] hover:border-[var(--border-strong)] hover:text-[var(--text-body)]"
                role="listitem">
                回写
              </div>
            </div>
          </div> -->

          <!-- 运行矩阵（右下） -->
          <section
            class="ml-auto w-full max-w-[560px] border-t border-[var(--border-default)] pt-[10px] lg:col-span-5 lg:col-start-8 lg:row-start-3 lg:self-end"
            aria-label="运行矩阵">
            <div class="flex items-start justify-between gap-[16px]">
              <div class="min-w-0">
                <h3 class="m-0 text-[12.5px] font-500 text-[var(--text-primary)]">运行矩阵</h3>
                <p class="m-0 mt-[6px] text-[10.5px] text-[var(--text-tertiary)]">
                  最近 24 小时 · 每格 15 分钟 · 实时状态
                </p>
              </div>

              <div class="flex flex-none gap-[26px]">
                <div class="text-right">
                  <b
                    class="block [font-family:var(--font-mono)] text-[17px] font-600 leading-[1.3] text-[var(--text-primary)]">99.42%</b>
                  <span class="mt-[2px] block text-[10.5px] text-[var(--text-tertiary)]">整体成功率</span>
                </div>
                <div class="text-right">
                  <b
                    class="block [font-family:var(--font-mono)] text-[17px] font-600 leading-[1.3] text-[var(--text-primary)]">1.7s</b>
                  <span class="mt-[2px] block text-[10.5px] text-[var(--text-tertiary)]">中位耗时</span>
                </div>
              </div>
            </div>

            <div class="mt-[10px] ml-auto grid w-[472px] max-w-full grid-cols-[repeat(24,minmax(0,1fr))] gap-[6px]"
              aria-hidden="true">
              <span v-for="(status, index) in matrixCells" :key="index"
                class="aspect-square w-full rounded-[3px] blur-[0.1px] transition-colors duration-500"
                :class="MATRIX_CLASS[status]"
                :style="{ animationDelay: `${(index % 2) * 650 + Math.floor(index / 24) * 180}ms` }" />
            </div>

            <div
              class="mt-[6px] flex flex-wrap items-center gap-x-[12px] gap-y-[6px] [font-family:var(--font-mono)] text-[9px] tracking-[0.06em] text-[var(--text-tertiary)]">
              <span v-for="item in MATRIX_LEGEND" :key="item.key" class="inline-flex items-center gap-[5px]">
                <i class="h-[5px] w-[5px] rounded-full" :class="item.dot" />
                {{ item.label }} {{ matrixCounts[item.key] }}
              </span>
            </div>
          </section>
        </div>
      </main>
    </div>
  </div>
</template>

<style>
/* ============================================================
   机器人：铁皮七号 · 芯核点亮（照片帧溶解 + 芯核亮灯）
   使用独立 class 前缀，避免与原子类 / 其他组件冲突；
   浮尘由脚本动态生成，因此这里不使用 scoped。
   ============================================================ */
.robot-stage {
  --lift: 0;
  --light: 0;
  --px: 0;
  --py: 0;
  --ease: cubic-bezier(.4, 0, .2, 1);
  --ease-out: cubic-bezier(.16, 1, .3, 1);
  position: relative;
  width: 100%;
  aspect-ratio: 1100 / 1139;
  z-index: 20;
  cursor: pointer;
  transform: translate3d(calc(var(--px) * 7px), calc(var(--py) * 5px), 0);
  transition: transform .7s var(--ease-out);
  -webkit-tap-highlight-color: transparent;
  outline: none;
}

.robot-stage:focus-visible {
  outline: 2px solid rgba(255, 156, 55, .7);
  outline-offset: 4px;
}

.robot-visual {
  position: absolute;
  inset: 0;
}

.robot-frame {
  position: absolute;
  inset: 0;
  overflow: hidden;
}

.robot-frame__img {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  opacity: 0;
  will-change: opacity;
  pointer-events: none;
  user-select: none;
  /* 灯灭时只剩一点轮廓，亮灯后整张照片被照亮 */
  filter: brightness(calc(.55 + .3 * var(--light))) sepia(.42) contrast(calc(1.03 + .06 * var(--light))) saturate(calc(.61 + .82 * var(--light)));
}

/* ---------- 光层 ---------- */
.robot-lights {
  position: absolute;
  inset: 0;
  z-index: 3;
  pointer-events: none;
  transform: translate3d(calc(var(--px) * 14px), calc(var(--py) * 10px), 0);
  transition: transform .9s var(--ease-out);
}

.robot-lit {
  position: absolute;
  transform: translate(-50%, -50%);
  border-radius: 50%;
  pointer-events: none;
}

/* 灯灭时压住照片里那点余温 */
.robot-c-off {
  left: 52.1%;
  top: 63.6%;
  width: 26%;
  aspect-ratio: 1;
  background: radial-gradient(circle,
      rgba(20, 10, 4, .66) 0%,
      rgba(20, 10, 4, .44) 38%,
      rgba(20, 10, 4, .16) 60%,
      rgba(20, 10, 4, 0) 78%);
  mix-blend-mode: multiply;
  filter: blur(8px);
  opacity: calc(1 - var(--light));
}

/* 向右扫出去的一大团光（投射到中央区域） */
.robot-c-cone {
  left: 52.1%;
  top: 63.6%;
  width: 210%;
  height: 92%;
  transform: translate(-2%, -50%);
  background: radial-gradient(ellipse at 3% 50%,
      rgba(255, 176, 96, .36) 0%,
      rgba(255, 150, 60, .13) 42%,
      rgba(255, 150, 60, 0) 76%);
  filter: blur(18px);
  mix-blend-mode: screen;
  opacity: calc(var(--light) * .95);
}

.robot-c-bloom {
  left: 52.1%;
  top: 63.6%;
  width: 64%;
  aspect-ratio: 1;
  background: radial-gradient(circle,
      rgba(255, 176, 86, .32) 0%,
      rgba(255, 146, 44, .13) 34%,
      rgba(255, 120, 20, .04) 56%,
      rgba(255, 120, 20, 0) 72%);
  filter: blur(10px);
  mix-blend-mode: screen;
  opacity: calc(var(--light) * .95);
  animation: robot-pulse-big 5.4s ease-in-out infinite;
}

.robot-c-halo {
  left: 52.1%;
  top: 63.6%;
  width: 13%;
  aspect-ratio: 1;
  background: radial-gradient(circle,
      rgba(255, 240, 214, .95) 0%,
      rgba(255, 204, 132, .75) 26%,
      rgba(255, 158, 58, .36) 52%,
      rgba(255, 140, 30, 0) 74%);
  filter: blur(5px);
  mix-blend-mode: screen;
  opacity: var(--light);
  animation: robot-pulse-core 2.6s ease-in-out infinite;
}

.robot-c-core {
  left: 52.1%;
  top: 63.6%;
  width: 3.6%;
  aspect-ratio: 1;
  background: radial-gradient(circle, #fffdf5 0%, #ffe9c2 42%, rgba(255, 196, 110, 0) 76%);
  filter: blur(2px);
  mix-blend-mode: screen;
  opacity: calc(var(--light) * .98);
}

.robot-c-flare {
  left: 52.1%;
  top: 63.6%;
  width: 52%;
  height: 1.5%;
  border-radius: 50%;
  background: linear-gradient(90deg,
      rgba(255, 196, 120, 0) 0%,
      rgba(255, 224, 180, .62) 46%,
      rgba(255, 240, 210, .88) 50%,
      rgba(255, 224, 180, .62) 54%,
      rgba(255, 196, 120, 0) 100%);
  filter: blur(4px);
  mix-blend-mode: screen;
  opacity: calc(var(--light) * .5);
}

/* 地面光池 */
.robot-c-pool {
  left: 52.1%;
  top: 95%;
  width: 70%;
  height: 20%;
  background: radial-gradient(ellipse at center,
      rgba(255, 168, 80, .30) 0%, rgba(255, 150, 60, .10) 42%, rgba(255, 150, 60, 0) 72%);
  filter: blur(10px);
  mix-blend-mode: screen;
  opacity: calc(var(--light) * .75);
}

/* 眼睛里的一点反光 */
.robot-eye {
  width: 4.4%;
  aspect-ratio: 1;
  background: radial-gradient(circle, rgba(255, 247, 230, .85) 0%, rgba(255, 206, 150, .4) 34%, rgba(255, 180, 120, 0) 70%);
  filter: blur(3.5px);
  mix-blend-mode: screen;
  opacity: calc(var(--light) * .6);
}

.robot-eye--l {
  left: 41.5%;
  top: 26.8%;
}

.robot-eye--r {
  left: 63.2%;
  top: 29.8%;
}

@keyframes robot-pulse-core {

  0%,
  100% {
    opacity: var(--light);
    transform: translate(-50%, -50%) scale(1);
  }

  50% {
    opacity: calc(var(--light) * .76);
    transform: translate(-50%, -50%) scale(.94);
  }
}

@keyframes robot-pulse-big {

  0%,
  100% {
    opacity: calc(var(--light) * .92);
    transform: translate(-50%, -50%) scale(1);
  }

  50% {
    opacity: calc(var(--light) * .70);
    transform: translate(-50%, -50%) scale(1.05);
  }
}

/* 浮尘 */
.robot-motes {
  position: absolute;
  inset: 0;
  overflow: hidden;
  pointer-events: none;
}

.robot-mote {
  position: absolute;
  width: 2px;
  height: 2px;
  border-radius: 50%;
  background: #ffd9a8;
  opacity: 0;
  filter: blur(.4px);
  animation: robot-float-up linear infinite;
}

.robot-motes.is-on .robot-mote {
  opacity: calc(var(--light) * .5);
}

@keyframes robot-float-up {
  from {
    transform: translate3d(0, 0, 0);
  }

  to {
    transform: translate3d(var(--dx, 14px), -120px, 0);
  }
}

/* ============================================================
   投影：抬头点亮后打到右侧空白处的虚像
   —— 内容保持扁平（不做透视倾斜），外面裹一圈荧光描边；
   --light 由脚本逐帧写入，所以「起身」就是投影由虚焦到实焦的过程。
   ============================================================ */
/* 光路：以芯核为顶点、向右张开的锥形光束，落在成像区上 */
.rp-beam {
  position: absolute;
  left: 51%;
  top: 4%;
  width: 49%;
  height: 74%;
  z-index: 3;
  background: linear-gradient(90deg,
      rgba(255, 214, 150, .40),
      rgba(255, 198, 128, .16) 62%,
      rgba(255, 190, 110, .04));
  clip-path: polygon(0% 74%, 100% 0%, 100% 100%, 0% 80%);
  filter: blur(9px);
  /* 纸白背景上不能用 screen（会把光洗成白色），用暖色半透明叠色才看得出来 */
  opacity: calc(var(--light) * .9);
  pointer-events: none;
}

.robot-projection {
  position: absolute;
  left: 96%;
  top: 7%;
  z-index: 4;
  width: min(360px, 28vw);
  transform-origin: center;
  transform: scale(calc(.97 + var(--light) * .03));
  opacity: calc(var(--light) * .96);
  filter: blur(calc((1 - var(--light)) * 6px));
  pointer-events: none;
  will-change: opacity, transform, filter;
  color: #ffc37d;
  text-shadow:
    0 0 8px rgba(255, 176, 90, .85),
    0 0 22px rgba(255, 128, 36, .55);
}

/* 扁平成像面：暗底 + 荧光描边，内容全部以「发光」呈现 */
.rp-screen {
  position: relative;
  isolation: isolate;
  padding: 13px 15px 11px;
  border: 1px solid rgba(255, 178, 96, .78);
  border-radius: 10px;
  background:
    radial-gradient(130% 110% at 16% -10%, rgba(255, 150, 60, .18), rgba(255, 150, 60, 0) 58%),
    linear-gradient(180deg, rgba(28, 15, 6, .74), rgba(13, 7, 3, .64));
  box-shadow:
    0 0 0 1px rgba(255, 196, 130, .2),
    0 0 18px rgba(255, 152, 60, .48),
    0 0 46px rgba(255, 126, 36, .24),
    inset 0 0 26px rgba(255, 148, 58, .2);
}

/* 一点弥散的光晕：没有边界，只让人觉得这块空气被照亮了 */
.rp-screen::before {
  content: '';
  position: absolute;
  inset: -16% -12%;
  z-index: -1;
  background: radial-gradient(ellipse at 34% 42%,
      rgba(255, 186, 110, .22),
      rgba(255, 170, 80, .07) 55%,
      rgba(255, 170, 80, 0) 76%);
  filter: blur(22px);
  pointer-events: none;
}

.rp-head {
  display: flex;
  align-items: center;
  gap: 6px;
  font-family: var(--font-mono);
  font-size: 9px;
  letter-spacing: .16em;
  color: rgba(255, 184, 120, .86);
}

.rp-live {
  flex: none;
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: #ffb02e;
  box-shadow: 0 0 8px rgba(255, 176, 92, 1), 0 0 18px rgba(255, 140, 40, .8);
  animation: rp-blink 2.2s ease-in-out infinite;
}

.rp-kicker {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.rp-clock {
  flex: none;
}

.rp-metrics {
  display: flex;
  gap: 22px;
  margin-top: 10px;
}

.rp-metric {
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.rp-metric b {
  font-family: var(--font-mono);
  font-size: 20px;
  font-weight: 600;
  line-height: 1.1;
  color: #ffe2b8;
  text-shadow:
    0 0 10px rgba(255, 186, 110, .95),
    0 0 26px rgba(255, 128, 36, .6);
}

.rp-unit {
  margin-left: 1px;
  font-size: 12px;
}

.rp-metric span {
  font-size: 9.5px;
  color: rgba(255, 178, 116, .68);
}

.rp-wave {
  display: block;
  width: 100%;
  height: 32px;
  margin-top: 9px;
  color: #ffa94d;
  filter: drop-shadow(0 0 6px rgba(255, 168, 82, .8)) drop-shadow(0 0 14px rgba(255, 130, 40, .45));
}

.rp-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 9px 0 0;
  padding: 0;
  list-style: none;
  font-size: 11px;
  color: rgba(255, 202, 152, .92);
}

.rp-list li {
  display: flex;
  align-items: center;
  gap: 7px;
}

.rp-name {
  flex: none;
}

/* 引导线把名称和数值连起来：即便宽度有余，也不会像两段无关的文字 */
.rp-lead {
  flex: 1;
  height: 1px;
  background: repeating-linear-gradient(90deg,
      rgba(255, 168, 92, .44) 0 2px,
      rgba(255, 168, 92, 0) 2px 6px);
}

.rp-list em {
  flex: none;
  font-family: var(--font-mono);
  font-style: normal;
  font-size: 9.5px;
  color: rgba(255, 186, 124, .76);
}

.rp-dot {
  flex: none;
  width: 5px;
  height: 5px;
  border-radius: 50%;
}

.rp-dot.is-ok {
  background: #49e39a;
  box-shadow: 0 0 6px rgba(73, 227, 154, .95), 0 0 14px rgba(46, 200, 130, .65);
}

.rp-dot.is-run {
  background: #ffb02e;
  box-shadow: 0 0 7px rgba(255, 176, 92, 1), 0 0 16px rgba(255, 140, 40, .7);
}

.rp-dot.is-warn {
  background: #ffd45e;
  box-shadow: 0 0 6px rgba(255, 212, 94, .95), 0 0 14px rgba(255, 180, 60, .6);
}

.rp-foot {
  margin-top: 10px;
  font-family: var(--font-mono);
  font-size: 8.5px;
  letter-spacing: .1em;
  white-space: nowrap;
  color: rgba(255, 170, 112, .6);
}

.rp-src {
  color: rgba(255, 200, 134, .9);
}

@keyframes rp-blink {

  0%,
  100% {
    opacity: 1;
  }

  50% {
    opacity: .35;
  }
}

@media (prefers-reduced-motion: reduce) {

  .robot-c-bloom,
  .robot-c-halo,
  .robot-mote,
  .rp-live {
    animation: none !important;
  }

  .robot-stage,
  .robot-lights {
    transition: none;
  }
}

/* 低窗口高度时进一步收敛，保证整页不出现纵向滚动条（机器人是最大的可变项） */
@media (max-height: 840px) {
  .lab-robot.lab-robot {
    width: 250px;
  }
}

@media (max-height: 720px) {
  .lab-robot.lab-robot {
    width: 200px;
  }
}
</style>
