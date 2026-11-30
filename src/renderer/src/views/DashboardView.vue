<script setup lang="ts">
/**
 * M1 运行面板 —— 「运行卡墙」。
 * 顶部 KPI 芯片 + 运行实例卡片网格 + 最近运行列表。
 */
import ContextBar from '@/components/shell/ContextBar.vue'
import { createFreshnessGate } from '@/lib/freshness'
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
import { useI18n } from 'vue-i18n'
import { useRunStore } from '@/stores/run'
import { useLogStore } from '@/stores/log'
import { useUiStore } from '@/stores/ui'
import { api } from '@/lib/api'
import DataTable from 'primevue/datatable'
import Column from 'primevue/column'
import { formatDuration, formatRelative, formatTime } from '@/lib/format'
import type { Project, RunInstance, RunRecord, WorkspaceStats } from '@shared/types'

const router = useRouter()
const run = useRunStore()
const log = useLogStore()
const ui = useUiStore()
const { t } = useI18n()

const stats = ref<WorkspaceStats | null>(null)
const scope = ref<'running' | 'recent'>('running')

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
 * 发布的实例：只列「上方没有卡片」的已发布项目。
 *
 * 判据用 activeInstances 而不是 runningNow：运行中的、以及成功后常驻的卡片
 * 都已经在墙上占位，同一项目就不该在下方再出现一行。
 * 暂停的发布项目不占墙（它被主动移回列表），所以仍会出现在这里，并带「继续」。
 */
const publishedRows = computed<PublishedRow[]>(() => {
  const pausedByProject = new Map<string, RunInstance>()
  for (const instance of pausedInstances.value) {
    if (instance.projectId) pausedByProject.set(instance.projectId, instance)
  }
  const taken = new Set(activeInstances.value.map((instance) => instance.projectId).filter(Boolean))
  return projects.value
    .filter((project) => project.status === 'published' && !taken.has(project.id))
    .map((project) => ({ project, instance: pausedByProject.get(project.id) ?? null }))
})

/** 下次计划时间只显示到分钟：一行放不下完整时间戳 */
function nextRunText(project: Project): string {
  return project.nextRunAt
    ? ` · ${t('dashboard.standbyNext', { time: formatTime(project.nextRunAt).slice(5, 16) })}`
    : ''
}

/** 立即运行：已发布项目按快照正式运行 */
async function runProject(project: Project): Promise<void> {
  // 实例广播前的启动空窗也由 store 兜住，防止连点产生同一项目的重复实例
  if (run.isProjectBusy(project.id)) {
    ui.toast(t('dashboard.standbyBusy'), 'warning', project.name)
    return
  }
  startingId.value = project.id
  try {
    await run.start({ projectId: project.id, isTest: false, trigger: 'manual' })
    scope.value = 'running'
    await Promise.all([run.refresh(), loadStats(), refreshProjects()])
    ui.toast(t('dashboard.started'), 'running', project.name)
  } catch (error) {
    ui.toast(t('dashboard.startFailed'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    startingId.value = null
  }
}

// 运行开始/结束会改变 lastRunAt / nextRunAt 与卡片归属，实例数组一变就刷新项目列表
watch(
  () => run.instances.length,
  () => void refreshProjects()
)

/* ---------------- 启动控制面板 ---------------- */

const controlOpen = ref(false)
const applying = ref(false)
/** 每一行的期望状态：'run' = 要让它在跑，'stop' = 要让它停 */
const desired = reactive<Record<string, 'run' | 'stop'>>({})

/** 一行 = 一个已发布项目 + 它当前活着的实例（没有则 null） */
const controlRows = computed(() => {
  const liveByProject = new Map<string, RunInstance>()
  for (const instance of run.instances) {
    if (instance.projectId) liveByProject.set(instance.projectId, instance)
  }
  return projects.value
    .filter((project) => project.status === 'published')
    .map((project) => ({ project, instance: liveByProject.get(project.id) ?? null }))
})

function openControl(): void {
  for (const key of Object.keys(desired)) delete desired[key]
  // 初始值取当前实况：正在跑的选「运行」，其余选「停止」
  for (const row of controlRows.value) {
    desired[row.project.id] = row.instance ? 'run' : 'stop'
  }
  controlOpen.value = true
}

function setAllDesired(value: 'run' | 'stop'): void {
  for (const row of controlRows.value) desired[row.project.id] = value
}

/**
 * 应用选择：只对「与当前状态不同」的行执行动作——正在跑又选了「运行」的不重启，
 * 已熄灭排期又选了「停止」的不做无意义调用。单行失败不阻断其它行，最后统一汇报。
 * 「停止」覆盖两种状态：有实例在跑 → 停止实例（主进程会顺带熄灭排期）；
 * 空闲待命 → 熄灭自动调度，否则 cron 到点项目又会自己跑起来，表现为「停止不生效」。
 */
async function applyControl(): Promise<void> {
  applying.value = true
  let failed = 0
  try {
    for (const row of controlRows.value) {
      const want = desired[row.project.id] ?? 'stop'
      const live = row.instance
      try {
        if (want === 'run' && !live && !run.isProjectBusy(row.project.id)) {
          await run.start({ projectId: row.project.id, isTest: false, trigger: 'manual' })
        } else if (want === 'stop' && live) {
          await run.stop(live.runId)
        } else if (want === 'stop' && !live && row.project.scheduleArmed === true) {
          await api.project.armSchedule(row.project.id, false)
        }
      } catch {
        failed += 1
      }
    }
    controlOpen.value = false
    await Promise.all([run.refresh(), loadStats(), refreshProjects()])
    if (failed) ui.toast(t('dashboard.controlFailed', { count: failed }), 'danger')
    else ui.toast(t('dashboard.controlApplied'), 'success')
  } finally {
    applying.value = false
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

async function bootstrap(): Promise<void> {
  await Promise.all([run.refresh(), log.refresh(), loadStats(), refreshProjects()])
}

onMounted(() => void bootstrap())
// KeepAlive 缓存页面再进入时不触发 onMounted：重拉项目与实例，避免看到过期的发布/运行台账。
// 3s 新鲜度门：快速来回切页不重拉（run/log 事件订阅已保持数据更新），仅兜底。
const activationFresh = createFreshnessGate()
onActivated(() => {
  if (activationFresh()) void bootstrap()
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
  <div class="flex flex-1 min-h-0 flex-col">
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
          { value: 'running', label: t('dashboard.scopeRunning'), count: activeInstances.length },
          { value: 'recent', label: t('dashboard.scopeRecent') }
        ]" />
      </div>
      <template #actions>
        <UiIconButton icon="refresh" :title="t('dashboard.refresh')" @click="loadStats()" />
        <!-- 启动控制：展开面板，逐项决定哪些实例运行、哪些停止 -->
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
    
      <!-- 运行实例：运行中 + 成功后常驻的卡片 -->
      <section v-if="scope === 'running'">
        <header class="mb-[10px] flex items-center gap-[8px]">
          <h2 class="text-[16px] font-600 text-1">{{ t('dashboard.runningInstances') }}</h2>
          <span class="font-[var(--font-mono)] text-[11px] text-3">{{ activeInstances.length }}</span>
          <span v-if="formalFinished.length" class="text-[11px] text-3">
            {{ t('dashboard.finishedNote', { count: formalFinished.length }) }}
          </span>
        </header>

        <div v-if="activeInstances.length" class="grid gap-[12px] grid-cols-[repeat(auto-fill,minmax(280px,1fr))]">
          <RunCard v-for="instance in activeInstances" :key="instance.runId" :instance="instance"
            @pause="pause(instance.runId)" @resume="resume(instance.runId)" @stop="stop(instance.runId)"
            @respond="respond(instance.runId, $event)"
            @logs="router.push({ path: '/logs', query: { runId: instance.runId } })" />
        </div>

        <UiEmpty v-else-if="!publishedRows.length" icon="wave-pulse" :title="t('dashboard.emptyRunningTitle')"
          :description="t('dashboard.emptyRunningDesc')">
          <UiButton variant="primary" icon="plus" @click="router.push('/workspace')">
            {{ t('dashboard.newWorkflow') }}
          </UiButton>
        </UiEmpty>
        <div v-else class="rounded-[var(--r-card)] border border-transparent bg-subtle">
          <UiEmpty compact icon="wave-pulse" :title="t('dashboard.emptyRunningTitle')"
            :description="t('dashboard.emptyPublishedHint')" />
        </div>
      </section>

      <!-- 发布的实例：运行 tab 常驻展示；没有已发布项目时空状态，不整块消失 -->
      <section v-if="scope === 'running'" class="mt-[20px]">
        <header class="mb-[10px] flex items-center gap-[8px]">
          <h2 class="text-[16px] font-600 text-1">{{ t('dashboard.publishedProjects') }}</h2>
          <span class="font-[var(--font-mono)] text-[11px] text-3">{{ publishedRows.length }}</span>
        </header>

        <div v-if="publishedRows.length" class="overflow-hidden border border-hairline rounded-[var(--r-card)] bg-surface">
          <div v-for="row in publishedRows" :key="row.project.id"
            class="grid grid-cols-[minmax(0,1fr)_210px_150px_92px] items-center gap-[12px] h-[44px] border-b px-[14px] text-[12px] transition-colors duration-[var(--t-fast)] [border-bottom-color:var(--border-subtle)] last:border-b-0 hover:bg-subtle">
            <div class="flex min-w-0 items-center gap-[8px]">
              <UiStatusDot :status="row.instance ? 'paused' : 'idle'" :size="6" />
              <span class="overflow-hidden text-ellipsis whitespace-nowrap text-1">{{ row.project.name }}</span>
              <UiBadge :tone="row.instance ? 'warning' : 'neutral'" size="sm">
                {{ row.instance ? t('dashboard.status.paused') : t('dashboard.standbyBadge') }}
              </UiBadge>
            </div>

            <span class="overflow-hidden text-ellipsis whitespace-nowrap font-[var(--font-mono)] text-[11px] text-2">
              {{
                row.instance
                  ? t('dashboard.cardElapsed', { time: formatDuration(row.instance.elapsedMs) })
                  : row.project.cronExpr
                    ? `${row.project.cronExpr}${nextRunText(row.project)}`
                    : t('dashboard.standbyManual')
              }}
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
            </div>
          </div>
        </div>

        <UiEmpty v-else compact icon="grid-2" :title="t('dashboard.emptyPublishedTitle')"
          :description="t('dashboard.emptyPublishedDesc')" />
      </section>

      <!-- 最近运行：只在「最近运行」tab 展示（不能挂在前一个 v-if 上，否则运行 tab 没有已发布项目时会串页） -->
      <section v-if="scope === 'recent'" class="mt-[24px]">
        <header class="mb-[10px] flex items-center gap-[8px]">
          <h2 class="text-[16px] font-600 text-1">{{ t('dashboard.recentRuns') }}</h2>
          <span class="font-[var(--font-mono)] text-[11px] text-3">{{ t('dashboard.sortHint') }}</span>
        </header>

        <!-- 用 PrimeVue DataTable 承载：列头、行 hover、空态都由组件负责 -->
        <DataTable :value="recent" size="small" scrollable row-hover table-style="min-width: 40rem" class="overflow-hidden 
          [&_.p-datatable-header-cell]:!py-[8px] [&_.p-datatable-header-cell]:!text-left
          [&_.p-datatable-header-cell]:!text-[9px]
          [&_.p-datatable-column-title]:!text-[11px] [&_.p-datatable-column-title]:!font-700
          [&_.p-datatable-column-title]:!leading-none
          [&_.p-datatable-header-cell]:!text-[var(--text-secondary)]
          [&_.p-datatable-tbody>tr]:cursor-pointer
          [&_.p-datatable-tbody>tr>td]:!border-b [&_.p-datatable-tbody>tr>td]:!border-hairline
          [&_.p-datatable-tbody>tr>td]:!px-[14px] [&_.p-datatable-tbody>tr>td]:!py-[9px]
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
              <div class="flex min-w-0 items-center gap-[6px]">
                <span class="overflow-hidden text-ellipsis whitespace-nowrap text-1">
                  {{ data.projectName ?? data.workflowName ?? '—' }}
                </span>
                <span
                  v-if="data.projectName && data.workflowName"
                  class="overflow-hidden text-ellipsis whitespace-nowrap text-[11px] text-3"
                >· {{ data.workflowName }}</span>
                <UiBadge v-if="data.isTest" tone="neutral" size="sm">{{ t('dashboard.testRun') }}</UiBadge>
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

          <template #empty>
            <UiEmpty compact icon="align-left" :title="t('dashboard.emptyRecentTitle')"
              :description="t('dashboard.emptyRecentDesc')" />
          </template>
        </DataTable>
      </section>
    </div>

    <!-- 启动控制：一行一个已发布项目，用分段开关决定「运行 / 停止」，点应用统一执行 -->
    <UiDialog
      :open="controlOpen"
      :title="t('dashboard.controlTitle')"
      :description="t('dashboard.controlDesc')"
      :width="640"
      @close="controlOpen = false"
    >
      <div v-if="controlRows.length" class="flex flex-col gap-[6px]">
        <div class="flex items-center gap-[6px]">
          <span class="text-[11px] text-3">{{ t('dashboard.controlHint') }}</span>
          <span class="flex-1" />
          <UiButton variant="ghost" size="x-sm" @click="setAllDesired('run')">
            {{ t('dashboard.controlAllRun') }}
          </UiButton>
          <UiButton variant="ghost" size="x-sm" @click="setAllDesired('stop')">
            {{ t('dashboard.controlAllStop') }}
          </UiButton>
        </div>

        <div class="flex max-h-[420px] flex-col gap-[6px] overflow-y-auto scroll-area">
          <div
            v-for="row in controlRows"
            :key="row.project.id"
            class="flex items-center justify-between gap-[12px] border border-hairline rounded-[var(--r-card)] px-[12px] py-[9px]"
          >
            <div class="flex min-w-0 items-center gap-[8px]">
              <UiStatusDot :status="row.instance ? 'running' : 'idle'" :size="6" />
              <span class="overflow-hidden text-ellipsis whitespace-nowrap text-[12.5px] font-500 text-1">
                {{ row.project.name }}
              </span>
              <UiBadge :tone="row.instance ? (STATUS_TONE[row.instance.status] ?? 'neutral') : 'neutral'" size="sm">
                {{ row.instance ? (STATUS_LABEL[row.instance.status] ?? row.instance.status) : t('dashboard.standbyBadge') }}
              </UiBadge>
            </div>

            <UiSegmented
              size="sm"
              :model-value="desired[row.project.id] ?? 'stop'"
              :items="[
                { value: 'run', label: t('dashboard.controlRun') },
                { value: 'stop', label: t('dashboard.controlStop') }
              ]"
              @update:model-value="desired[row.project.id] = $event as 'run' | 'stop'"
            />
          </div>
        </div>
      </div>

      <UiEmpty v-else compact icon="grid-2" :title="t('dashboard.controlEmpty')"
        :description="t('dashboard.controlEmptyDesc')" />

      <template #footer>
        <UiButton variant="secondary" :disabled="applying" @click="controlOpen = false">
          {{ t('common.cancel') }}
        </UiButton>
        <UiButton variant="primary" :loading="applying" :disabled="!controlRows.length" @click="applyControl">
          {{ t('dashboard.controlApply') }}
        </UiButton>
      </template>
    </UiDialog>
  </div>
</template>
