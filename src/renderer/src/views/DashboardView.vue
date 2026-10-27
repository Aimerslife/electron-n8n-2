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
import UiMeter from '@/ui/UiMeter.vue'
import UiEmpty from '@/ui/UiEmpty.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiSegmented from '@/ui/UiSegmented.vue'
import UiIcon from '@/ui/UiIcon.vue'
import UiStatusDot from '@/ui/UiStatusDot.vue'
import UiDialog from '@/ui/UiDialog.vue'
import { useI18n } from 'vue-i18n'
import { useRunStore } from '@/stores/run'
import { useLogStore } from '@/stores/log'
import { useSettingsStore } from '@/stores/settings'
import { useUiStore } from '@/stores/ui'
import { api } from '@/lib/api'
import { formatDuration, formatMemory, formatPercent, formatRelative, formatTime } from '@/lib/format'
import type {
  Project,
  ProjectStatus,
  RunInstance,
  RunStatus,
  TriggerType,
  WorkspaceStats
} from '@shared/types'

const router = useRouter()
const run = useRunStore()
const log = useLogStore()
const settings = useSettingsStore()
const ui = useUiStore()
const { t } = useI18n()

const stats = ref<WorkspaceStats | null>(null)
const scope = ref<'running' | 'recent'>('running')

/* ---------------- 启动运行（M1 卡片操作里的「开始」） ---------------- */

const startOpen = ref(false)
const projects = ref<Project[]>([])
const startingId = ref<string | null>(null)

/** 已发布项目按快照正式运行，其余按草稿测试运行 —— 避免在面板里造出一堆「无快照」的失败 */
function startMode(project: Project): { isTest: boolean; label: string } {
  return project.status === 'published'
    ? { isTest: false, label: t('dashboard.startAsFormal') }
    : { isTest: true, label: t('dashboard.startAsTest') }
}

const PROJECT_TONE: Record<ProjectStatus, 'neutral' | 'warning' | 'success'> = {
  draft: 'neutral',
  tested: 'warning',
  published: 'success'
}

const PROJECT_LABEL = computed<Record<ProjectStatus, string>>(() => ({
  draft: t('dashboard.projectDraft'),
  tested: t('dashboard.projectTested'),
  published: t('dashboard.projectPublished')
}))

async function refreshProjects(): Promise<void> {
  projects.value = await api.project.list()
  await refreshRunCounts()
}

/** 已发布项目的运行概况：卡片上的「运行 N 次」与列表里的「最近一次结果」共用 */
interface ProjectRunStat {
  count: number
  lastStatus: RunStatus | null
  lastAt: string | null
  lastRunId: string | null
  lastDurationMs: number
  lastTrigger: TriggerType
}

const runStats = ref<Record<string, ProjectRunStat>>({})

async function refreshRunCounts(): Promise<void> {
  const published = projects.value.filter((project) => project.status === 'published')
  const pairs = await Promise.all(
    published.map(async (project) => {
      try {
        // total 是筛选后的总条数；items[0] 是最新一条，用来看「最近一次成功/失败」
        const page = await api.log.list({ projectId: project.id, isTest: false, limit: 1 })
        const last = page.items[0]
        return [
          project.id,
          {
            count: page.total,
            lastStatus: (last?.status as RunStatus | undefined) ?? null,
            lastAt: last?.startedAt ?? null,
            lastRunId: last?.id ?? null,
            lastDurationMs: last?.durationMs ?? 0,
            lastTrigger: (last?.trigger as TriggerType | undefined) ?? 'manual'
          }
        ] as const
      } catch {
        return [
          project.id,
          {
            count: 0,
            lastStatus: null,
            lastAt: null,
            lastRunId: null,
            lastDurationMs: 0,
            lastTrigger: 'manual' as TriggerType
          }
        ] as const
      }
    })
  )
  runStats.value = Object.fromEntries(pairs)
  seedFinishedCards()
}

/**
 * 用数据库里的「最近一次成功运行」补种常驻卡片。
 *
 * 主进程只保留活跃实例，重启应用后内存里的终态卡片就没了；
 * 而「成功后常驻」应当是跨会话的状态，否则每次重启看起来又像没跑过。
 */
function seedFinishedCards(): void {
  for (const project of projects.value) {
    if (project.status !== 'published') continue
    if (run.instances.some((instance) => instance.projectId === project.id)) continue
    const stat = runStats.value[project.id]
    if (!stat || stat.lastStatus !== 'success' || !stat.lastAt) continue
    run.upsertFinished({
      runId: stat.lastRunId ?? `seed_${project.id}`,
      projectId: project.id,
      projectName: project.name,
      workflowId: null,
      workflowName: project.name,
      status: 'success',
      trigger: stat.lastTrigger,
      startedAt: stat.lastAt,
      elapsedMs: stat.lastDurationMs,
      currentNodeKey: null,
      currentNodeName: null,
      cronExpr: project.cronExpr,
      quota: null,
      metric: { cpu: 0, memoryMb: 0, browserCount: 0 },
      overQuota: false,
      memoryWarned: false
    })
  }
}

function projectOf(instance: RunInstance): Project | null {
  return projects.value.find((project) => project.id === instance.projectId) ?? null
}

async function openStart(): Promise<void> {
  await refreshProjects()
  startOpen.value = true
}

/** 真正在推进的实例：running / queued */
const runningNow = computed(() =>
  run.instances.filter((instance) => instance.status === 'running' || instance.status === 'queued')
)

const pausedInstances = computed(() => run.instances.filter((instance) => instance.status === 'paused'))

/**
 * 两个互斥状态：
 *  - 运行实例：正在跑（running/queued）的实例，**加上成功后常驻的终态卡片**；
 *  - 发布的实例：已发布但从未启动、被停止、或上次异常结束的项目（含暂停中的）。
 * 点运行 → 从列表挪到上方；成功后一直留在上方，只有停止 / 异常 / 再跑一次才会变化。
 */
const activeInstances = computed(() => {
  const live = runningNow.value
  const liveProjects = new Set(live.map((instance) => instance.projectId).filter(Boolean))
  /**
   * 暂停 = 回到下方「发布的实例」：即使该项目上一轮成功留下了常驻卡片，
   * 一旦被暂停也要让位给列表（列表里显示「已暂停」+「继续」），避免上下各一份。
   */
  const pausedProjects = new Set(
    pausedInstances.value.map((instance) => instance.projectId).filter(Boolean)
  )
  const cards = run.finished.filter(
    (instance) =>
      !(instance.projectId && (liveProjects.has(instance.projectId) || pausedProjects.has(instance.projectId)))
  )
  return [...live, ...cards]
})

/** 下次计划时间只显示到分钟：列表一行放不下完整时间戳 */
function nextRunText(project: Project): string {
  return project.nextRunAt ? ` · ${t('dashboard.standbyNext', { time: formatTime(project.nextRunAt).slice(5, 16) })}` : ''
}

interface PublishedCard {
  project: Project
  /** 该项目被暂停的实例；null 表示纯待命 */
  instance: RunInstance | null
}

/**
 * 发布的实例：所有已发布项目，除了正在运行的那些。
 * 暂停中的项目也在这里（带「已暂停」与「继续」），保证「暂停」不是让卡片消失。
 */
const publishedCards = computed<PublishedCard[]>(() => {
  const pausedByProject = new Map<string, RunInstance>()
  for (const instance of pausedInstances.value) {
    if (instance.projectId) pausedByProject.set(instance.projectId, instance)
  }
  // 上方已占位的项目（运行中或成功常驻）不再出现在列表里
  const takenIds = new Set(activeInstances.value.map((instance) => instance.projectId).filter(Boolean))
  return projects.value
    .filter((project) => project.status === 'published' && !takenIds.has(project.id))
    .map((project) => ({ project, instance: pausedByProject.get(project.id) ?? null }))
})

// 运行结束会改变 lastRunAt / nextRunAt，实例数组一变就顺手刷新一次项目列表
watch(
  () => run.instances.length,
  () => void refreshProjects()
)

async function startProject(project: Project): Promise<void> {
  startingId.value = project.id
  try {
    await run.start({
      projectId: project.id,
      isTest: startMode(project).isTest,
      trigger: 'manual'
    })
    startOpen.value = false
    scope.value = 'running'
    await Promise.all([run.refresh(), loadStats(), refreshProjects()])
    ui.toast(t('dashboard.started'), 'running', project.name)
  } catch (error) {
    ui.toast(t('dashboard.startFailed'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    startingId.value = null
  }
}

const recent = computed(() => log.items.slice(0, 8))

const memLimit = computed(() => settings.settings?.memoryLimitMb ?? 0)

/**
 * 顶部状态灯：一眼看出「引擎现在有没有在正常干活」。
 * 灰 = 没有实例；绿 = 正在推进且资源正常；黄 = 只剩暂停的实例（引擎此刻没在推进）；
 * 红 = 有实例超配额 / 触及全局内存水位。
 */
const health = computed<{
  state: 'idle' | 'ok' | 'paused' | 'error'
  tone: 'neutral' | 'success' | 'warning' | 'danger'
  dot: 'idle' | 'success' | 'paused' | 'failed'
}>(() => {
  if (!run.instances.length) return { state: 'idle', tone: 'neutral', dot: 'idle' }
  const abnormal = run.instances.some(
    (item) => item.status === 'failed' || item.overQuota || item.memoryWarned
  )
  if (abnormal) return { state: 'error', tone: 'danger', dot: 'failed' }
  // 只剩暂停实例时不能说「运行正常」：灯要反映引擎是否真的在推进
  if (!runningNow.value.length && pausedInstances.value.length) {
    return { state: 'paused', tone: 'warning', dot: 'paused' }
  }
  return { state: 'ok', tone: 'success', dot: 'success' }
})

async function loadStats(): Promise<void> {
  stats.value = await api.app.stats()
}

onMounted(async () => {
  await Promise.all([run.refresh(), log.refresh(), loadStats(), refreshProjects()])
})

async function stop(runId: string): Promise<void> {
  await run.stop(runId)
  ui.toast(t('dashboard.stopRequested'), 'neutral')
  await loadStats()
}

async function pause(runId: string): Promise<void> {
  await run.pause(runId)
}

async function resume(runId: string): Promise<void> {
  await run.resume(runId)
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
          { value: 'running', label: t('dashboard.scopeRunning'), count: run.instances.length },
          { value: 'recent', label: t('dashboard.scopeRecent') }
        ]" />
      </div>
      <template #actions>
        <UiIconButton icon="refresh" :title="t('dashboard.refresh')" @click="loadStats()" />
        <UiButton variant="primary" size="sm" icon="play" @click="openStart">
          <span class="text-[12px]">{{ t('dashboard.startRun') }}</span>
        </UiButton>
        <UiButton variant="secondary" size="sm" icon="box" @click="router.push('/workspace')">
          <span class="text-[12px]">{{ t('dashboard.workspace') }}</span>
        </UiButton>
      </template>
    </ContextBar>

    <div class="flex-1 min-h-0 px-[var(--pad-page)] pb-[28px] pt-[var(--pad-page)] scroll-area">
      <!-- KPI 芯片：数字用标题刻度，标签用 micro 刻度 -->
      <section class="grid gap-[var(--gutter-panel)] grid-cols-[repeat(auto-fit,minmax(200px,1fr))]">
        <div
          class="flex min-h-[92px] flex-col gap-[6px] border border-hairline rounded-[var(--r-card)] bg-surface p-[var(--pad-panel)]">
          <div class="flex items-start justify-between gap-[8px]">
            <span class="text-[12px] font-500 text-2">{{ t('dashboard.running') }}</span>
            <span
              class="flex h-[32px] w-[32px] flex-none items-center justify-center rounded-[var(--r-field)] bg-recessed text-[var(--icon-md)] text-body">
              <UiIcon name="wave-pulse" />
            </span>
          </div>
          <span class="mt-[4px] text-[24px] font-700 leading-[1.15] tabular text-1">{{ runningNow.length }}</span>
          <span class="mt-[2px] text-[11px] text-2">
            <UiBadge v-if="run.pausedCount" tone="warning" size="sm">
              {{ t('dashboard.paused', { count: run.pausedCount }) }}
            </UiBadge>
            <UiBadge v-else tone="success" size="sm">{{ t('dashboard.allGood') }}</UiBadge>
          </span>
        </div>
        <div
          class="flex min-h-[92px] flex-col gap-[6px] border border-hairline rounded-[var(--r-card)] bg-surface p-[var(--pad-panel)]">
          <div class="flex items-start justify-between gap-[8px]">
            <span class="text-[12px] font-500 text-2">{{ t('dashboard.todayRuns') }}</span>
            <span
              class="flex h-[32px] w-[32px] flex-none items-center justify-center rounded-[var(--r-field)] bg-recessed text-[var(--icon-md)] text-body">
              <UiIcon name="calendar" />
            </span>
          </div>
          <span class="mt-[4px] text-[24px] font-700 leading-[1.15] tabular text-1">{{ stats?.runCountToday ?? 0
            }}</span>
          <span class="mt-[2px] text-[11px] text-2">
            <UiBadge tone="neutral" size="sm">
              {{ t('dashboard.successRate', { rate: formatPercent(stats?.successRateToday ?? 0) }) }}
            </UiBadge>
          </span>
        </div>
        <div
          class="flex min-h-[92px] flex-col gap-[6px] border border-hairline rounded-[var(--r-card)] bg-surface p-[var(--pad-panel)]">
          <div class="flex items-start justify-between gap-[8px]">
            <span class="text-[12px] font-500 text-2">{{ t('dashboard.workflowsProjects') }}</span>
            <span
              class="flex h-[32px] w-[32px] flex-none items-center justify-center rounded-[var(--r-field)] bg-recessed text-[var(--icon-md)] text-body">
              <UiIcon name="grid-2" />
            </span>
          </div>
          <span class="mt-[4px] text-[24px] font-700 leading-[1.15] tabular text-1">
            {{ stats?.workflowCount ?? 0 }}<small class="text-[13px] font-500 text-3">/{{ stats?.projectCount ?? 0
              }}</small>
          </span>
          <span class="mt-[2px] text-[11px] text-3">{{ t('dashboard.schedulable') }}</span>
        </div>
        <div
          class="flex min-h-[92px] flex-col gap-[6px] border border-hairline rounded-[var(--r-card)] bg-surface p-[var(--pad-panel)]">
          <div class="flex items-start justify-between gap-[8px]">
            <span class="text-[12px] font-500 text-2">{{ t('dashboard.memoryWaterline') }}</span>
            <span
              class="flex h-[32px] w-[32px] flex-none items-center justify-center rounded-[var(--r-field)] bg-recessed text-[var(--icon-md)] text-body">
              <UiIcon name="server" />
            </span>
          </div>
          <!-- 水位 = 整个应用的进程树占用（与设置里的「全局内存上限」是同一量纲） -->
          <span class="mt-[4px] text-[24px] font-700 leading-[1.15] tabular text-1">{{ formatMemory(stats?.appMemoryMb
            ?? 0)
            }}</span>
          <UiMeter :value="stats?.appMemoryMb ?? 0" :max="memLimit || Math.max(512, stats?.appMemoryMb ?? 0)"
            :height="4" :tone="memLimit && (stats?.appMemoryMb ?? 0) > memLimit * 0.8 ? 'warning' : 'neutral'" />
          <span class="mt-[2px] text-[11px] text-3">
            {{ t('dashboard.runTotal', { memory: formatMemory(run.totalMemoryMb) })
            }}{{ memLimit ? ` · ${t('dashboard.limit', { memory: formatMemory(memLimit) })}` : '' }}
          </span>
        </div>
      </section>

      <!-- 运行实例：只放 running / queued -->
      <section v-if="scope === 'running'" class="mt-[24px]">
        <header class="mb-[10px] flex items-center gap-[8px]">
          <h2 class="text-[16px] font-600 text-1">{{ t('dashboard.runningInstances') }}</h2>
          <span class="font-[var(--font-mono)] text-[11px] text-3">{{ activeInstances.length }}</span>
          <span v-if="run.finished.length" class="text-[11px] text-3">
            {{ t('dashboard.finishedNote', { count: run.finished.length }) }}
          </span>
        </header>

        <div
          v-if="activeInstances.length"
          class="grid gap-[12px] grid-cols-[repeat(auto-fill,minmax(330px,1fr))]"
        >
          <RunCard
            v-for="instance in activeInstances"
            :key="instance.runId"
            :instance="instance"
            :next-run-at="projectOf(instance)?.nextRunAt ?? null"
            :run-count="runStats[instance.projectId ?? '']?.count ?? 0"
            @pause="pause(instance.runId)"
            @resume="resume(instance.runId)"
            @stop="stop(instance.runId)"
            @logs="router.push({ path: '/logs', query: { runId: instance.runId } })"
          />
        </div>

        <UiEmpty v-else-if="!publishedCards.length" icon="wave-pulse"
          :title="t('dashboard.emptyRunningTitle')" :description="t('dashboard.emptyRunningDesc')">
          <UiButton variant="primary" icon="plus" @click="router.push('/workspace')">
            {{ t('dashboard.newWorkflow') }}
          </UiButton>
        </UiEmpty>
        <div v-else class="rounded-[var(--r-card)] border border-transparent bg-subtle">
          <UiEmpty compact icon="wave-pulse" :title="t('dashboard.emptyRunningTitle')"
            :description="t('dashboard.emptyPublishedHint')" />
        </div>
      </section>

      <!-- 发布的实例：已发布但当前不在跑（含被暂停的，点「继续」回到上方） -->
      <section v-if="scope === 'running' && publishedCards.length" class="mt-[20px]">
        <header class="mb-[10px] flex items-center gap-[8px]">
          <h2 class="text-[16px] font-600 text-1">{{ t('dashboard.publishedProjects') }}</h2>
          <span class="font-[var(--font-mono)] text-[11px] text-3">{{ publishedCards.length }}</span>
        </header>

        <!-- 列表形态：一行一个项目，信息密度比卡片高，长列表也更好扫 -->
        <div class="overflow-hidden border border-hairline rounded-[var(--r-card)] bg-surface">
          <div
            v-for="card in publishedCards"
            :key="card.project.id"
            class="grid grid-cols-[minmax(0,1fr)_220px_150px_100px] items-center gap-[12px] h-[44px] border-b px-[14px] text-[12px] transition-colors duration-[var(--t-fast)] [border-bottom-color:var(--border-subtle)] last:border-b-0 hover:bg-subtle"
          >
            <div class="flex min-w-0 items-center gap-[8px]">
              <UiStatusDot :status="card.instance ? 'paused' : 'idle'" :size="6" />
              <span class="overflow-hidden text-ellipsis whitespace-nowrap text-1">
                {{ card.project.name }}
              </span>
              <UiBadge :tone="card.instance ? 'warning' : 'neutral'" size="sm">
                {{ card.instance ? t('dashboard.status.paused') : t('dashboard.standbyBadge') }}
              </UiBadge>
            </div>

            <span class="overflow-hidden text-ellipsis whitespace-nowrap font-[var(--font-mono)] text-[11px] text-2">
              {{
                card.instance
                  ? t('dashboard.card.elapsed', { time: formatDuration(card.instance.elapsedMs) })
                  : card.project.cronExpr
                    ? `${card.project.cronExpr}${nextRunText(card.project)}`
                    : t('dashboard.standbyManual')
              }}
            </span>

            <!-- 最近一次正式运行的结果与时间：运行结束后卡片回列表，这里能看出刚跑过什么 -->
            <span class="overflow-hidden text-ellipsis whitespace-nowrap font-[var(--font-mono)] text-[11px] text-3">
              <template v-if="card.instance">—</template>
              <template v-else-if="runStats[card.project.id]?.lastStatus">
                {{ t(`dashboard.status.${runStats[card.project.id].lastStatus}`) }} ·
                {{ formatRelative(runStats[card.project.id].lastAt ?? '') }}
              </template>
              <template v-else>{{ t('dashboard.standbyNeverRun') }}</template>
            </span>

            <div class="flex items-center justify-end gap-[2px]">
              <UiIconButton
                v-if="card.instance"
                icon="play"
                size="md"
                :title="t('dashboard.card.resume')"
                @click="resume(card.instance.runId)"
              />
              <UiIconButton
                v-else
                icon="play"
                size="md"
                :disabled="startingId === card.project.id"
                :title="t('dashboard.standbyRunNow')"
                @click="startProject(card.project)"
              />
              <UiIconButton
                icon="align-left"
                size="md"
                :title="t('dashboard.viewLogs')"
                @click="router.push({ path: '/logs', query: card.instance ? { runId: card.instance.runId } : {} })"
              />
            </div>
          </div>
        </div>
      </section>

      <!-- 最近运行 -->
      <section v-else class="mt-[24px]">
        <header class="mb-[10px] flex items-center gap-[8px]">
          <h2 class="text-[16px] font-600 text-1">{{ t('dashboard.recentRuns') }}</h2>
          <span class="font-[var(--font-mono)] text-[11px] text-3">{{ t('dashboard.sortHint') }}</span>
        </header>

        <div v-if="recent.length" class="overflow-hidden border border-hairline rounded-[var(--r-card)] bg-surface">
          <UiButton v-for="record in recent" :key="record.id" variant="bare"
            class="grid w-full cursor-pointer grid-cols-[76px_1fr_auto_96px_76px] items-center gap-[12px] h-[38px] border-b px-[14px] text-left text-[12px] transition-colors duration-[var(--t-fast)] [border-bottom-color:var(--border-subtle)] last:border-b-0 hover:bg-subtle"
            @click="router.push({ path: '/logs', query: { runId: record.id } })">
            <UiBadge :tone="STATUS_TONE[record.status] ?? 'neutral'" size="sm">
              {{ STATUS_LABEL[record.status] ?? record.status }}
            </UiBadge>
            <span class="overflow-hidden text-ellipsis whitespace-nowrap text-1">{{ record.workflowName ?? '—' }}</span>
            <UiChip size="sm" variant="plain">{{ record.trigger }}</UiChip>
            <span class="text-right font-[var(--font-mono)] text-[11px] text-3">{{ formatRelative(record.startedAt)
              }}</span>
            <span class="text-right font-[var(--font-mono)] text-[11px] text-3">{{ formatDuration(record.durationMs)
              }}</span>
          </UiButton>
        </div>

        <UiEmpty v-else compact icon="align-left" :title="t('dashboard.emptyRecentTitle')"
          :description="t('dashboard.emptyRecentDesc')" />
      </section>
    </div>

    <!-- 启动运行：补齐 M1 卡片操作里的「开始」（面板上只有运行中实例，启动入口需要选项目） -->
    <UiDialog
      :open="startOpen"
      :title="t('dashboard.startTitle')"
      :description="t('dashboard.startDesc')"
      :width="640"
      @close="startOpen = false"
    >
      <div v-if="projects.length" class="flex max-h-[440px] flex-col gap-[6px] overflow-y-auto scroll-area">
        <div
          v-for="project in projects"
          :key="project.id"
          class="flex items-center justify-between gap-[12px] border border-hairline rounded-[var(--r-card)] px-[12px] py-[10px]"
        >
          <div class="flex min-w-0 flex-col gap-[3px]">
            <div class="flex min-w-0 items-center gap-[6px]">
              <span class="overflow-hidden text-ellipsis whitespace-nowrap text-[12.5px] font-500 text-1">
                {{ project.name }}
              </span>
              <UiBadge size="sm" :tone="PROJECT_TONE[project.status]">{{ PROJECT_LABEL[project.status] }}</UiBadge>
            </div>
            <span class="font-[var(--font-mono)] text-[11px] text-3">
              {{ t('dashboard.startNodes', { count: project.canvas.nodes.length }) }}
              · {{ project.cronExpr || t('dashboard.startManual') }}
            </span>
          </div>
          <UiButton
            variant="secondary"
            size="sm"
            icon="play"
            :loading="startingId === project.id"
            :disabled="!project.canvas.nodes.length || (startingId !== null && startingId !== project.id)"
            @click="startProject(project)"
          >
            {{ startMode(project).label }}
          </UiButton>
        </div>
      </div>

      <UiEmpty v-else compact icon="grid-2" :title="t('dashboard.startEmpty')" :description="t('dashboard.startEmptyDesc')">
        <UiButton variant="primary" size="sm" @click="startOpen = false; router.push('/workspace')">
          {{ t('dashboard.startEmptyAction') }}
        </UiButton>
      </UiEmpty>
    </UiDialog>
  </div>
</template>
