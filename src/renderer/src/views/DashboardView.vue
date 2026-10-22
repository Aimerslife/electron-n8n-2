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
import { useI18n } from 'vue-i18n'
import { useRunStore } from '@/stores/run'
import { useLogStore } from '@/stores/log'
import { useSettingsStore } from '@/stores/settings'
import { useUiStore } from '@/stores/ui'
import { api } from '@/lib/api'
import { formatDuration, formatMemory, formatPercent, formatRelative } from '@/lib/format'
import type { WorkspaceStats } from '@shared/types'

const router = useRouter()
const run = useRunStore()
const log = useLogStore()
const settings = useSettingsStore()
const ui = useUiStore()
const { t } = useI18n()

const stats = ref<WorkspaceStats | null>(null)
const scope = ref<'running' | 'recent'>('running')

const recent = computed(() => log.items.slice(0, 8))

const memLimit = computed(() => settings.settings?.memoryLimitMb ?? 0)

/**
 * 顶部状态灯：一眼看出「引擎现在有没有在正常干活」。
 * 灰 = 没有运行中的实例；绿 = 有实例且资源指标正常；红 = 有实例超配额 / 触及全局内存水位。
 */
const health = computed<{
  state: 'idle' | 'ok' | 'error'
  tone: 'neutral' | 'success' | 'danger'
  dot: 'idle' | 'success' | 'failed'
}>(() => {
  if (!run.instances.length) return { state: 'idle', tone: 'neutral', dot: 'idle' }
  const abnormal = run.instances.some(
    (item) => item.status === 'failed' || item.overQuota || item.memoryWarned
  )
  return abnormal
    ? { state: 'error', tone: 'danger', dot: 'failed' }
    : { state: 'ok', tone: 'success', dot: 'success' }
})

async function loadStats(): Promise<void> {
  stats.value = await api.app.stats()
}

onMounted(async () => {
  await Promise.all([run.refresh(), log.refresh(), loadStats()])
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
  <div class="page">
    <ContextBar :title="t('dashboard.title')">
      <!-- 状态灯：灰/绿/红三态，随运行实例与资源告警实时变化 -->
      <template #status>
        <UiBadge :tone="health.tone" size="sm" class="health-badge">
          <UiStatusDot :status="health.dot" :size="6" />
          {{ t(`dashboard.health.${health.state}`) }}
        </UiBadge>
      </template>
      <div class="bar-scope">
        <UiSegmented v-model="scope" size="sm" :items="[
          { value: 'running', label: t('dashboard.scopeRunning'), count: run.instances.length },
          { value: 'recent', label: t('dashboard.scopeRecent') }
        ]" />
      </div>
      <template #actions>
        <UiIconButton icon="refresh" :title="t('dashboard.refresh')" @click="loadStats()" />
        <UiButton variant="secondary" size="sm" icon="box" @click="router.push('/workspace')">
          <span class="text-[12px]">{{ t('dashboard.workspace') }}</span>
        </UiButton>
      </template>
    </ContextBar>

    <div class="content scroll-area">
      <!-- KPI 芯片：数字用标题刻度，标签用 micro 刻度 -->
      <section class="kpis">
        <div class="kpi">
          <div class="kpi-head">
            <span class="kpi-label">{{ t('dashboard.running') }}</span>
            <span class="kpi-tile">
              <UiIcon name="wave-pulse" />
            </span>
          </div>
          <span class="kpi-value">{{ run.runningCount }}</span>
          <span class="kpi-foot">
            <UiBadge v-if="run.pausedCount" tone="warning" size="sm">
              {{ t('dashboard.paused', { count: run.pausedCount }) }}
            </UiBadge>
            <UiBadge v-else tone="success" size="sm">{{ t('dashboard.allGood') }}</UiBadge>
          </span>
        </div>
        <div class="kpi">
          <div class="kpi-head">
            <span class="kpi-label">{{ t('dashboard.todayRuns') }}</span>
            <span class="kpi-tile">
              <UiIcon name="calendar" />
            </span>
          </div>
          <span class="kpi-value">{{ stats?.runCountToday ?? 0 }}</span>
          <span class="kpi-foot">
            <UiBadge tone="neutral" size="sm">
              {{ t('dashboard.successRate', { rate: formatPercent(stats?.successRateToday ?? 0) }) }}
            </UiBadge>
          </span>
        </div>
        <div class="kpi">
          <div class="kpi-head">
            <span class="kpi-label">{{ t('dashboard.workflowsProjects') }}</span>
            <span class="kpi-tile">
              <UiIcon name="grid-2" />
            </span>
          </div>
          <span class="kpi-value">
            {{ stats?.workflowCount ?? 0 }}<small>/{{ stats?.projectCount ?? 0 }}</small>
          </span>
          <span class="kpi-foot t3">{{ t('dashboard.schedulable') }}</span>
        </div>
        <div class="kpi">
          <div class="kpi-head">
            <span class="kpi-label">{{ t('dashboard.memoryWaterline') }}</span>
            <span class="kpi-tile">
              <UiIcon name="server" />
            </span>
          </div>
          <!-- 水位 = 整个应用的进程树占用（与设置里的「全局内存上限」是同一量纲） -->
          <span class="kpi-value">{{ formatMemory(stats?.appMemoryMb ?? 0) }}</span>
          <UiMeter :value="stats?.appMemoryMb ?? 0" :max="memLimit || Math.max(512, stats?.appMemoryMb ?? 0)"
            :height="4" :tone="memLimit && (stats?.appMemoryMb ?? 0) > memLimit * 0.8 ? 'warning' : 'neutral'" />
          <span class="kpi-foot t3">
            {{ t('dashboard.runTotal', { memory: formatMemory(run.totalMemoryMb) })
            }}{{ memLimit ? ` · ${t('dashboard.limit', { memory: formatMemory(memLimit) })}` : '' }}
          </span>
        </div>
      </section>

      <!-- 运行实例 -->
      <section v-if="scope === 'running'" class="section">
        <header class="section-head">
          <h2 class="section-title">{{ t('dashboard.runningInstances') }}</h2>
          <span class="section-count">{{ run.instances.length }}</span>
        </header>

        <div v-if="run.instances.length" class="cards">
          <RunCard v-for="instance in run.instances" :key="instance.runId" :instance="instance"
            @pause="pause(instance.runId)" @resume="resume(instance.runId)" @stop="stop(instance.runId)"
            @logs="router.push({ path: '/logs', query: { runId: instance.runId } })" />
        </div>

        <UiEmpty v-else icon="wave-pulse" :title="t('dashboard.emptyRunningTitle')"
          :description="t('dashboard.emptyRunningDesc')">
          <UiButton variant="primary" icon="plus" @click="router.push('/workspace')">
            {{ t('dashboard.newWorkflow') }}
          </UiButton>
        </UiEmpty>
      </section>

      <!-- 最近运行 -->
      <section v-else class="section">
        <header class="section-head">
          <h2 class="section-title">{{ t('dashboard.recentRuns') }}</h2>
          <span class="section-count">{{ t('dashboard.sortHint') }}</span>
        </header>

        <div v-if="recent.length" class="recent card-r">
          <button v-for="record in recent" :key="record.id" class="recent-row"
            @click="router.push({ path: '/logs', query: { runId: record.id } })">
            <UiBadge :tone="STATUS_TONE[record.status] ?? 'neutral'" size="sm">
              {{ STATUS_LABEL[record.status] ?? record.status }}
            </UiBadge>
            <span class="recent-name">{{ record.workflowName ?? '—' }}</span>
            <UiChip size="sm" variant="plain">{{ record.trigger }}</UiChip>
            <span class="recent-time mono">{{ formatRelative(record.startedAt) }}</span>
            <span class="recent-dur mono">{{ formatDuration(record.durationMs) }}</span>
          </button>
        </div>

        <UiEmpty v-else compact icon="align-left" :title="t('dashboard.emptyRecentTitle')"
          :description="t('dashboard.emptyRecentDesc')" />
      </section>
    </div>
  </div>
</template>

<style scoped>
.page {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
}

.bar-scope {
  display: flex;
  align-items: center;
}

.content {
  flex: 1;
  min-height: 0;
  /* 工作区本身就是纸白面：内容区不再叠一层底色，卡片靠 hairline 与留白分隔 */
  padding: var(--pad-page) var(--pad-page) 28px;
}

.kpis {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: var(--gutter-panel);
}

/* Aura 的统计卡：白底 + hairline + 12px 圆角 + 16px 内边距，永不加阴影 */
.kpi {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-height: 92px;
  padding: var(--pad-panel);
  border: 1px solid var(--border-default);
  border-radius: var(--r-card);
  background: var(--surface-panel);
}

.kpi-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}

/* 标签 13px / 500 / 柔和色；Aura 禁止全大写与字距 */
.kpi-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--text-secondary);
}

/* 图标砖：32×32 / 8px 圆角 / Shell Gray 底 / 16px 图标 */
.kpi-tile {
  display: flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 32px;
  height: 32px;
  border-radius: var(--r-field);
  background: var(--surface-inset);
  color: var(--text-body);
  font-size: var(--icon-md);
}

.kpi-value {
  margin-top: 4px;
  font-size: 24px;
  font-weight: 700;
  line-height: 1.15;
  font-variant-numeric: tabular-nums;
  color: var(--text-primary);
}

.kpi-value small {
  font-size: 13px;
  font-weight: 500;
  color: var(--text-tertiary);
}

.kpi-foot {
  margin-top: 2px;
  font-size: 11px;
  color: var(--text-secondary);
}

.section {
  margin-top: 24px;
}

.section-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 10px;
}

.section-title {
  font-size: 16px;
  font-weight: 600;
  color: var(--text-primary);
}

.section-count {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-tertiary);
}

.cards {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(330px, 1fr));
  gap: 12px;
}

.recent {
  overflow: hidden;
  border: 1px solid var(--border-default);
  /* 与同页 KPI 卡保持一致：描边体系下卡片必须有圆角，否则边缘像被裁掉 */
  border-radius: var(--r-card);
  background: var(--surface-panel);
}

.recent-row {
  display: grid;
  grid-template-columns: 76px 1fr auto 96px 76px;
  align-items: center;
  gap: 12px;
  width: 100%;
  height: 38px;
  padding: 0 14px;
  border: none;
  border-bottom: 1px solid var(--border-subtle);
  background: transparent;
  font-family: inherit;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
  transition: background var(--t-fast) var(--ease);
}

.recent-row:last-child {
  border-bottom: none;
}

.recent-row:hover {
  background: var(--surface-chip);
}

.recent-name {
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.recent-time,
.recent-dur {
  font-size: 11px;
  color: var(--text-tertiary);
  text-align: right;
}
</style>
