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
import type { RunRecord, WorkspaceStats } from '@shared/types'
import { api } from '@/lib/api'
import { formatMemory, formatPercent } from '@/lib/format'
import UiIcon from '@/ui/UiIcon.vue'
import imgRobot0 from '@/assets/0.png'
import imgRobot15 from '@/assets/15.png'
import imgRobot30 from '@/assets/30.png'
import imgRobot45 from '@/assets/45.png'
import UiLaunchButton from '@/ui/UiLaunchButton.vue'
import RunTimeline from '@/components/run/RunTimeline.vue'
import { useRunStore } from '@/stores/run'
import { useSettingsStore } from '@/stores/settings'
import { useRobotStore } from '@/stores/robot'
import { useI18n } from 'vue-i18n'
const router = useRouter()
const { t } = useI18n()
const robot = useRobotStore()

/**
 * 时序图里点横条：一行是一个实例，横条是窗口内「将触发」的时间点（尚无 run 记录），
 * 因此跳编排画布而不是日志详情 —— 日志要从已发生的运行里进。
 */
function openProjectTimeline(payload: { projectId: string }): void {
  void router.push(`/project/${payload.projectId}`)
}

function enterConsole(): void {
  void router.push('/dashboard')
}

/* ---------------- 右下运行矩阵：真实运行历史（log:list 按时间分桶） ---------------- */

type MatrixStatus = 'running' | 'low' | 'paused' | 'error'

/** 颜色刻意压淡；模糊与闪烁都交给 CSS，状态切换只换类名 */
const MATRIX_CLASS: Record<MatrixStatus, string> = {
  running: 'bg-[var(--state-success-tint)] shadow-[0_0_4px_1px_color-mix(in_srgb,var(--state-success)_70%,transparent)] animate-[fp-matrix-blink_2.6s_ease-in-out_infinite]',
  low: 'bg-[var(--state-warning-tint)] shadow-[0_0_4px_1px_color-mix(in_srgb,var(--state-warning)_70%,transparent)] animate-[fp-matrix-blink_3.2s_ease-in-out_infinite]',
  error: 'bg-[var(--state-danger-tint)] shadow-[0_0_4px_1px_color-mix(in_srgb,var(--state-danger)_60%,transparent)] animate-[fp-matrix-blink_1.8s_ease-in-out_infinite]',
  paused: 'bg-[var(--state-idle-tint)] shadow-[0_0_3px_1px_color-mix(in_srgb,var(--state-idle)_50%,transparent)] opacity-80'
}

/** label 存词条键，渲染处再用 t() 翻译（模块级常量拿不到 t） */
const MATRIX_LEGEND: Array<{ key: MatrixStatus; labelKey: string; dot: string }> = [
  { key: 'running', labelKey: 'lab.legend.running', dot: 'bg-[var(--state-success)]' },
  { key: 'low', labelKey: 'lab.legend.low', dot: 'bg-[var(--state-warning)]' },
  { key: 'error', labelKey: 'lab.legend.error', dot: 'bg-[var(--state-danger)]' },
  { key: 'paused', labelKey: 'lab.legend.paused', dot: 'bg-[var(--state-idle)]' }
]

/** 3 行 × 24 列 = 72 桶，每桶 15 分钟 → 覆盖最近 18 小时；行优先自旧向新，右下角是「现在」 */
const BUCKET_MS = 15 * 60_000
const CELL_COUNT = 72
/** 桶内峰值内存达到限额的 80% 记为「内存紧张」 */
const LOW_MEMORY_RATIO = 0.8

const matrixCells = ref<MatrixStatus[]>(
  Array.from({ length: CELL_COUNT }, () => 'paused' as MatrixStatus)
)
/** 矩阵窗口内的真实运行记录（桶着色 + 头部成功率 / 中位耗时共用一份） */
const historyRuns = ref<RunRecord[]>([])

/** 记录落到哪个 15 分钟桶（行优先自旧向新）；不在窗口内返回 -1 */
function bucketIndexOf(startedAt: string, now: number): number {
  const ts = Date.parse(startedAt)
  if (!Number.isFinite(ts)) return -1
  const age = now - ts
  if (age < 0 || age >= CELL_COUNT * BUCKET_MS) return -1
  return Math.floor(age / BUCKET_MS)
}

async function refreshHistory(): Promise<void> {
  const now = Date.now()
  try {
    const res = await api.log.list({
      from: new Date(now - CELL_COUNT * BUCKET_MS).toISOString(),
      to: new Date(now).toISOString(),
      limit: 500
    })
    historyRuns.value = res?.items ?? []
    rebuildMatrix()
  } catch {
    // 保留上一帧：矩阵是观感组件，瞬时 IPC 失败不清空历史
  }
}

/**
 * 桶状态优先级：错误 > 进行中 > 内存紧张 > 正常完成（正常）> 空闲。
 * 「进行中」来自运行实例（事件实时推送，见下方 watch）；其余来自已落库的运行记录。
 * 测试运行不入库口径（log:list 默认排除 isTest），矩阵只反映真实系统运行。
 */
function rebuildMatrix(): void {
  const now = Date.now()
  const limitMb = settingsStore.settings?.memoryLimitMb ?? 0
  const buckets: Array<{ runs: RunRecord[]; live: string[] }> = Array.from(
    { length: CELL_COUNT },
    () => ({ runs: [], live: [] })
  )
  for (const run of historyRuns.value) {
    const idx = bucketIndexOf(run.startedAt, now)
    if (idx >= 0) buckets[idx].runs.push(run)
  }
  for (const inst of runStore.instances) {
    const idx = bucketIndexOf(inst.startedAt, now)
    if (idx >= 0) buckets[idx].live.push(inst.status)
  }
  matrixCells.value = buckets.map(({ runs, live }) => {
    if (runs.some((run) => run.status === 'failed' || run.status === 'stopped')) return 'error'
    if (live.some((status) => status === 'running' || status === 'queued')) return 'running'
    if (
      limitMb > 0 &&
      runs.some(
        (run) => typeof run.peakMemoryMb === 'number' && run.peakMemoryMb >= limitMb * LOW_MEMORY_RATIO
      )
    ) {
      return 'low'
    }
    if (runs.length) return 'running'
    return 'paused'
  })
}

const matrixCounts = computed(() => {
  const counts: Record<MatrixStatus, number> = { running: 0, low: 0, paused: 0, error: 0 }
  for (const status of matrixCells.value) counts[status] += 1
  return counts
})

/** 头部统计：矩阵窗口（18h）内的真实成功率与中位耗时 */
const successRateText = computed(() => {
  const runs = historyRuns.value
  if (!runs.length) return '—'
  const ok = runs.filter((run) => run.status === 'success').length
  return formatPercent(ok / runs.length)
})

const medianDurationText = computed(() => {
  const durations = historyRuns.value
    .map((run) => run.durationMs)
    .filter((n): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0)
    .sort((a, b) => a - b)
  if (!durations.length) return '—'
  const mid =
    durations.length % 2
      ? durations[(durations.length - 1) / 2]
      : (durations[durations.length / 2 - 1] + durations[durations.length / 2]) / 2
  return mid >= 1000 ? `${(mid / 1000).toFixed(1)}s` : `${Math.round(mid)}ms`
})

/* ---------------- 实时数据：整机指标 + 工作流运行 ---------------- */

const stats = ref<WorkspaceStats | null>(null)
const runStore = useRunStore()
const settingsStore = useSettingsStore()
let statsTimer: number | undefined
let historyTimer: number | undefined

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
/**
 * 正在运行的工作流数（而不是运行实例卡片）：只数 running / queued 的运行——
 *  - 单工作流运行：它自己就是一条工作流，按 workflowId 计；
 *  - 编排（项目）运行：实例只是项目的聚合投影，真正的工作流是画布上引用的
 *    那些（含循环体/嵌套项目），按实例的 orchestrated 清单计——
 *    项目在跑，它的每个工作流都算运行中，串行编排也不会只数到 1。
 * 成功后常驻的卡片、暂停的项目都不代表「有工作流在跑」，不计。
 */
const runningWorkflowCount = computed(() => {
  const seen = new Set<string>()
  for (const item of runStore.instances) {
    if (item.status !== 'running' && item.status !== 'queued') continue
    if (item.orchestrated?.length) {
      for (const wf of item.orchestrated) seen.add(wf.workflowId || wf.workflowName)
    } else {
      seen.add(item.workflowId || item.workflowName || item.runId)
    }
  }
  return seen.size
})

const workflowCount = computed(() => stats.value?.workflowCount ?? 0)
const projectCount = computed(() => stats.value?.projectCount ?? 0)
const appMemoryMb = computed(() => stats.value?.appMemoryMb ?? 0)
const memoryLimitMb = computed(() => settingsStore.settings?.memoryLimitMb ?? 0)

// 实例状态是事件驱动的：运行开始 / 结束 / 暂停都即时反映到「当前桶」，不必等下一轮拉取。
// 必须用 getter：store 的 instances 是整体替换（.value = next），直接传引用会在装配期
// 捕获首帧数组代理，替换后 watch 永远不触发（实时格子只能等 60s 历史刷新兜底）。
watch(
  () => runStore.instances,
  () => rebuildMatrix()
)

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

/* ---------------- 缩放舞台：内容等比缩放适配窗口，不出现滚动条 ---------------- */

const stageEl = ref<HTMLElement | null>(null)
const stageScale = ref(1)
let stageObserver: ResizeObserver | null = null

/** transform 不影响布局尺寸，所以 offsetHeight 始终是未缩放的自然高度，测量稳定无反馈 */
function updateStageScale(): void {
  const el = stageEl.value
  const box = el?.parentElement
  if (!el || !box) return
  const w = el.offsetWidth
  const h = el.offsetHeight
  if (!w || !h) return
  stageScale.value = Math.min(1, box.clientWidth / w, box.clientHeight / h)
}

onMounted(async () => {
  // 矩阵历史：启动拉一次，之后 60s 刷新（桶粒度 15 分钟，无需更高频）
  void refreshHistory()
  seedRobotMotes()
  attachRobotParallax()
  // 本地动画状态随上次卸载丢失：从全局点亮状态恢复（在其他页面点亮的机器人，回来仍是醒的）
  if (robot.powerOn) {
    robotState.value = 'awake'
    robotLift.value = 3
    robotLight.value = robot.light
    if (robot.light < 0.99) {
      // 侧边栏开关灯的兜底渐亮进行到一半：页面接管，用一段短渐变收尾到全亮
      robotState.value = 'waking'
      const from = robot.light
      robotRun(
        (elapsed) => {
          const k = robotClamp(elapsed / 1200, 0, 1)
          return { lift: 3, light: from + (1 - from) * robotEaseOutCubic(k), done: k >= 1 }
        },
        robotFinishWake
      )
    }
  }
  robotRender()

  stageObserver = new ResizeObserver(updateStageScale)
  if (stageEl.value) {
    stageObserver.observe(stageEl.value)
    if (stageEl.value.parentElement) stageObserver.observe(stageEl.value.parentElement)
  }

  await refreshStats()
  seedHistory()
  startTimers()
})

/**
 * KeepAlive 缓存下切走页面只触发 onDeactivated（不触发 onBeforeUnmount），
 * 定时器若只在卸载时清理，用户离开本页后 2s/60s 轮询仍会在后台持续跑 IPC。
 * 所以：失活即停表，激活再恢复。
 */
function startTimers(): void {
  if (statsTimer !== undefined || historyTimer !== undefined) return
  historyTimer = window.setInterval(() => void refreshHistory(), 60_000)
  statsTimer = window.setInterval(() => {
    void refreshStats().then(pushSample)
  }, 2000)
}

function stopTimers(): void {
  window.clearInterval(statsTimer)
  window.clearInterval(historyTimer)
  statsTimer = undefined
  historyTimer = undefined
}

onActivated(() => startTimers())
onDeactivated(() => stopTimers())

onBeforeUnmount(() => {
  stopTimers()
  // 动画随页面卸载中断，全局状态按「当前去向」落定，保证点亮在其他页面留存：
  // 唤醒中离开 = 已点亮；休眠中离开 = 已熄灭（setPower(false) 的兜底会归零残留亮度）
  if (robotState.value === 'waking') {
    robot.setPower(true)
    robot.setLight(1)
  } else if (robotState.value === 'sleeping') {
    robot.setPower(false)
    robot.setLight(0)
  }
  // 页面动画已随卸载中断：解除「Lab 动画在位」标记，store 兜底渐变重新可用
  robot.setLabAnimating(false)
  robotJob = null
  robotParallaxCleanup?.()
  stageObserver?.disconnect()
  stageObserver = null
})

/**
 * 看板卡（右上两块）：圆角/内边距等结构交给工具类；表面/描边/阴影交给 .lab-card
 * —— 这三项随主题变化（暗色下的边缘效果在样式区单独调），不能用 !important 钉死。
 */
const CARD_PT = {
  root: {
    class:
      '!h-full !w-full !rounded-[var(--r-feature)] !border !p-[14px_18px_16px] backdrop-blur-[18px] lab-card'
  },
  body: { class: '!h-full !p-0' },
  content: { class: '!h-full !p-0' }
}

/**
 * 中段时序（RunTimeline）与下段运行矩阵：机器人点亮后同样被照亮。
 * 不加白圈内描边（用户要求）——点亮轮廓只靠暖色染色与外泛光，强度由 robotLight 逐帧驱动。
 */
const litPanel = computed(() => robotLight.value > 0.02)

const litGlow = computed(() => {
  const light = robotLight.value
  return {
    boxShadow: `0 0 ${Math.round(10 + 24 * light)}px rgba(255,178,102,${(0.32 * light).toFixed(3)}), 0 0 ${Math.round(80 * light)}px rgba(255,150,60,${(0.16 * light).toFixed(3)})`,
    background: `rgba(255,180,107,${(0.07 * light).toFixed(3)})`
  }
})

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
  // 声明「Lab 页动画在位」：store 的兜底灯光渐变立即让位，节奏以页面动画为准
  robot.setLabAnimating(true)
  const tick = (now: number): void => {
    if (robotJob !== job) return
    const s = step(now - job.t0)
    robotLift.value = s.lift
    robotLight.value = s.light
    // 全局灯光逐帧同步：其他页面的橙色背光/角落光斑与本页动画同节奏渐亮渐暗
    robot.setLight(s.light)
    robotRender()
    if (s.done) {
      robotJob = null
      robot.setLabAnimating(false)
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
  // 点亮是全局事实：其他页面据此持续显示背光（离开本页后留存）
  robot.setPower(true)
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
      // 熄灭同步为全局关灯：其他页面背光随之消失（setPower(false) 另有 2.5s 兜底归零）
      robot.setPower(false)
      robotRender()
    }
  )
}

function toggleRobot(): void {
  if (robotState.value === 'awake' || robotState.value === 'waking') robotSleep()
  else robotWake()
}

/**
 * 运行矩阵左侧的 LAUNCH 小圆钮：v-model 驱动机器人启动 / 关闭。
 * getter 以机器人真实状态为准（唤醒中/清醒 = 点亮），setter 忽略传入值、
 * 直接切换机器人动画——按钮亮灭始终跟随机器人实际状态，不会假亮。
 */
const robotLaunchActive = computed({
  get: () => robotState.value === 'awake' || robotState.value === 'waking',
  set: () => toggleRobot()
})

/**
 * 侧边栏「开关灯」翻转全局 powerOn 时，本页动画跟随（Lab 页在位则以页面动画为准，
 * store 兜底渐变自动让位）。本页自身的 LAUNCH 开关只在动画收尾才落 powerOn，
 * 那时状态已是 awake/idle，跟随函数的守卫会直接返回，不会二次触发。
 */
watch(
  () => robot.powerOn,
  (on) => {
    if (on) robotWake()
    else robotSleep()
  }
)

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
    class="flex-1 min-h-0  overflow-hidden bg-[var(--surface-app)] text-[13px] leading-[1.6] text-[var(--text-primary)] [font-family:var(--font-sans)]">
    <div class="flex h-full flex-col">
      <!-- 导航（全屏页里兼作窗口拖拽区） -->
      <header class="h-[64px] flex-none [-webkit-app-region:drag]">
        <!-- 左右留白随窗口收缩：宽屏 80px，小窗口最少 16px（clamp 中间按 5vw 过渡） -->
        <div
          class="mx-auto flex h-full w-full max-w-[1440px] items-center gap-[clamp(10px,1.5vw,20px)] px-[clamp(16px,5vw,80px)]">
          <span
            class="[font-family:var(--font-mono)] text-[15px] font-600 tracking-[0.14em] text-[var(--text-primary)]">
            MANIFOLD
          </span>
          <Button unstyled
            class="group inline-flex cursor-pointer items-center gap-[8px] border-0 bg-transparent p-0 text-[13px] font-500 text-[var(--text-primary)] transition-[color,text-shadow] duration-[var(--t-slow)] [-webkit-app-region:no-drag] hover:text-[var(--viz-amber)] hover:[text-shadow:0_0_10px_rgba(245,158,11,0.45),0_0_22px_rgba(245,158,11,0.25)]"
            @click="enterConsole">
            {{ t('lab.enterConsole') }}
            <UiIcon name="angle-double-right"
              class="text-[14px] transition-[transform,color,text-shadow] duration-[var(--t-slow)] group-hover:translate-x-[3px] group-hover:text-[var(--viz-amber)] group-hover:[text-shadow:0_0_10px_rgba(245,158,11,0.6)]" />
          </Button>
        </div>
      </header>
      <div class="h-px flex-none bg-[var(--border-default)]" />
      <main
        class="mx-auto flex w-full min-h-0 flex-1 flex-col overflow-hidden px-[clamp(16px,5vw,80px)] py-[clamp(40px,5vh,60px)]">
        <!-- 缩放舞台：内容整体等比缩放适配窗口（transform 不影响布局尺寸，不会形成测量反馈循环） -->
        <div class="flex min-h-0 flex-1 items-center justify-center">
          <div ref="stageEl" class="w-full" :style="{ transform: `scale(${stageScale})` }">
            <div
              class="lab-lit-scope grid grid-cols-1 gap-x-[clamp(16px,2.5vw,32px)] gap-y-[clamp(12px,2vh,20px)] lg:grid-cols-12">
              <div class="lg:col-span-4">
                <div
                  class="[font-family:var(--font-mono)] text-[11px] font-600 tracking-[0.18em] text-[var(--text-tertiary)]">
                  WORKFLOW AUTOMATION
                </div>
                <h1
                  class="m-0 mt-[var(--pad-panel-sm)] text-[30px] font-600 leading-[1.3] tracking-[-0.005em] text-[var(--text-primary)]">
                  {{ t('lab.heroTitle') }}
                </h1>
                <p class="m-0 mt-[var(--pad-panel-sm)]  text-[13px] leading-[23px] text-[var(--text-secondary)]">
                  {{ t('lab.heroDesc') }}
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
                        <span class="text-[12.5px] font-500 text-[var(--text-primary)]">{{ t('lab.sysLoad') }}</span>
                        <span class="inline-flex items-center gap-[5px] text-[11px] text-[var(--text-primary)]">
                          <span class="h-[5px] w-[5px] rounded-full bg-[var(--text-primary)]" />
                          {{ t('lab.realtimeHost') }}
                        </span>
                      </div>

                      <div class="mt-[var(--pad-panel-sm)]">
                        <div class="flex items-baseline justify-between">
                          <span
                            class="[font-family:var(--font-mono)] text-[11px] tracking-[0.1em] text-[var(--text-tertiary)]">CPU</span>
                          <span
                            class="[font-family:var(--font-mono)] text-[15px] font-600 text-[var(--text-primary)]">{{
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
                            class="[font-family:var(--font-mono)] text-[11px] tracking-[0.1em] text-[var(--text-tertiary)]">{{ t('lab.memLabel') }}</span>
                          <span class="flex items-baseline gap-[var(--pad-panel-sm)]">
                            <em
                              class="[font-family:var(--font-mono)] text-[11px] not-italic text-[var(--text-tertiary)]">{{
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
                          <span class="text-[12.5px] font-500 text-[var(--text-primary)]">{{ t('lab.wfRuns') }}</span>
                          <span class="inline-flex items-center gap-[5px] text-[11px] text-[var(--text-primary)]">
                            <span class="h-[5px] w-[5px] rounded-full bg-[var(--text-primary)]" />
                            {{ t('lab.realtime') }}
                          </span>
                        </div>
                        <!-- 四个面板状态：与运行面板的 KPI 卡片同口径 -->
                        <div class="mt-[var(--pad-panel-sm)] grid flex-1 grid-cols-2 gap-x-[var(--pad-panel-md)] gap-y-[var(--pad-panel-sm)]">
                          <div>
                            <b
                              class="block [font-family:var(--font-mono)] text-[18px] font-600 leading-[1.15] text-[var(--text-primary)]">{{
                                runningWorkflowCount }}</b>
                            <span class="mt-[2px] block text-[11px] text-[var(--text-tertiary)]">{{ t('lab.runningWf') }}</span>
                          </div>
                          <div>
                            <b
                              class="block [font-family:var(--font-mono)] text-[18px] font-600 leading-[1.15] text-[var(--text-primary)]">{{
                                runToday }}</b>
                            <span class="mt-[2px] block text-[11px] text-[var(--text-tertiary)]">
                              {{ t('lab.todayRuns', { rate: successText }) }}
                            </span>
                          </div>
                          <div>
                            <b
                              class="block [font-family:var(--font-mono)] text-[18px] font-600 leading-[1.15] text-[var(--text-primary)]">
                              {{ workflowCount }}<small class="text-[12px] font-500 text-[var(--text-tertiary)]">/{{
                                projectCount
                                }}</small>
                            </b>
                            <span class="mt-[2px] block text-[11px] text-[var(--text-tertiary)]">{{ t('lab.workflowsProjects') }}</span>
                          </div>
                          <div>
                            <b
                              class="block [font-family:var(--font-mono)] text-[18px] font-600 leading-[1.15] text-[var(--text-primary)]">{{
                                formatMemory(appMemoryMb) }}</b>
                            <span class="mt-[2px] block text-[11px] text-[var(--text-tertiary)]">{{ t('lab.memLevel') }}</span>
                          </div>
                        </div>

                        <div
                          class="mt-[var(--pad-panel-sm)] border-t border-[var(--border-subtle)] pt-[8px] [font-family:var(--font-mono)] text-[11px] tracking-[0.08em] text-[var(--text-tertiary)]">
                          {{ memoryLimitMb ? `MEM LIMIT ${formatMemory(memoryLimitMb)}` : 'NO MEM LIMIT' }}
                        </div>
                      </div>
                    </template>
                  </Card>
                </div>
              </div>

              <!-- 机器人：铁皮七号 · 芯核点亮（点击抬头 / 低头） -->
              <div class="lab-robot relative mx-auto lg:col-span-4 lg:row-start-2 lg:mx-0 lg:self-end">
                <div ref="robotRoot" class="robot-stage" role="button" tabindex="0" :aria-label="t('lab.robotAria')"
                  @click="toggleRobot" @keydown.enter.prevent="toggleRobot" @keydown.space.prevent="toggleRobot">
                  <div class="robot-visual">
                    <div class="robot-frame">
                      <img v-for="(src, index) in ROBOT_FRAMES" :key="index" class="robot-frame__img" :src="src"
                        :alt="index === 0 ? t('lab.robotAlt') : ''" />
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
                </div>
              </div>

              <!-- 流程链 -->
              <!-- <div class="w-full lg:col-span-7 lg:col-start-5 lg:row-start-2 lg:self-center">
            <div
              class="[font-family:var(--font-mono)] text-[11px] font-500 tracking-[0.16em] text-[var(--text-tertiary)]">
              运行中的流程
            </div>

            <div class="mt-[16px] flex w-full items-center" role="list" aria-label="工作流节点">
              <div
                class="flex h-[42px] flex-1 basis-0 items-center justify-center rounded-[var(--r-card)] border border-[var(--border-default)] bg-[var(--surface-overlay)] text-[11px] text-[var(--text-secondary)] transition-colors duration-[var(--t-base)] hover:border-[var(--border-strong)] hover:text-[var(--text-body)]"
                role="listitem">
                触发器
              </div>

              <div class="relative h-[42px] flex-[0_0_51px]" aria-hidden="true">
                <span class="absolute left-0 right-0 top-1/2 h-px bg-[var(--border-default)]" />
                <span
                  class="absolute left-1/2 top-1/2 -ml-[3px] -mt-[3px] h-[6px] w-[6px] rounded-full bg-[var(--text-primary)]" />
              </div>

              <div
                class="flex h-[42px] flex-1 basis-0 items-center justify-center rounded-[var(--r-card)] border border-[var(--border-default)] bg-[var(--surface-overlay)] text-[11px] text-[var(--text-secondary)] transition-colors duration-[var(--t-base)] hover:border-[var(--border-strong)] hover:text-[var(--text-body)]"
                role="listitem">
                条件判断
              </div>

              <div class="relative h-[42px] flex-[0_0_51px]" aria-hidden="true">
                <span class="absolute left-0 right-0 top-1/2 h-px bg-[var(--border-default)]" />
                <span
                  class="absolute left-1/2 top-1/2 -ml-[3px] -mt-[3px] h-[6px] w-[6px] rounded-full bg-[var(--text-primary)]" />
              </div>

              <div
                class="flex h-[42px] flex-1 basis-0 items-center justify-center rounded-[var(--r-card)] border border-[var(--surface-inverse)] bg-[var(--surface-inverse)] text-[11px] font-500 text-[var(--text-inverse)]"
                role="listitem">
                AI 处理 · 运行中
              </div>

              <div class="relative h-[42px] flex-[0_0_51px]" aria-hidden="true">
                <span class="absolute left-0 right-0 top-1/2 h-px bg-[var(--border-default)]" />
                <span
                  class="absolute left-1/2 top-1/2 -ml-[3px] -mt-[3px] h-[6px] w-[6px] rounded-full bg-[var(--text-primary)]" />
              </div>

              <div
                class="flex h-[42px] flex-1 basis-0 items-center justify-center rounded-[var(--r-card)] border border-[var(--border-default)] bg-[var(--surface-overlay)] text-[11px] text-[var(--text-secondary)] transition-colors duration-[var(--t-base)] hover:border-[var(--border-strong)] hover:text-[var(--text-body)]"
                role="listitem">
                回写
              </div>
            </div>
          </div> -->
              <!-- 实例运行时序（中部）：机器人右侧、运行矩阵左侧的中央带，点横条查看该次运行日志 -->
              <section class="lab-lit-panel w-full lg:col-span-7 lg:col-start-5 lg:row-start-2 lg:self-center"
                :class="{ 'is-lit': litPanel }" :style="litPanel ? litGlow : undefined">
                <RunTimeline @open="openProjectTimeline" />
              </section>

              <!-- 运行矩阵（右下）：左侧并排一颗缩小版启动按钮 -->
              <section class="lab-lit-panel ml-auto w-full lg:col-span-5 lg:col-start-8 lg:row-start-3 lg:self-end"
                :class="{ 'is-lit': litPanel }" :style="litPanel ? litGlow : undefined" :aria-label="t('lab.matrixTitle')">
                <div class="flex items-start gap-[clamp(12px,1.6vw,24px)]">
                  <!-- 缩小到 sm（96px）：只为呼应矩阵，不再做主视觉 -->
                  <UiLaunchButton v-model:active="robotLaunchActive" size="sm" class="mt-[2px] flex-none" />

                  <div class="min-w-0 flex-1">
                    <!-- 头部：标题在左、两个统计数字在右 -->
                    <div class="flex items-start justify-between gap-[16px]">
                      <div class="min-w-0">
                        <h3 class="m-0 text-[12.5px] font-500 text-[var(--text-primary)]">{{ t('lab.matrixTitle') }}</h3>
                        <p class="m-0 mt-[var(--pad-chip)] text-[11px] text-[var(--text-tertiary)]">
                          {{ t('lab.matrixHint') }}
                        </p>
                      </div>

                      <div class="flex flex-none gap-[26px]">
                        <div class="text-right">
                          <b
                            class="block [font-family:var(--font-mono)] text-[17px] font-600 leading-[1.3] text-[var(--text-primary)]">{{
                              successRateText }}</b>
                          <span class="mt-[2px] block text-[11px] text-[var(--text-tertiary)]">{{ t('lab.successRate') }}</span>
                        </div>
                        <div class="text-right">
                          <b
                            class="block [font-family:var(--font-mono)] text-[17px] font-600 leading-[1.3] text-[var(--text-primary)]">{{
                              medianDurationText }}</b>
                          <span class="mt-[2px] block text-[11px] text-[var(--text-tertiary)]">{{ t('lab.medianDuration') }}</span>
                        </div>
                      </div>
                    </div>

                    <!-- 24 列状态格：作为独立块铺满整行，不再挤在右侧统计列里 -->
                    <div class="mt-[var(--pad-panel-sm)] grid w-full grid-cols-[repeat(24,minmax(0,1fr))] gap-[var(--pad-chip)]"
                      aria-hidden="true">
                      <span v-for="(status, index) in matrixCells" :key="index"
                        class="aspect-square w-full rounded-[var(--r-xs)] blur-[0.1px] transition-colors duration-500"
                        :class="MATRIX_CLASS[status]"
                        :style="{ animationDelay: `${(index % 2) * 650 + Math.floor(index / 24) * 180}ms` }" />
                    </div>

                    <!-- 图例：与状态格左对齐 -->
                    <div
                      class="mt-[var(--pad-chip)] flex flex-wrap items-center gap-x-[var(--pad-panel-md)] gap-y-[var(--pad-chip)] [font-family:var(--font-mono)] text-[11px] tracking-[0.06em] text-[var(--text-tertiary)]">
                      <span v-for="item in MATRIX_LEGEND" :key="item.key" class="inline-flex items-center gap-[5px]">
                        <i class="h-[5px] w-[5px] rounded-full" :class="item.dot" />
                        {{ t(item.labelKey) }} {{ matrixCounts[item.key] }}
                      </span>
                    </div>
                  </div>
                </div>
              </section>
            </div>
          </div>
        </div>
      </main>
    </div>
  </div>
</template>

<style>
/*
 * 机器人整体尺寸随窗口伸缩。
 * 取 min(宽, 高) 两个视口维度：宽屏时受 30vw 限制，矮窗口时受 46vh 限制，
 * clamp 再兜住上下限（200px 保证细节还看得清，440px 是原型的设计尺寸）。
 * 组件内部（.robot-stage / 各光层 / 浮尘）全部是百分比 + aspect-ratio，
 * 所以只改这一个宽度就够，不需要逐层缩放。
 */
.lab-robot {
  --robot-w: clamp(200px, min(30vw, 46vh), 440px);
  width: var(--robot-w);
}

/*
 * 被机器人光照亮的面板（中段时序 / 下段运行矩阵）：
 * 白圈、外泛光与暖色染色都由行内样式按 robotLight 强度给出；padding 常驻。
 *
 * 染色原理：面板覆盖 --text-* / --border-* / --surface-* 令牌，让范围内的
 * 文字、按钮、分割线整体转暖。覆盖值里要引用令牌的「原始值」，而自定义属性
 * 在同一元素上自引用会成环失效，所以先把原始令牌别存在父级 .lab-lit-scope 上，
 * 面板只引用别名做 color-mix —— 任何主题下都成立。
 */
.lab-lit-scope {
  --lit-src-text-primary: var(--text-primary);
  --lit-src-text-secondary: var(--text-secondary);
  --lit-src-text-tertiary: var(--text-tertiary);
  --lit-src-text-inverse: var(--text-inverse);
  --lit-src-border-default: var(--border-default);
  --lit-src-border-subtle: var(--border-subtle);
  --lit-src-border-strong: var(--border-strong);
  --lit-src-surface-inverse: var(--surface-inverse);
  --lit-src-surface-chip: var(--surface-chip);
  --lit-src-surface-hover: var(--surface-hover);
}

/*
 * 看板卡边缘：亮色 = 白面 + hairline + 柔和浮影（原效果）；暗色 = 面板底与页面底
 * 只差半档、黑阴影沉底不可见，浮影换成「顶部 1px 内嵌高光 + 亮描边 + 低强度暖影」，
 * 卡片才从 ink 底上读得出来。边框色由这里给（CARD_PT 只挂 !border 开关）。
 */
.lab-card {
  border: 1px solid var(--border-default);
  background: var(--surface-overlay);
  box-shadow: var(--shadow-float);
}

html[data-theme='dark'] .lab-card {
  /* 半透明 inset 色：保住 backdrop-blur 的毛玻璃质感，又比页面底亮半档 */
  background: rgba(15, 23, 42, 0.88);
  border-color: var(--border-strong);
  box-shadow:
    inset 0 1px 0 rgba(248, 250, 252, 0.07),
    0 8px 24px rgba(0, 0, 0, 0.35);
}

.lab-lit-panel {
  border-radius: var(--r-feature);
  padding: 14px 18px 16px;
  transition: box-shadow .45s ease, background-color .45s ease;
}

.lab-lit-panel.is-lit {
  color: var(--text-primary);
  --text-primary: color-mix(in srgb, var(--lit-src-text-primary) 58%, var(--lab-glow-warm));
  --text-secondary: color-mix(in srgb, var(--lit-src-text-secondary) 58%, var(--lab-glow-warm));
  --text-tertiary: color-mix(in srgb, var(--lit-src-text-tertiary) 40%, var(--lab-glow-warm));
  --text-inverse: color-mix(in srgb, var(--lit-src-text-inverse) 68%, var(--lab-glow-warm));
  --border-default: color-mix(in srgb, var(--lit-src-border-default) 55%, var(--lab-glow-warm));
  --border-subtle: color-mix(in srgb, var(--lit-src-border-subtle) 50%, var(--lab-glow-warm));
  --border-strong: color-mix(in srgb, var(--lit-src-border-strong) 45%, var(--lab-glow-warm));
  --surface-inverse: color-mix(in srgb, var(--lit-src-surface-inverse) 78%, var(--lab-glow-warm));
  --surface-chip: color-mix(in srgb, var(--lit-src-surface-chip) 85%, var(--lab-glow-warm));
  --surface-hover: color-mix(in srgb, var(--lit-src-surface-hover) 85%, var(--lab-glow-warm));
  transition: box-shadow .45s ease, background-color .45s ease, color .45s ease;
}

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
  background: radial-gradient(circle, var(--lab-glow-core) 0%, var(--lab-glow-core-2) 42%, rgba(255, 196, 110, 0) 76%);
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
  background: var(--lab-glow-mote);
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

@media (prefers-reduced-motion: reduce) {

  .robot-c-bloom,
  .robot-c-halo,
  .robot-mote {
    animation: none !important;
  }

  .robot-stage,
  .robot-lights {
    transition: none;
  }
}
</style>
