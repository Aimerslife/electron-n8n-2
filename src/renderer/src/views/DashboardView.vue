<script setup lang="ts">
/**
 * M1 运行面板 —— 「运行卡墙」。
 * 顶部 KPI 芯片 + 运行实例卡片网格 + 最近运行列表。
 */
import ContextBar from '@/components/shell/ContextBar.vue'
import RunCard from '@/components/run/RunCard.vue'
import UiButton from '@/ui/UiButton.vue'
import UiBadge from '@/ui/UiBadge.vue'
import UiChip from '@/ui/UiChip.vue'
import UiEmpty from '@/ui/UiEmpty.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiSegmented from '@/ui/UiSegmented.vue'
import UiIcon from '@/ui/UiIcon.vue'
import UiStatusDot from '@/ui/UiStatusDot.vue'
import UiDialog from '@/ui/UiDialog.vue'
import UiLaunchButton from '@/ui/UiLaunchButton.vue'
import UiToggle from '@/ui/UiToggle.vue'
import UiMeter from '@/ui/UiMeter.vue'
import UiLoading from '@/ui/UiLoading.vue'
import { useI18n } from 'vue-i18n'
import { useRunStore } from '@/stores/run'
import { useLogStore } from '@/stores/log'
import { useUiStore } from '@/stores/ui'
import { api } from '@/lib/api'
import DataTable from 'primevue/datatable'
import Column from 'primevue/column'
import { formatDuration, formatRelative } from '@/lib/format'
import { cnCron } from '@/lib/cron'
import { isProjectScheduled } from '@/lib/project-run-state'
import dayjs from 'dayjs'
import type { Project, RunInstance, RunRecord, WorkspaceStats } from '@shared/types'

const router = useRouter()
const run = useRunStore()
const log = useLogStore()
const ui = useUiStore()
const { t } = useI18n()

const stats = ref<WorkspaceStats | null>(null)
const scope = ref<'running' | 'recent'>('running')

/** 首启引导：完全空工作区（无工作流且无项目）时展示 3 步上手卡 */
const brandNew = computed(() => {
  const s = stats.value
  return Boolean(s && s.workflowCount === 0 && s.projectCount === 0)
})

const recent = computed(() => log.items.slice(0, 8))

/** DataTable 行点击：跳到该次运行的日志详情 */
function openRecord(event: { data: RunRecord }): void {
  router.push({ path: '/logs', query: { runId: event.data.id } })
}

/* ---------------- 发布的项目 ---------------- */

const projects = ref<Project[]>([])
const startingId = ref<string | null>(null)

async function refreshProjects(): Promise<void> {
  projects.value = await api.project.list()
}

const publishedIds = computed(
  () => new Set(projects.value.filter((p) => p.status === 'published').map((p) => p.id))
)

/**
 * 运行面板显示所有**正式运行**实例：项目运行 + 单工作流运行都上墙——
 * 单工作流正式运行同样是用户主动发起的一次运行，主页矩阵必须如实反映
 * （此前只显示项目运行，工作流直接运行的实例在墙上凭空消失）。
 * 只有测试运行（编辑器沙盒执行）不占卡，状态走编辑器画布与 Lab 运行矩阵。
 */
const formalInstances = computed(() => run.instances.filter((instance) => !instance.isTest))
const formalFinished = computed(() => run.finished.filter((instance) => !instance.isTest))

/** 真正在推进的实例：running / queued */
const runningNow = computed(() =>
  formalInstances.value.filter((instance) => instance.status === 'running' || instance.status === 'queued')
)

const pausedInstances = computed(() => formalInstances.value.filter((instance) => instance.status === 'paused'))

/**
 * 运行实例墙 = 正在跑 + 成功后常驻的卡片 + 草稿项目被暂停的实例。
 *
 * 发布项目被暂停时不在这里：它落回下方「发布的实例」，用「继续」再回到上方；
 * 草稿项目的测试运行没有下方卡片可落，所以它的暂停实例必须留在墙上，否则点不到「继续」。
 */
const activeInstances = computed(() => {
  const live = runningNow.value
  const liveProjects = new Set(live.map((instance) => instance.projectId).filter(Boolean))
  const pausedProjects = new Set(pausedInstances.value.map((instance) => instance.projectId).filter(Boolean))
  const cards = formalFinished.value.filter(
    (instance) =>
      !(instance.projectId && (liveProjects.has(instance.projectId) || pausedProjects.has(instance.projectId)))
  )
  const orphanPaused = pausedInstances.value.filter(
    // 单工作流运行没有「发布的实例」列表可落，暂停时必须留在墙上才能点「继续」
    (instance) => !instance.projectId || !publishedIds.value.has(instance.projectId)
  )
  return [...live, ...orphanPaused, ...cards]
})

interface PublishedRow {
  project: Project
  /** 该项目被暂停的实例；null 表示纯待命 */
  instance: RunInstance | null
}

/**
 * 发布的实例：只列「未启用排期」的已发布项目 —— 点击运行才跑的待命区。
 *
 * 启用排期（armed）的项目一律上移到「运行中」区域（scheduledProjects），
 * 停止排期后才落回本列表；同一项目已有卡片占墙（运行中/常驻）时也不再重复出现。
 */
const publishedRows = computed<PublishedRow[]>(() => {
  const pausedByProject = new Map<string, RunInstance>()
  for (const instance of pausedInstances.value) {
    if (instance.projectId) pausedByProject.set(instance.projectId, instance)
  }
  const taken = new Set(activeInstances.value.map((instance) => instance.projectId).filter(Boolean))
  return projects.value
    .filter((project) => project.status === 'published' && !isProjectScheduled(project) && !taken.has(project.id))
    .map((project) => ({ project, instance: pausedByProject.get(project.id) ?? null }))
})

interface ScheduledRow {
  project: Project
  /** 该项目被暂停的实例（排期中的实例被暂停时，卡片上直接续跑） */
  instance: RunInstance | null
}

/**
 * 排期中的项目（scheduleArmed）：一律显示在「运行中」区域 —— 用户口径里
 * 「有排期的实例」就是运行中的实例，待命区只留点击才跑的项目。
 * 运行期间实时卡片在墙占位（taken），排期卡片让位；带暂停实例的排期卡片提供「继续」。
 * 停止排期（armSchedule false / 停止运行实例自动熄灭）后落回「发布的实例」。
 */
const scheduledProjects = computed<ScheduledRow[]>(() => {
  const pausedByProject = new Map<string, RunInstance>()
  for (const instance of pausedInstances.value) {
    if (instance.projectId) pausedByProject.set(instance.projectId, instance)
  }
  const taken = new Set(activeInstances.value.map((instance) => instance.projectId).filter(Boolean))
  return projects.value
    .filter((project) => isProjectScheduled(project) && !taken.has(project.id))
    .map((project) => ({ project, instance: pausedByProject.get(project.id) ?? null }))
})

/** 停止排期：熄灭项目的自动运行，排期卡片随之消失，项目落回「发布的实例」待命区 */
async function stopSchedule(project: Project): Promise<void> {
  try {
    await api.project.armSchedule(project.id, false)
    await refreshProjects()
    ui.toast(t('dashboard.scheduleStoppedToast'), 'success', project.name)
  } catch (error) {
    ui.toast(
      t('dashboard.scheduleStopFailed'),
      'danger',
      error instanceof Error ? error.message : String(error)
    )
  }
}

/**
 * 统一卡片墙条目：实例卡在前、排期卡在后（同一种 RunCard，状态不同而已）。
 * key 前缀区分两类来源，避免 runId 与项目 id 撞键。
 */
const unifiedCards = computed<Array<{ key: string; instance?: RunInstance; project?: Project }>>(
  () => [
    ...activeInstances.value.map((instance) => ({ key: `run:${instance.runId}`, instance })),
    ...scheduledProjects.value.map((row) => ({ key: `sched:${row.project.id}`, project: row.project }))
  ]
)

/** 第二列：发布区只列未启用排期的项目，配了 cron 也要明说不会自动跑 */
function scheduleText(project: Project): string {
  if (!project.cronExpr) return t('dashboard.standbyManual')
  // 排期已启用：如实显示排期状态与下次触发时刻（调度器持续重算 nextRunAt），
  // 判定与卡片归属同一口径（isProjectScheduled），避免「排期未启用」与「排期中」互相矛盾
  if (isProjectScheduled(project) && project.nextRunAt) {
    return `${cnCron(project.cronExpr)} · ${t('dashboard.standbyNext', { time: dayjs(project.nextRunAt).format('HH:mm') })}`
  }
  return `${project.cronExpr}${t('dashboard.scheduleOffHint')}`
}

/** 立即运行：已发布项目按快照正式运行（trigger=manual，不改变排期状态） */
async function runProject(projectOrId: Project | string): Promise<void> {
  // 实例广播前的启动空窗也由 store 兜住，防止连点产生同一项目的重复实例
  const id = typeof projectOrId === 'string' ? projectOrId : projectOrId.id
  if (run.isProjectBusy(id)) {
    const project = projects.value.find((p) => p.id === id)
    ui.toast(t('dashboard.standbyBusy'), 'warning', project?.name ?? id)
    return
  }
  startingId.value = id
  try {
    await run.start({ projectId: id, isTest: false, trigger: 'manual' })
    scope.value = 'running'
    await Promise.all([run.refresh(), loadStats(), refreshProjects()])
    ui.toast(t('dashboard.started'), 'running', projects.value.find((p) => p.id === id)?.name ?? '')
  } catch (error) {
    ui.toast(t('dashboard.startFailed'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    startingId.value = null
  }
}

/** 正在启动的项目名：整页加载遮罩的标题用（null = 遮罩不显示） */
const launchingName = computed(() => {
  if (!startingId.value) return null
  return projects.value.find((project) => project.id === startingId.value)?.name ?? ''
})

// 运行开始/结束会改变 lastRunAt / nextRunAt 与卡片归属，实例数组一变就刷新项目列表。
// 深度 watching：数量不变的状态翻转（暂停/继续、停一个同时定时起一个）同样改变
// 「实例占用 vs 待命」的归属，只盯 length 会漏掉这些项目行刷新。
watch(
  () => run.instances.map((item) => `${item.runId}:${item.status}`).join('|'),
  () => void refreshProjects()
)

/* ---------------- 实例管理面板 ---------------- */

const controlOpen = ref(false)
const applying = ref(false)
/** 逐个启动的进度：启动类动作严格串行，条上实时显示轮到谁了 */
const progress = reactive({ done: 0, total: 0, current: '' })
/** 两个启动动作之间的间隔：给系统留出消化时间，绝不同时点燃一堆实例抢内存 CPU */
const START_STAGGER_MS = 800
/** 项目行期望状态：true = 运行（活动实例继续跑 / 排期保持点亮），false = 停止 */
const desiredInstance = reactive<Record<string, boolean>>({})
/** 待命项目行期望状态：true = 启动新一轮正式运行 */
const desiredProject = reactive<Record<string, boolean>>({})

/** 实例行 = 仍可控制的正式实例（运行/排队/暂停） */
const controlInstances = computed(() =>
  formalInstances.value.filter(
    (instance) =>
      instance.status === 'running' || instance.status === 'queued' || instance.status === 'paused'
  )
)

/** 待命项目行 = 已发布且此刻没有实例占用的项目（启动 = 发起新一轮正式运行） */
const controlProjects = computed(() =>
  projects.value.filter((project) => project.status === 'published' && !run.isProjectBusy(project.id))
)

/**
 * 排期启用的项目也属于「运行」状态：它会按 cron 自动触发，用户口径里这就是运行中的实例。
 * 单列出来（不与「待命」行混合）：开关默认开 = 保持自动运行；关掉 = 停止排期（回待命）。
 */
const scheduledControlRows = computed(() =>
  controlProjects.value.filter((project) => isProjectScheduled(project))
)

/** 纯待命项目（排期未启用 / 配置尚不构成可调度条件）：开关默认关，打开 = 应用时启动一轮 */
const standbyControlRows = computed(() =>
  controlProjects.value.filter((project) => !isProjectScheduled(project))
)

function openControl(): void {
  for (const key of Object.keys(desiredInstance)) delete desiredInstance[key]
  for (const key of Object.keys(desiredProject)) delete desiredProject[key]
  // 打开即拉最新数据：实例投影按采样节拍广播、项目台账只在挂载/激活/应用收口刷新，
  // 直接开窗会列出打开瞬间的陈旧行（跨页面改过发布/排期后尤其明显）
  void run.refresh()
  void refreshProjects()
  controlOpen.value = true
}

/** 「全部开启」= 实例全部继续运行 + 待命项目全部排队启动；「全部停止」= 全部关闭 */
function setAllDesired(value: boolean): void {
  for (const instance of controlInstances.value) desiredInstance[instance.runId] = value
  for (const project of controlProjects.value) desiredProject[project.id] = value
}function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms))
}

/** 应用期间不允许关掉弹窗（ESC/遮罩/取消都要挡住），执行完统一收口 */
function closeControl(): void {
  if (!applying.value) controlOpen.value = false
}

/**
 * 应用选择：先停后启。
 *  1. 被关闭的实例逐个停止（主进程返回已结束 = 静默跳过，不算失败）；
 *  2. 排期项目行：开关关 = 停止当前实例 + 熄灭排期（回发布待命）；
 *     开关开 = 确保排期点亮（已在跑的实例不动，保持自动运行）；
 *  3. 启动类动作（继续暂停的实例 → 启动待命项目）严格串行、逐个点火，
 *     每个之间留出间隔，弹窗里用进度条实时反馈进度。
 * 执行前对实例/项目列表做快照：停止与启动会实时改变两个 computed，
 * 迭代实时数组会漏项，快照保证「用户点应用那一刻看到什么就执行什么」。
 * 单个失败不阻断其它项，最后统一汇报。
 */
async function applyControl(): Promise<void> {
  applying.value = true
  progress.done = 0
  progress.total = 0
  progress.current = ''
  let failed = 0
  try {
    const instanceSnapshot = [...controlInstances.value]
    const projectSnapshot = [...controlProjects.value]
    const scheduledSnapshot = [...scheduledControlRows.value]

    // 第一段：停止被关闭的实例（先停后启，给启动腾资源）
    for (const instance of instanceSnapshot) {
      if (desiredInstance[instance.runId] ?? true) continue
      try {
        await run.stop(instance.runId)
      } catch {
        failed += 1
      }
    }

    // 第二段：排期项目行——关 = 停止排期（项目回待命）；开 = 保持/点亮排期。
    // 排期熄灭入口收敛到 armSchedule(false)：它内部会 syncProject 清掉 nextRunAt，
    // 调度器不会再触发；当前正跑的实例也一并停掉（用户语义「停止」= 完全停下）。
    for (const project of scheduledSnapshot) {
      const keep = desiredProject[project.id] ?? true
      try {
        if (!keep) {
          const running = run.instances.find(
            (item) => item.projectId === project.id && !item.isTest &&
              (item.status === 'running' || item.status === 'queued' || item.status === 'paused')
          )
          if (running) await run.stop(running.runId)
          await api.project.armSchedule(project.id, false)
        }
        // keep = true 且排期已点亮：什么都不做（保持自动运行）
      } catch {
        failed += 1
      }
    }

    // 第三段：逐个启动——先继续暂停的实例，再启动待命项目，绝不并发点火
    const resumes = instanceSnapshot.filter(
      (instance) => instance.status === 'paused' && (desiredInstance[instance.runId] ?? true)
    )
    const starts = projectSnapshot.filter(
      (project) => desiredProject[project.id] && !isProjectScheduled(project)
    )
    const launches: Array<{ name: string; execute: () => Promise<void> }> = [
      ...resumes.map((instance) => ({
        name: instance.projectName || instance.workflowName || instance.runId,
        execute: async () => {
          // 返回 ok:false = 实例已被其它入口结束/恢复，静默跳过不算失败
          await run.resume(instance.runId)
        }
      })),
      ...starts.map((project) => ({
        name: project.name,
        execute: async () => {
          // 逐个轮到它时再查一次实时状态：弹窗开着期间项目可能已被定时器或其它入口拉起
          if (run.isProjectBusy(project.id)) return
          await run.start({ projectId: project.id, isTest: false, trigger: 'manual' })
        }
      }))
    ]
    progress.total = launches.length
    for (const [index, launch] of launches.entries()) {
      progress.current = launch.name
      try {
        await launch.execute()
      } catch {
        failed += 1
      }
      progress.done += 1
      if (index < launches.length - 1) await sleep(START_STAGGER_MS)
    }

    await Promise.all([run.refresh(), loadStats(), refreshProjects()])
    controlOpen.value = false
    if (failed) ui.toast(t('dashboard.controlFailed', { count: failed }), 'danger')
    else ui.toast(t('dashboard.controlApplied'), 'success')
  } finally {
    applying.value = false
    progress.total = 0
    progress.current = ''
  }
}

/**
 * 顶部状态灯：一眼看出「引擎现在有没有在正常干活」。
 * 灰 = 没有运行中的实例；绿 = 有实例且资源指标正常；红 = 有实例超配额 / 触及全局内存水位。
 */
/**
 * 「此刻有没有在推进」。
 *
 * 只看实例数组不够：实例是按采样节拍广播的，几百毫秒的短运行里，
 * 往往实例还没广播出来、run:start 已经到了 —— 这段时间用事件流补（pendingCount），
 * 否则状态灯会从「未运行」直接跳到「已完成」，看不到「运行中」。
 */
const runningSignal = computed(() => runningNow.value.length > 0 || run.pendingCount > 0)

const health = computed<{
  state: 'idle' | 'ok' | 'paused' | 'error'
  tone: 'neutral' | 'success' | 'warning' | 'danger'
  dot: 'idle' | 'success' | 'paused' | 'failed'
}>(() => {
  // 既没有实例、没有常驻卡片、也没有正在启动的运行 → 未运行
  if (!formalInstances.value.length && !formalFinished.value.length && !run.pendingCount) {
    return { state: 'idle', tone: 'neutral', dot: 'idle' }
  }
  const abnormal = formalInstances.value.some(
    (item) => item.status === 'failed' || item.overQuota || item.memoryWarned
  )
  if (abnormal) return { state: 'error', tone: 'danger', dot: 'failed' }
  // 有运行在推进（含刚启动、实例还没广播出来的那几百毫秒）→ 运行中
  if (runningSignal.value) return { state: 'ok', tone: 'success', dot: 'success' }
  // 没在推进、但只剩暂停实例 → 已暂停
  if (pausedInstances.value.length) return { state: 'paused', tone: 'warning', dot: 'paused' }
  /**
   * 剩下的情况 = 墙上有成功后常驻的卡片。
   * 这些实例按定义仍然「在运行实例里」，所以面板状态是「运行中」，
   * 单张卡片自己显示「成功」——两者不冲突，不能因为跑完一轮就把整体报成「已完成」。
   */
  return { state: 'ok', tone: 'success', dot: 'success' }
})

async function loadStats(): Promise<void> {
  stats.value = await api.app.stats()
}

/**
 * 手动刷新：一次把「实例投影 + 项目台账 + 统计」全部拉最新。
 *
 * 只刷 stats 是不够的 —— 卡片墙的归属（运行中 / 排期 / 待命）由实例与项目两路数据
 * 共同决定，跨页面改过发布或排期后只刷统计，卡片仍然停在旧状态（「刷新了也没用」）。
 */
const refreshing = ref(false)

async function refreshAll(): Promise<void> {
  if (refreshing.value) return
  refreshing.value = true
  try {
    await Promise.all([run.refresh(), loadStats(), refreshProjects()])
  } catch (error) {
    ui.toast(
      t('dashboard.refreshFailed'),
      'danger',
      error instanceof Error ? error.message : String(error)
    )
  } finally {
    refreshing.value = false
  }
}

async function bootstrap(): Promise<void> {
  await Promise.all([run.refresh(), log.refresh(), loadStats(), refreshProjects()])
}

onMounted(() => void bootstrap())
/**
 * KeepAlive 缓存页面再进入时不触发 onMounted：每次激活都重拉项目与实例。
 *
 * 不用「新鲜度门」：卡片归属（运行中 / 排期 / 待命）由实例与项目两路数据决定，
 * 跨页面发布或改排期后立刻切回来，陈旧快照会显示成另一个状态 —— 正是
 * 「两个面板状态没对齐」的来源。project:list / run:instances 都是本地廉价读，
 * 每次激活重拉的代价远小于显示错误状态。
 */
let firstActivation = true
onActivated(() => {
  // 首次挂载后紧跟的激活与 onMounted 重复，跳过这一次
  if (firstActivation) {
    firstActivation = false
    return
  }
  void bootstrap()
})

async function stop(runId: string): Promise<void> {
  const ok = await run.stop(runId)
  // 主进程里没有这条运行（残留卡片）：明确告知「已结束」，而不是假报停止成功
  ui.toast(t(ok ? 'dashboard.stopRequested' : 'dashboard.alreadyFinished'), 'neutral')
  await loadStats()
}

async function pause(runId: string): Promise<void> {
  await run.pause(runId)
}

async function resume(runId: string): Promise<void> {
  await run.resume(runId)
}

/** 人工介入响应（manual.confirm 挂起点的确认 / 拒绝） */
async function respond(
  runId: string,
  payload: { nodeKey: string; action: 'confirm' | 'reject'; note?: string }
): Promise<void> {
  try {
    await run.respond(runId, payload)
    ui.toast(payload.action === 'confirm' ? t('dashboard.manualConfirmed') : t('dashboard.manualRejected'), 'success')
  } catch (error) {
    ui.toast(t('dashboard.manualRespondFailed'), 'danger', error instanceof Error ? error.message : String(error))
  }
}

const STATUS_TONE: Record<string, 'running' | 'success' | 'warning' | 'danger' | 'neutral'> = {
  running: 'running',
  paused: 'warning',
  queued: 'neutral',
  success: 'success',
  failed: 'danger',
  stopped: 'neutral'
}

const STATUS_LABEL = computed<Record<string, string>>(() => ({
  running: t('dashboard.status.running'),
  paused: t('dashboard.status.paused'),
  queued: t('dashboard.status.queued'),
  success: t('dashboard.status.success'),
  failed: t('dashboard.status.failed'),
  stopped: t('dashboard.status.stopped')
}))
</script>

<template>
  <div class="relative flex flex-1 min-h-0 flex-col">
    <!-- 应用锁：批量启动进行中模糊整页并挡掉所有指针事件（ESC/点按全部无效）；
         进度反馈由保持在上层的实例管理弹窗承担 -->
    <div v-if="applying" class="absolute inset-0 z-40 bg-[var(--surface-scrim)] backdrop-blur-[2px]"
      role="status" aria-live="polite" @click.stop @mousedown.stop @mouseup.stop @keydown.stop
      @contextmenu.stop @wheel.stop @touchstart.stop @touchmove.stop />
    <!-- 单实例启动锁：立即运行受理期间整页模糊 + 挡指针，中央 spinner + 项目名；
         启动应答返回（成功或失败）即消失，覆盖层不拦截实例管理按钮入口 -->
    <UiLoading v-if="startingId" overlay>
      {{ t('dashboard.launchOverlayTitle') }}<template v-if="launchingName"> · {{ launchingName }}</template>
      <template #hint>{{ t('dashboard.launchOverlayHint') }}</template>
    </UiLoading>
    <ContextBar :title="t('dashboard.title')">
      <!-- 状态灯：灰/绿/红三态，随运行实例与资源告警实时变化 -->
      <template #status>
        <UiBadge :tone="health.tone" size="sm" class="health-badge">
          <UiStatusDot :status="health.dot" :size="6" />
          {{ t(`dashboard.health.${health.state}`) }}
        </UiBadge>
      </template>
      <div class="flex items-center">
        <UiSegmented v-model="scope" size="sm" :items="[
          { value: 'running', label: t('dashboard.scopeRunning'), count: activeInstances.length + scheduledProjects.length },
          { value: 'recent', label: t('dashboard.scopeRecent') }
        ]" />
      </div>
      <template #actions>
        <UiIconButton icon="refresh" :icon-class="refreshing ? 'animate-spin' : undefined"
          :disabled="refreshing" :title="t('dashboard.refresh')" @click="refreshAll" />
        <!-- 实例管理：展开面板，逐项暂停或启动仍可控制的实例 -->
        <!-- 主 CTA 用金属发光按钮（UiLaunchButton 的 pill 形态） -->
        <!-- <UiButton variant="secondary" size="sm" icon="box" @click="router.push('/workspace')">
          <span class="text-[12px]">{{ t('dashboard.workspace') }}</span>
        </UiButton> -->
         <UiLaunchButton shape="pill" size="md" :label="t('dashboard.control')" :loading="applying" @click="openControl">
          <template #icon><UiIcon name="box" /></template>
        </UiLaunchButton>
      </template>
    </ContextBar>

    <div class="flex-1 min-h-0 px-[var(--pad-page)] pb-[28px] pt-[var(--pad-page)] scroll-area">

      <!-- 首启引导：空工作区时给 3 步上手路径（建流程 → 试运行 → 开定时） -->
      <section v-if="brandNew && scope === 'running'"
        class="mb-[24px] border border-hairline rounded-[var(--r-card)] bg-surface px-[22px] py-[20px]">
        <h2 class="mb-[4px] text-[16px] font-600 text-1">{{ t('dashboard.welcome.title') }}</h2>
        <p class="mb-[16px] text-[12px] text-3">{{ t('dashboard.welcome.subtitle') }}</p>
        <div class="grid gap-[var(--pad-panel-md)] grid-cols-[repeat(auto-fit,minmax(220px,1fr))]">
          <div class="flex flex-col gap-[8px] border border-hairline rounded-[var(--r-card)] bg-subtle p-[var(--pad-row)]">
            <span class="inline-flex h-[22px] w-[22px] items-center justify-center rounded-full bg-[var(--surface-inverse)] text-[11px] font-700 text-[var(--text-inverse)]">1</span>
            <span class="text-[13px] font-600 text-1">{{ t('dashboard.welcome.step1Title') }}</span>
            <p class="mb-0 mt-0 text-[11px] leading-[1.6] text-3">{{ t('dashboard.welcome.step1Desc') }}</p>
            <UiButton variant="primary" size="sm" icon="sparkles" class="mt-auto self-start"
              @click="router.push('/chat')">
              {{ t('dashboard.welcome.step1Action') }}
            </UiButton>
          </div>
          <div class="flex flex-col gap-[8px] border border-hairline rounded-[var(--r-card)] bg-subtle p-[var(--pad-row)]">
            <span class="inline-flex h-[22px] w-[22px] items-center justify-center rounded-full bg-subtle text-[11px] font-700 text-2">2</span>
            <span class="text-[13px] font-600 text-1">{{ t('dashboard.welcome.step2Title') }}</span>
            <p class="mb-0 mt-0 text-[11px] leading-[1.6] text-3">{{ t('dashboard.welcome.step2Desc') }}</p>
            <span class="mt-auto text-[11px] text-3">{{ t('dashboard.welcome.step2Auto') }}</span>
          </div>
          <div class="flex flex-col gap-[8px] border border-hairline rounded-[var(--r-card)] bg-subtle p-[var(--pad-row)]">
            <span class="inline-flex h-[22px] w-[22px] items-center justify-center rounded-full bg-subtle text-[11px] font-700 text-2">3</span>
            <span class="text-[13px] font-600 text-1">{{ t('dashboard.welcome.step3Title') }}</span>
            <p class="mb-0 mt-0 text-[11px] leading-[1.6] text-3">{{ t('dashboard.welcome.step3Desc') }}</p>
            <UiButton variant="secondary" size="sm" icon="th-large" class="mt-auto self-start"
              @click="router.push('/workspace')">
              {{ t('dashboard.welcome.step3Action') }}
            </UiButton>
          </div>
        </div>
      </section>

      <!-- 运行实例：运行中 + 成功后常驻的卡片 -->
      <section v-if="scope === 'running'">
        <header class="mb-[var(--pad-panel-sm)] flex items-center gap-[8px]">
          <h2 class="text-[16px] font-600 text-1">{{ t('dashboard.runningInstances') }}</h2>
          <span class="font-[var(--font-mono)] text-[11px] text-3">{{ activeInstances.length + scheduledProjects.length }}</span>
          <span v-if="formalFinished.length" class="text-[11px] text-3">
            {{ t('dashboard.finishedNote', { count: formalFinished.length }) }}
          </span>
        </header>

        <!-- 统一卡片墙：运行实例卡与排期卡同一张 RunCard，只是状态徽标与信息行不同；
             两种卡都有停止按钮（实例 = 停止运行，排期 = 停止排期回落待命区） -->
        <div v-if="activeInstances.length || scheduledProjects.length"
          class="grid gap-[var(--pad-panel-md)] grid-cols-[repeat(auto-fill,minmax(280px,1fr))]">
          <template v-for="row in unifiedCards" :key="row.key">
            <RunCard
              v-if="row.instance" :instance="row.instance"
              @pause="pause(row.instance.runId)" @resume="resume(row.instance.runId)"
              @stop="stop(row.instance.runId)" @respond="respond(row.instance.runId, $event)"
              @run-now="row.instance.projectId && runProject(row.instance.projectId)"
              @ai-fix="router.push({ path: '/chat', query: { aiFixRun: row.instance.runId } })"
              @logs="router.push({ path: '/logs', query: { runId: row.instance.runId } })"
            />
            <RunCard
              v-else-if="row.project" :schedule="row.project"
              @run-now="runProject(row.project)"
              @stop="stopSchedule(row.project)"
              @logs="router.push({ path: '/logs', query: {} })"
            />
          </template>
        </div>

        <UiEmpty v-else-if="!publishedRows.length" icon="wave-pulse" :title="t('dashboard.emptyRunningTitle')"
          :description="t('dashboard.emptyRunningDesc')">
          <div class="flex flex-col items-center gap-[var(--pad-panel-sm)]">
            <UiButton variant="primary" icon="sparkles" @click="router.push('/chat')">
              {{ t('dashboard.aiBuildAction') }}
            </UiButton>
            <UiButton variant="ghost" size="sm" icon="plus" @click="router.push('/workspace')">
              {{ t('dashboard.newWorkflow') }}
            </UiButton>
            <p class="max-w-[320px] text-center text-[11px] text-3">{{ t('dashboard.aiBuildDesc') }}</p>
          </div>
        </UiEmpty>
        <div v-else class="rounded-[var(--r-card)] border border-transparent bg-subtle">
          <UiEmpty compact icon="wave-pulse" :title="t('dashboard.emptyRunningTitle')"
            :description="t('dashboard.emptyPublishedHint')" />
        </div>
      </section>

      <!-- 发布的实例：运行 tab 常驻展示；没有已发布项目时空状态，不整块消失 -->
      <section v-if="scope === 'running'" class="mt-[20px]">
        <header class="mb-[var(--pad-panel-sm)] flex items-center gap-[8px]">
          <h2 class="text-[16px] font-600 text-1">{{ t('dashboard.publishedProjects') }}</h2>
          <span class="font-[var(--font-mono)] text-[11px] text-3">{{ publishedRows.length }}</span>
        </header>

        <div v-if="publishedRows.length" class="overflow-hidden border border-hairline rounded-[var(--r-card)] bg-surface">
          <div v-for="row in publishedRows" :key="row.project.id"
            class="grid grid-cols-[minmax(0,1fr)_210px_150px_92px] items-center gap-[var(--pad-panel-md)] h-[44px] border-b px-[var(--pad-row)] text-[12px] transition-colors duration-[var(--t-fast)] [border-bottom-color:var(--border-subtle)] last:border-b-0 hover:bg-subtle">
            <div class="flex min-w-0 items-center gap-[8px]">
              <UiStatusDot :status="row.instance ? 'paused' : 'idle'" :size="6" />
              <span class="overflow-hidden text-ellipsis whitespace-nowrap text-1">{{ row.project.name }}</span>
              <UiBadge v-if="row.instance" tone="warning" size="sm">{{ t('common.projectState.paused') }}</UiBadge>
              <UiBadge v-else tone="neutral" size="sm">{{ t('common.projectState.standby') }}</UiBadge>
            </div>

            <span class="overflow-hidden text-ellipsis whitespace-nowrap font-[var(--font-mono)] text-[11px] text-2">
              {{ row.instance
                ? t('dashboard.cardElapsed', { time: formatDuration(row.instance.elapsedMs) })
                : scheduleText(row.project) }}
            </span>

            <span class="overflow-hidden text-ellipsis whitespace-nowrap font-[var(--font-mono)] text-[11px] text-3">
              {{ row.project.lastRunAt ? formatRelative(row.project.lastRunAt) : t('dashboard.standbyNeverRun') }}
            </span>

            <div class="flex items-center justify-end gap-[2px]">
              <UiIconButton v-if="row.instance" icon="play" size="md" :title="t('dashboard.resume')"
                @click="resume(row.instance.runId)" />
              <UiIconButton v-else :icon="startingId === row.project.id ? 'spinner' : 'play'" size="md"
                :icon-class="startingId === row.project.id ? 'animate-spin' : undefined"
                :disabled="startingId === row.project.id || applying || run.isProjectBusy(row.project.id)"
                :title="startingId === row.project.id || run.isProjectBusy(row.project.id)
                  ? t('dashboard.standbyBusy')
                  : t('dashboard.standbyRunNow')" @click="runProject(row.project)" />
              <UiIconButton icon="align-left" size="md" :title="t('dashboard.viewLogs')"
                @click="router.push({ path: '/logs', query: row.instance ? { runId: row.instance.runId } : {} })" />
              <UiIconButton v-if="row.instance && row.instance.status === 'failed'" icon="sparkles" size="md"
                :title="t('dashboard.aiFix')"
                @click="router.push({ path: '/chat', query: { aiFixRun: row.instance.runId } })" />
            </div>
          </div>
        </div>

        <UiEmpty v-else compact icon="grid-2" :title="t('dashboard.emptyPublishedTitle')"
          :description="t('dashboard.emptyPublishedDesc')" />
      </section>

      <!-- 最近运行：只在「最近运行」tab 展示（不能挂在前一个 v-if 上，否则运行 tab 没有已发布项目时会串页） -->
      <section v-if="scope === 'recent'" class="mt-[24px]">
        <header class="mb-[var(--pad-panel-sm)] flex items-center gap-[8px]">
          <h2 class="text-[16px] font-600 text-1">{{ t('dashboard.recentRuns') }}</h2>
          <span class="font-[var(--font-mono)] text-[11px] text-3">{{ t('dashboard.sortHint') }}</span>
        </header>

        <!-- 用 PrimeVue DataTable 承载：列头、行 hover、空态都由组件负责 -->
        <DataTable :value="recent" size="small" scrollable row-hover table-style="min-width: 40rem" class="overflow-hidden 
          [&_.p-datatable-header-cell]:!py-[8px] [&_.p-datatable-header-cell]:!text-left
          [&_.p-datatable-header-cell]:!text-[11px]
          [&_.p-datatable-column-title]:!text-[11px] [&_.p-datatable-column-title]:!font-700
          [&_.p-datatable-column-title]:!leading-none
          [&_.p-datatable-header-cell]:!text-[var(--text-secondary)]
          [&_.p-datatable-tbody>tr]:cursor-pointer
          [&_.p-datatable-tbody>tr>td]:!border-b [&_.p-datatable-tbody>tr>td]:!border-hairline
          [&_.p-datatable-tbody>tr>td]:!px-[var(--pad-row)] [&_.p-datatable-tbody>tr>td]:!py-[9px]
          [&_.p-datatable-tbody>tr>td]:!text-[12px]" @row-click="openRecord">
          <Column :header="t('logs.table.status')" style="width: 96px">
            <template #body="{ data }">
              <UiBadge :tone="STATUS_TONE[data.status] ?? 'neutral'" size="sm">
                {{ STATUS_LABEL[data.status] ?? data.status }}
              </UiBadge>
            </template>
          </Column>
          <Column :header="t('logs.table.name')">
            <template #body="{ data }">
              <div class="flex min-w-0 items-center gap-[var(--pad-chip)]">
                <span class="overflow-hidden text-ellipsis whitespace-nowrap text-1">
                  {{ data.projectName ?? data.workflowName ?? '—' }}
                </span>
                <span
                  v-if="data.projectName && data.workflowName"
                  class="overflow-hidden text-ellipsis whitespace-nowrap text-[11px] text-3"
                >· {{ data.workflowName }}</span>
                <UiBadge v-if="data.isTest" tone="neutral" size="sm" :title="t('dashboard.testRunHint')">{{ t('dashboard.testRun') }}</UiBadge>
              </div>
            </template>
          </Column>

          <Column :header="t('logs.table.trigger')" style="width: 110px">
            <template #body="{ data }">
              <UiChip size="sm" variant="plain">{{ t(`logs.triggers.${data.trigger}`) }}</UiChip>
            </template>
          </Column>

          <Column :header="t('logs.table.started')" style="width: 120px">
            <template #body="{ data }">
              <span class="whitespace-nowrap font-[var(--font-mono)] text-[11px] text-3">
                {{ formatRelative(data.startedAt) }}
              </span>
            </template>
          </Column>

          <Column :header="t('logs.table.duration')" style="width: 90px">
            <template #body="{ data }">
              <span class="whitespace-nowrap font-[var(--font-mono)] text-[11px] text-3">
                {{ formatDuration(data.durationMs) }}
              </span>
            </template>
          </Column>

          <!-- 失败行的 AI 修复快捷入口：跳聊天页带 runId 自动分析 -->
          <Column style="width: 64px">
            <template #body="{ data }">
              <UiIconButton v-if="data.status === 'failed'" icon="sparkles" size="md"
                :title="t('dashboard.aiFix')"
                @click.stop="router.push({ path: '/chat', query: { aiFixRun: data.id } })" />
            </template>
          </Column>

          <template #empty>
            <UiEmpty compact icon="align-left" :title="t('dashboard.emptyRecentTitle')"
              :description="t('dashboard.emptyRecentDesc')" />
          </template>
        </DataTable>
      </section>
    </div>

    <!-- 实例管理：实例行用开关决定「继续运行 / 停止」，待命项目行决定「启动 / 不动」；
         应用时先停后启，启动类动作逐个点火，弹窗内进度条实时反馈 -->
    <UiDialog
      :open="controlOpen"
      :title="t('dashboard.controlTitle')"
      :description="t('dashboard.controlDesc')"
      :width="640"
      :close-on-scrim="!applying"
      @close="closeControl"
    >
      <template v-if="controlInstances.length || controlProjects.length">
        <div class="flex flex-col gap-[var(--pad-chip)]">
          <div class="flex items-center gap-[var(--pad-chip)]">
            <span class="text-[11px] text-3">{{ t('dashboard.controlHint') }}</span>
            <span class="flex-1" />
            <UiButton variant="ghost" size="x-sm" :disabled="applying" @click="setAllDesired(true)">
              {{ t('dashboard.controlAllRun') }}
            </UiButton>
            <UiButton variant="ghost" size="x-sm" :disabled="applying" @click="setAllDesired(false)">
              {{ t('dashboard.controlAllStop') }}
            </UiButton>
          </div>

          <div class="flex max-h-[420px] flex-col gap-[var(--pad-chip)] overflow-y-auto scroll-area">
            <!-- 实例行：运行/排队/暂停的正式实例 -->
            <div
              v-for="row in controlInstances"
              :key="row.runId"
              class="flex items-center justify-between gap-[var(--pad-panel-md)] border border-hairline rounded-[var(--r-card)] px-[var(--pad-panel-md)] py-[9px]"
            >
              <div class="flex min-w-0 items-center gap-[8px]">
                <UiStatusDot :status="row.status" :size="6" />
                <span class="overflow-hidden text-ellipsis whitespace-nowrap text-[12.5px] font-500 text-1">
                  {{ row.projectName || row.workflowName }}
                </span>
                <UiBadge :tone="STATUS_TONE[row.status] ?? 'neutral'" size="sm">
                  {{ STATUS_LABEL[row.status] ?? row.status }}
                </UiBadge>
                <span class="shrink-0 whitespace-nowrap font-[var(--font-mono)] text-[11px] text-3">
                  {{ t('dashboard.cardElapsed', { time: formatDuration(row.elapsedMs) }) }}
                </span>
              </div>

              <div class="flex flex-none items-center gap-[8px]">
                <span class="whitespace-nowrap text-[11px] text-3">
                  {{ desiredInstance[row.runId] ?? true ? t('dashboard.controlRun') : t('dashboard.controlStop') }}
                </span>
                <UiToggle
                  :model-value="desiredInstance[row.runId] ?? true"
                  :disabled="applying"
                  :label="t('dashboard.controlInstanceToggle')"
                  @update:model-value="desiredInstance[row.runId] = $event"
                />
              </div>
            </div>

            <!-- 排期项目行：排期启用 = 「运行」状态（按 cron 自动触发），开关默认开；
                 关掉 + 应用 = 停止实例并熄灭排期，项目回发布待命 -->
            <div
              v-for="project in scheduledControlRows"
              :key="project.id"
              class="flex items-center justify-between gap-[var(--pad-panel-md)] border border-hairline rounded-[var(--r-card)] px-[var(--pad-panel-md)] py-[9px]"
            >
              <div class="flex min-w-0 items-center gap-[8px]">
                <UiStatusDot status="success" :size="6" />
                <span class="overflow-hidden text-ellipsis whitespace-nowrap text-[12.5px] font-500 text-1">
                  {{ project.name }}
                </span>
                <UiBadge tone="success" size="sm">
                  <UiStatusDot status="success" :size="6" />
                  {{ t('common.projectState.scheduled') }}
                </UiBadge>
                <span class="shrink-0 whitespace-nowrap font-[var(--font-mono)] text-[11px] text-3">
                  {{ scheduleText(project) }}
                </span>
              </div>

              <div class="flex flex-none items-center gap-[8px]">
                <span class="whitespace-nowrap text-[11px] text-3">
                  {{ desiredProject[project.id] ?? true ? t('dashboard.controlRun') : t('dashboard.controlStop') }}
                </span>
                <UiToggle
                  :model-value="desiredProject[project.id] ?? true"
                  :disabled="applying"
                  :label="t('dashboard.controlInstanceToggle')"
                  @update:model-value="desiredProject[project.id] = $event"
                />
              </div>
            </div>

            <!-- 待命项目行：排期未启用且没有实例在跑，开关打开 = 应用时启动一轮 -->
            <div
              v-for="project in standbyControlRows"
              :key="project.id"
              class="flex items-center justify-between gap-[var(--pad-panel-md)] border border-hairline rounded-[var(--r-card)] px-[var(--pad-panel-md)] py-[9px]"
            >
              <div class="flex min-w-0 items-center gap-[8px]">
                <UiStatusDot status="idle" :size="6" />
                <span class="overflow-hidden text-ellipsis whitespace-nowrap text-[12.5px] font-500 text-1">
                  {{ project.name }}
                </span>
                <UiBadge tone="neutral" size="sm">{{ t('common.projectState.standby') }}</UiBadge>
                <span class="shrink-0 whitespace-nowrap font-[var(--font-mono)] text-[11px] text-3">
                  {{ scheduleText(project) }}
                </span>
              </div>

              <div class="flex flex-none items-center gap-[8px]">
                <span class="whitespace-nowrap text-[11px] text-3">
                  {{ desiredProject[project.id] ? t('dashboard.controlStartProject') : t('dashboard.controlSkip') }}
                </span>
                <UiToggle
                  :model-value="desiredProject[project.id] ?? false"
                  :disabled="applying"
                  :label="t('dashboard.controlStartProject')"
                  @update:model-value="desiredProject[project.id] = $event"
                />
              </div>
            </div>
          </div>

          <!-- 逐个启动进度：只在应用阶段出现；spinner + 进度条 + 当前启动对象 -->
          <div v-if="applying" class="flex flex-col gap-[2px] pt-[2px]">
            <div class="flex items-center gap-[8px]">
              <UiIcon name="spinner" class="animate-spin text-[16px] text-1" />
              <span class="text-[12px] font-500 text-1">{{ t('dashboard.controlLockTitle') }}</span>
            </div>
            <p class="m-0 text-[11px] leading-[1.5] text-3">{{ t('dashboard.controlLockHint') }}</p>
          </div>
          <div v-if="applying && progress.total > 0" class="flex flex-col gap-[5px] pt-[2px]">
            <UiMeter :value="progress.done" :max="progress.total" tone="running" />
            <div class="flex items-center justify-between gap-[8px] font-[var(--font-mono)] text-[11px] text-3">
              <span class="overflow-hidden text-ellipsis whitespace-nowrap">
                {{ t('dashboard.controlProgress', { done: progress.done, total: progress.total, name: progress.current }) }}
              </span>
              <span class="shrink-0 whitespace-nowrap">
                {{ t('dashboard.controlProgressCount', { done: progress.done, total: progress.total }) }}
              </span>
            </div>
          </div>
        </div>
      </template>

      <UiEmpty v-else compact icon="grid-2" :title="t('dashboard.controlEmpty')"
        :description="t('dashboard.controlEmptyDesc')" />

      <template #footer>
        <UiButton variant="secondary" :disabled="applying" @click="controlOpen = false">
          {{ t('common.cancel') }}
        </UiButton>
        <UiButton
          variant="primary"
          :loading="applying"
          :disabled="!controlInstances.length && !controlProjects.length"
          @click="applyControl"
        >
          {{ t('dashboard.controlApply') }}
        </UiButton>
      </template>
    </UiDialog>
  </div>
</template>
