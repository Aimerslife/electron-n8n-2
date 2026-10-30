<script setup lang="ts">
/**
 * 运行实例卡片。
 * 语义状态色的允许载体：左侧 3px 状态竖条 + 状态徽标 + 资源细条；
 * 失败态额外加 1px 红色描边与感叹号徽标（对应开发文档的硬性要求）。
 *
 * 卡片本身是 group 之外的独立块；状态差异（失败红边 / 暂停降透明 / 超限橙边）
 * 用条件类表达，避免 `st-${status}` 这类 UnoCSS 扫不到的拼接。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { RunInstance } from '@shared/types'
import UiBadge from '@/ui/UiBadge.vue'
import UiMeter from '@/ui/UiMeter.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiStatusDot from '@/ui/UiStatusDot.vue'
import UiIcon from '@/ui/UiIcon.vue'
import { formatDuration, formatMemory } from '@/lib/format'
import { cnCron } from '@/lib/cron'

const props = defineProps<{ instance: RunInstance }>()
const emit = defineEmits<{ pause: []; resume: []; stop: []; logs: [] }>()

const now = ref(Date.now())
let timer: number | undefined
onMounted(() => {
  timer = window.setInterval(() => (now.value = Date.now()), 1000)
})
onBeforeUnmount(() => window.clearInterval(timer))

const STATUS_LABEL: Record<string, string> = {
  running: '运行中',
  paused: '已暂停',
  queued: '排队中',
  success: '成功',
  failed: '失败',
  stopped: '已停止'
}

const TONE: Record<string, 'running' | 'success' | 'warning' | 'danger' | 'neutral'> = {
  running: 'running',
  paused: 'warning',
  queued: 'neutral',
  success: 'success',
  failed: 'danger',
  stopped: 'neutral'
}

const elapsed = computed(() =>
  props.instance.status === 'running'
    ? now.value - new Date(props.instance.startedAt).getTime()
    : props.instance.elapsedMs
)

const cpuTone = computed(() => (props.instance.metric.cpu > 80 ? 'warning' : 'neutral'))
const memTone = computed(() => {
  const quota = props.instance.quota?.maxMemoryMB
  if (!quota) return 'neutral'
  const ratio = props.instance.metric.memoryMb / quota
  if (ratio >= 1) return 'danger'
  if (ratio >= 0.8) return 'warning'
  return 'neutral'
})

const cronText = computed(() => (props.instance.cronExpr ? cnCron(props.instance.cronExpr) : null))
</script>

<template>
  <article
    class="relative flex flex-col gap-[10px] overflow-hidden border border-hairline rounded-[var(--r-card)] bg-surface px-[14px] py-[12px] transition-colors duration-[var(--t-base)] hover:bg-[var(--surface-hover)]"
    :class="[
      instance.status === 'failed' && '!border-[var(--state-danger)]',
      instance.status === 'paused' && 'opacity-[0.82]',
      instance.overQuota && '!border-[var(--state-warning)]'
    ]"
  >
    <span
      class="absolute inset-y-0 left-0 w-[3px]"
      :style="{ background: `var(--state-${TONE[instance.status] === 'neutral' ? 'idle' : TONE[instance.status]})` }"
    />

    <header class="flex items-start justify-between gap-[10px]">
      <div class="min-w-0">
        <h3 class="overflow-hidden text-ellipsis whitespace-nowrap text-[13px] font-600 text-1">{{ instance.projectName }}</h3>
        <span
          v-if="instance.workflowName !== instance.projectName"
          class="mt-[2px] block overflow-hidden text-ellipsis whitespace-nowrap text-[11px] text-3"
        >{{ instance.workflowName }}</span>
      </div>

      <div class="flex flex-none items-center gap-[5px]">
        <UiBadge v-if="instance.overQuota" tone="warning" icon="exclamation-triangle" size="sm">
          超限
        </UiBadge>
        <UiBadge :tone="TONE[instance.status]" size="sm">
          <UiStatusDot :status="instance.status" :size="6" />
          {{ STATUS_LABEL[instance.status] }}
        </UiBadge>
      </div>
    </header>

    <!-- <div class="flex min-w-0 items-center gap-[6px] rounded-[var(--r-btn)] bg-[var(--surface-sunken)] px-[8px] py-[6px]">
      <UiIcon name="arrow-down-right" class="flex-none text-[12px] text-3" />
      <span
        class="overflow-hidden text-ellipsis whitespace-nowrap font-[var(--font-mono)] text-[11px]"
        :class="instance.currentNodeName ? 'text-2' : 'text-3'"
      >{{ instance.currentNodeName || '等待开始' }}</span>
    </div> -->

    <div class="flex flex-col gap-[7px]">
      <div class="grid grid-cols-[32px_1fr_62px] items-center gap-[8px]">
        <span class="text-[11px] text-3">CPU</span>
        <UiMeter :value="instance.metric.cpu" :max="100" :tone="cpuTone" :height="3" />
        <span class="text-right font-[var(--font-mono)] text-[11px] text-2">{{ instance.metric.cpu.toFixed(0) }}%</span>
      </div>
      <div class="grid grid-cols-[32px_1fr_62px] items-center gap-[8px]">
        <span class="text-[11px] text-3">内存</span>
        <UiMeter
          :value="instance.metric.memoryMb"
          :max="instance.quota?.maxMemoryMB ?? Math.max(512, instance.metric.memoryMb)"
          :tone="memTone"
          :height="3"
        />
        <span class="text-right font-[var(--font-mono)] text-[11px] text-2">{{ formatMemory(instance.metric.memoryMb) }}</span>
      </div>
    </div>

    <footer class="flex items-center justify-between gap-[10px] border-t pt-[8px] [border-top-color:var(--border-subtle)]">
      <div class="flex min-w-0 items-center gap-[10px]">
        <span class="inline-flex items-center gap-[4px] whitespace-nowrap font-[var(--font-mono)] text-[11px] text-3">
          <UiIcon name="clock" />
          {{ formatDuration(elapsed) }}
        </span>
        <!-- 该运行自己打开的浏览器进程数：内存数字就是这些进程的合计 -->
        <span
          v-if="instance.metric.browserCount"
          class="inline-flex items-center gap-[4px] whitespace-nowrap font-[var(--font-mono)] text-[11px] text-3"
          title="该运行打开的浏览器进程数（内存为这些进程的合计）"
        >
          <UiIcon name="desktop" />
          {{ instance.metric.browserCount }}
        </span>
        <span
          v-if="cronText"
          class="inline-flex items-center gap-[4px] overflow-hidden text-ellipsis whitespace-nowrap font-[var(--font-mono)] text-[11px] text-3"
          :title="instance.cronExpr ?? ''"
        >
          <UiIcon name="calendar-clock" />
          {{ cronText }}
        </span>
      </div>

      <div class="flex flex-none items-center gap-[2px]">
        <UiIconButton
          v-if="instance.status === 'running'"
          icon="pause"
          size="md"
          title="暂停"
          @click="emit('pause')"
        />
        <UiIconButton
          v-if="instance.status === 'paused'"
          icon="play"
          size="md"
          title="继续"
          @click="emit('resume')"
        />
        <!-- 已经结束（成功/失败/停止）的实例不再提供「停止」 -->
        <UiIconButton
          v-if="instance.status !== 'success' && instance.status !== 'failed' && instance.status !== 'stopped'"
          icon="stop"
          size="md"
          title="停止"
          @click="emit('stop')"
        />
        <UiIconButton
          icon="align-left"
          size="md"
          title="查看日志"
          @click="emit('logs')"
        />
      </div>
    </footer>
  </article>
</template>
