<script setup lang="ts">
/**
 * 运行实例卡片（统一卡）。
 * 语义状态色的允许载体：左侧 3px 状态竖条 + 状态徽标 + 资源细条；
 * 失败态额外加 1px 红色描边与感叹号徽标（对应开发文档的硬性要求）。
 *
 * 两种形态同一张卡，只差状态与底部信息行：
 *  - 实例形态（默认）：RunInstance 投影，状态 running/paused/queued/success/…；
 *  - 排期形态（schedule prop）：项目已点亮排期但此刻无实例卡片占位 ——
 *    绿色「排期中」徽标 + cron/下次触发时间 + 最近运行，停止按钮 = 停止排期
 *    （emit stop，由父级调 armSchedule false）。
 *
 * 卡片本身是 group 之外的独立块；状态差异（失败红边 / 暂停降透明 / 超限橙边）
 * 用条件类表达，避免 `st-${status}` 这类 UnoCSS 扫不到的拼接。
 */
import { computed, onBeforeUnmount } from 'vue'
import type { ManualPendingRequest, Project, RunInstance } from '@shared/types'
import UiBadge from '@/ui/UiBadge.vue'
import UiButton from '@/ui/UiButton.vue'
import UiInput from '@/ui/UiInput.vue'
import UiMeter from '@/ui/UiMeter.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiStatusDot from '@/ui/UiStatusDot.vue'
import UiIcon from '@/ui/UiIcon.vue'
import { formatDuration, formatMemory, formatRelative, formatTime } from '@/lib/format'
import { cnCron } from '@/lib/cron'
import { useSharedNow } from '@/lib/shared-now'
import { useI18n } from 'vue-i18n'

const props = defineProps<{ instance?: RunInstance; schedule?: Project }>()
const emit = defineEmits<{
  pause: []
  resume: []
  stop: []
  logs: []
  /** 立即执行：按当前配置手动跑一次（trigger=manual），排期状态不受影响 */
  runNow: []
  /** 失败运行请求 AI 修复：父组件带 runId 跳聊天页自动诊断 */
  aiFix: []
  /** 人工介入响应（manual.confirm 挂起时的确认 / 拒绝），由父组件转发到运行 store */
  respond: [payload: { nodeKey: string; action: 'confirm' | 'reject'; note?: string }]
}>()

// 共享秒级时钟：仪表盘多张卡各起 1s 定时器会叠成 N 个定时器 + 每秒 N 次全量 patch
const { now, release } = useSharedNow()
onBeforeUnmount(release)

const { t } = useI18n()

const TONE: Record<string, 'running' | 'success' | 'warning' | 'danger' | 'neutral'> = {
  running: 'running',
  paused: 'warning',
  queued: 'neutral',
  success: 'success',
  failed: 'danger',
  stopped: 'neutral'
}

/** 排期形态：标题 = 项目名，绿点 + 「排期中」徽标 */
const scheduleMode = computed(() => !props.instance && !!props.schedule)
const scheduleProject = computed(() => props.schedule ?? null)

/** 排期卡的下次触发时间（HH:mm，nextRunAt 由调度器持续重算） */
const scheduleNextText = computed(() => {
  const iso = scheduleProject.value?.nextRunAt
  if (!iso) return null
  return formatTime(iso).slice(5, 16)
})

const scheduleLastText = computed(() => {
  const last = scheduleProject.value?.lastRunAt
  return last ? formatRelative(last) : null
})

const elapsed = computed(() =>
  props.instance && props.instance.status === 'running'
    ? now.value - new Date(props.instance.startedAt).getTime()
    : (props.instance?.elapsedMs ?? 0)
)

const cpuTone = computed(() => (props.instance?.metric.cpu ?? 0) > 80 ? 'warning' : 'neutral')
const memTone = computed(() => {
  const quota = props.instance?.quota?.maxMemoryMB
  if (!quota || !props.instance) return 'neutral'
  const ratio = props.instance.metric.memoryMb / quota
  if (ratio >= 1) return 'danger'
  if (ratio >= 0.8) return 'warning'
  return 'neutral'
})

const cronText = computed(() => {
  const expr = props.instance?.cronExpr ?? scheduleProject.value?.cronExpr
  return expr ? cnCron(expr) : null
})

/* --- 人工介入待办（manual.confirm 挂起） --- */

/** 每个待办节点一份备注草稿（确认时随响应提交） */
const noteDraft = ref<Record<string, string>>({})

function waitingMinutes(since: string): string {
  const mins = Math.floor(Math.max(0, now.value - new Date(since).getTime()) / 60000)
  return mins < 1 ? t('runCard.waitingJustNow') : t('runCard.waitingMins', { n: mins })
}

function confirmDisabled(req: ManualPendingRequest): boolean {
  return req.requireNote && !(noteDraft.value[req.nodeKey] ?? '').trim()
}

function respond(req: ManualPendingRequest, action: 'confirm' | 'reject'): void {
  emit('respond', { nodeKey: req.nodeKey, action, note: noteDraft.value[req.nodeKey]?.trim() || undefined })
  if (action === 'confirm') delete noteDraft.value[req.nodeKey]
}
</script>

<template>
  <article
    class="relative flex flex-col gap-[var(--pad-panel-sm)] overflow-hidden border border-hairline rounded-[var(--r-card)] bg-surface px-[var(--pad-row)] py-[var(--pad-panel-md)] transition-colors duration-[var(--t-base)] hover:bg-[var(--surface-hover)]"
    :class="[
      instance && instance.status === 'failed' && '!border-[var(--state-danger)]',
      instance && instance.status === 'paused' && 'opacity-[0.82]',
      instance && instance.overQuota && '!border-[var(--state-warning)]'
    ]"
  >
    <span
      v-if="instance"
      class="absolute inset-y-0 left-0 w-[3px]"
      :style="{ background: `var(--state-${TONE[instance.status] === 'neutral' ? 'idle' : TONE[instance.status]})` }"
    />
    <span v-else class="absolute inset-y-0 left-0 w-[3px] bg-[var(--state-success)]" />

    <header class="flex items-start justify-between gap-[var(--pad-panel-sm)]">
      <div class="min-w-0">
        <h3 class="overflow-hidden text-ellipsis whitespace-nowrap text-[13px] font-600 text-1">
          {{ instance ? instance.projectName : scheduleProject?.name }}
        </h3>
        <span
          v-if="instance && instance.workflowName !== instance.projectName"
          class="mt-[2px] block overflow-hidden text-ellipsis whitespace-nowrap text-[11px] text-3"
        >{{ instance.workflowName }}</span>
      </div>

      <div class="flex flex-none items-center gap-[5px]">
        <UiBadge v-if="instance && instance.overQuota" tone="warning" icon="exclamation-triangle" size="sm">
          {{ t('runCard.overQuota') }}
        </UiBadge>
        <UiBadge v-if="instance" :tone="TONE[instance.status]" size="sm">
          <UiStatusDot :status="instance.status" :size="6" />
          {{ t(`runCard.status.${instance.status}`) }}
        </UiBadge>
        <UiBadge v-else tone="success" size="sm">
          <UiStatusDot status="success" :size="6" />
          {{ t('common.projectState.scheduled') }}
        </UiBadge>
      </div>
    </header>

    <!-- 排期形态：cron/下次触发 + 最近运行，替换实例形态的资源细条 -->
    <div v-if="scheduleMode" class="flex flex-col gap-[7px]">
      <div class="flex items-center gap-[var(--pad-chip)] rounded-[var(--r-btn)] bg-[var(--surface-sunken)] px-[8px] py-[var(--pad-chip)]">
        <UiIcon name="calendar-clock" class="flex-none text-[12px] text-3" />
        <span class="overflow-hidden text-ellipsis whitespace-nowrap font-[var(--font-mono)] text-[11px] text-2">
          {{ cronText ?? '' }}<template v-if="scheduleNextText"> · {{ t('dashboard.standbyNext', { time: scheduleNextText }) }}</template>
        </span>
      </div>
      <div class="flex items-center gap-[var(--pad-chip)] text-[11px] text-3">
        <UiIcon name="clock" class="flex-none text-[11px]" />
        <span>{{ scheduleLastText ?? t('dashboard.standbyNeverRun') }}</span>
      </div>
    </div>

    <div v-else class="flex flex-col gap-[7px]">
      <div class="grid grid-cols-[32px_1fr_62px] items-center gap-[8px]">
        <span class="text-[11px] text-3">CPU</span>
        <UiMeter :value="instance?.metric.cpu ?? 0" :max="100" :tone="cpuTone" :height="3" />
        <span class="text-right font-[var(--font-mono)] text-[11px] text-2">{{ (instance?.metric.cpu ?? 0).toFixed(0) }}%</span>
      </div>
      <div class="grid grid-cols-[32px_1fr_62px] items-center gap-[8px]">
        <span class="text-[11px] text-3">{{ t('runCard.memory') }}</span>
        <UiMeter
          :value="instance?.metric.memoryMb ?? 0"
          :max="instance?.quota?.maxMemoryMB ?? Math.max(512, instance?.metric.memoryMb ?? 0)"
          :tone="memTone"
          :height="3"
        />
        <span class="text-right font-[var(--font-mono)] text-[11px] text-2">{{ formatMemory(instance?.metric.memoryMb ?? 0) }}</span>
      </div>
    </div>

    <!-- 人工介入待办（manual.confirm 挂起）：确认 / 拒绝，备注可留痕 -->
    <div
      v-if="instance?.manualPending?.length"
      class="flex flex-col gap-[8px] border border-hairline rounded-[var(--r-card)] bg-[var(--surface-sunken)] p-[var(--pad-panel-sm)]"
    >
      <div class="flex items-center gap-[var(--pad-chip)] text-[11px] font-600 text-2">
        <UiIcon name="comment" class="text-[13px] text-[var(--state-warning)]" />
        {{ t('runCard.manualTitle') }}
      </div>
      <div v-for="req in instance.manualPending" :key="req.nodeKey" class="flex flex-col gap-[var(--pad-chip)]">
        <div class="flex items-baseline justify-between gap-[8px]">
          <span class="overflow-hidden text-ellipsis whitespace-nowrap text-[12px] font-500 text-1">{{ req.nodeName }}</span>
          <span class="flex-none font-[var(--font-mono)] text-[11px] text-3">{{ t('runCard.waited', { time: waitingMinutes(req.since) }) }}</span>
        </div>
        <p class="line-clamp-3 text-[11px] leading-[1.5] text-3">{{ req.prompt }}</p>
        <UiInput
          v-model="noteDraft[req.nodeKey]"
          size="sm"
          :placeholder="req.requireNote ? t('runCard.noteRequired') : t('runCard.noteOptional')"
        />
        <div class="flex items-center justify-end gap-[var(--pad-chip)]">
          <UiButton variant="bare" size="sm" @click="respond(req, 'reject')">{{ t('runCard.reject') }}</UiButton>
          <UiButton
            variant="primary"
            size="sm"
            icon="check-circle"
            :disabled="confirmDisabled(req)"
            @click="respond(req, 'confirm')"
          >
            {{ t('runCard.confirmContinue') }}
          </UiButton>
        </div>
      </div>
    </div>

    <footer class="flex items-center justify-between gap-[var(--pad-panel-sm)] border-t pt-[8px] [border-top-color:var(--border-subtle)]">
      <div class="flex min-w-0 items-center gap-[var(--pad-panel-sm)]">
        <span class="inline-flex items-center gap-[4px] whitespace-nowrap font-[var(--font-mono)] text-[11px] text-3">
          <UiIcon name="clock" />
          {{ formatDuration(elapsed) }}
        </span>
        <!-- 该运行自己打开的浏览器进程数：内存数字就是这些进程的合计 -->
        <span
          v-if="instance && instance.metric.browserCount"
          class="inline-flex items-center gap-[4px] whitespace-nowrap font-[var(--font-mono)] text-[11px] text-3"
          :title="t('runCard.browserTitle')"
        >
          <UiIcon name="desktop" />
          {{ instance.metric.browserCount }}
        </span>
        <span
          v-if="instance && cronText"
          class="inline-flex items-center gap-[4px] overflow-hidden text-ellipsis whitespace-nowrap font-[var(--font-mono)] text-[11px] text-3"
          :title="instance.cronExpr ?? ''"
        >
          <UiIcon name="calendar-clock" />
          {{ cronText }}
        </span>
      </div>

      <div class="flex flex-none items-center gap-[2px]">
        <!-- 排期形态：暂停实例的排期卡给「继续」；立即执行 = 手动跑一次不影响排期；停止按钮 = 停止排期 -->
        <template v-if="scheduleMode">
          <UiIconButton
            v-if="props.instance?.status === 'paused'"
            icon="play"
            size="md"
            :title="t('runCard.resume')"
            @click="emit('resume')"
          />
          <UiIconButton
            icon="bolt"
            size="md"
            :title="t('runCard.runNow')"
            @click="emit('runNow')"
          />
          <UiIconButton
            icon="power-off"
            size="md"
            :title="t('dashboard.scheduleStopTitle')"
            @click="emit('stop')"
          />
        </template>
        <template v-else>
          <!-- 已结束的实例给「立即执行」（重跑一次，同样不影响排期） -->
          <UiIconButton
            v-if="instance && instance.projectId && (instance.status === 'success' || instance.status === 'failed' || instance.status === 'stopped')"
            icon="bolt"
            size="md"
            :title="t('runCard.runNow')"
            @click="emit('runNow')"
          />
          <UiIconButton
            v-if="instance && instance.status === 'running'"
            icon="pause"
            size="md"
            :title="t('runCard.pause')"
            @click="emit('pause')"
          />
          <UiIconButton
            v-if="instance && instance.status === 'paused'"
            icon="play"
            size="md"
            :title="t('runCard.resume')"
            @click="emit('resume')"
          />
          <!-- 已经结束（成功/失败/停止）的实例不再提供「停止」 -->
          <UiIconButton
            v-if="instance && instance.status !== 'success' && instance.status !== 'failed' && instance.status !== 'stopped'"
            icon="stop"
            size="md"
            :title="t('runCard.stop')"
            @click="emit('stop')"
          />
        </template>
        <UiIconButton
          icon="align-left"
          size="md"
          :title="t('runCard.viewLogs')"
          @click="emit('logs')"
        />
        <!-- 失败专属：带失败原因去 AI 聊天分析修复 -->
        <UiIconButton
          v-if="instance && instance.status === 'failed'"
          icon="sparkles"
          size="md"
          :title="t('runCard.aiFixHint')"
          @click="emit('aiFix')"
        />
      </div>
    </footer>
  </article>
</template>
