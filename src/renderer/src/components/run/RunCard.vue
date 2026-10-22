<script setup lang="ts">
/**
 * 运行实例卡片。
 * 语义状态色的允许载体：左侧 3px 状态竖条 + 状态徽标 + 资源细条；
 * 失败态额外加 1px 红色描边与感叹号徽标（对应开发文档的硬性要求）。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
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
  <article class="run-card" :class="[`st-${instance.status}`, { over: instance.overQuota }]">
    <span class="stripe" :style="{ background: `var(--state-${TONE[instance.status] === 'neutral' ? 'idle' : TONE[instance.status]})` }" />

    <header class="head">
      <div class="titles">
        <h3 class="name">{{ instance.projectName }}</h3>
        <span v-if="instance.workflowName !== instance.projectName" class="wf">
          {{ instance.workflowName }}
        </span>
      </div>

      <div class="head-right">
        <UiBadge v-if="instance.overQuota" tone="warning" icon="exclamation-triangle" size="sm">
          超限
        </UiBadge>
        <UiBadge :tone="TONE[instance.status]" size="sm">
          <UiStatusDot :status="instance.status" :size="6" />
          {{ STATUS_LABEL[instance.status] }}
        </UiBadge>
      </div>
    </header>

    <div class="current-node">
      <UiIcon name="arrow-down-right" class="arrow" />
      <span v-if="instance.currentNodeName" class="node-name">{{ instance.currentNodeName }}</span>
      <span v-else class="node-name muted">等待开始</span>
    </div>

    <div class="metrics">
      <div class="metric">
        <span class="label">CPU</span>
        <UiMeter :value="instance.metric.cpu" :max="100" :tone="cpuTone" :height="3" />
        <span class="value mono">{{ instance.metric.cpu.toFixed(0) }}%</span>
      </div>
      <div class="metric">
        <span class="label">内存</span>
        <UiMeter
          :value="instance.metric.memoryMb"
          :max="instance.quota?.maxMemoryMB ?? Math.max(512, instance.metric.memoryMb)"
          :tone="memTone"
          :height="3"
        />
        <span class="value mono">{{ formatMemory(instance.metric.memoryMb) }}</span>
      </div>
    </div>

    <footer class="foot">
      <div class="meta">
        <span class="mono meta-item">
          <UiIcon name="clock" />
          {{ formatDuration(elapsed) }}
        </span>
        <!-- 该运行自己打开的浏览器进程数：内存数字就是这些进程的合计 -->
        <span
          v-if="instance.metric.browserCount"
          class="mono meta-item"
          title="该运行打开的浏览器进程数（内存为这些进程的合计）"
        >
          <UiIcon name="desktop" />
          {{ instance.metric.browserCount }}
        </span>
        <span v-if="cronText" class="cron mono" :title="instance.cronExpr ?? ''">
          <UiIcon name="calendar-clock" />
          {{ cronText }}
        </span>
      </div>

      <div class="ops">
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
        <UiIconButton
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

<style scoped>
.run-card {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px 14px 12px 16px;
  border: 1px solid var(--border-default);
  border-radius: var(--r-card);
  background: var(--surface-panel);
  box-shadow: var(--shadow-1);
  overflow: hidden;
  transition: transform var(--t-base) var(--ease), box-shadow var(--t-base) var(--ease),
    border-color var(--t-base) var(--ease);
}

.run-card:hover {
  transform: translateY(-2px);
  box-shadow: var(--shadow-2);
}

.stripe {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 3px;
}

/* 失败态：红描边 + 感叹号徽标（文档硬性要求） */
.run-card.st-failed {
  border-color: var(--state-danger);
}

.run-card.st-paused {
  opacity: 0.82;
}

.run-card.over {
  border-color: var(--state-warning);
}

.head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}

.titles {
  min-width: 0;
}

.name {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.wf {
  display: block;
  margin-top: 2px;
  font-size: 11px;
  color: var(--text-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.head-right {
  display: flex;
  align-items: center;
  gap: 5px;
  flex: none;
}

.current-node {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  padding: 6px 8px;
  border-radius: var(--r-btn);
  background: var(--surface-sunken);
}

.arrow {
  flex: none;
  font-size: 12px;
  color: var(--text-tertiary);
}

.node-name {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.node-name.muted {
  color: var(--text-tertiary);
}

.metrics {
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.metric {
  display: grid;
  grid-template-columns: 32px 1fr 62px;
  align-items: center;
  gap: 8px;
}

.metric .label {
  font-size: 11px;
  color: var(--text-tertiary);
}

.metric .value {
  font-size: 11px;
  color: var(--text-secondary);
  text-align: right;
}

.foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding-top: 8px;
  border-top: 1px solid var(--border-subtle);
}

.meta {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.meta-item,
.cron {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--text-tertiary);
  white-space: nowrap;
}

.cron {
  overflow: hidden;
  text-overflow: ellipsis;
}

.ops {
  display: flex;
  align-items: center;
  gap: 2px;
  flex: none;
}
</style>
