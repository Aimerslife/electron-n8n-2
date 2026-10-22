<script setup lang="ts">
/**
 * 细进度条：资源占用 / 任务进度。
 * Aura 规范：轨道 4px、999px 圆角、填充用 Ink；只有进入 warning / danger 时才换成状态色。
 */
import type { Tone } from './types'

const props = withDefaults(
  defineProps<{
    value: number
    max?: number
    tone?: Tone
    height?: number
    showTrack?: boolean
  }>(),
  { max: 100, tone: 'neutral', height: 4, showTrack: true }
)

const pct = computed(() => {
  if (!props.max) return 0
  return Math.max(0, Math.min(100, (props.value / props.max) * 100))
})

const color = computed(() => {
  switch (props.tone) {
    case 'running':
      return 'var(--state-running)'
    case 'success':
      return 'var(--state-success)'
    case 'warning':
      return 'var(--state-warning)'
    case 'danger':
      return 'var(--state-danger)'
    case 'muted':
      return 'var(--text-tertiary)'
    default:
      // Aura：进度填充就是 Ink（激活信号），不是灰色
      return 'var(--surface-inverse)'
  }
})
</script>

<template>
  <div
    class="ui-meter"
    :style="{ height: `${height}px`, background: showTrack ? 'var(--surface-chip)' : 'transparent' }"
  >
    <div class="fill" :style="{ width: `${pct}%`, background: color }" />
  </div>
</template>

<style scoped>
.ui-meter {
  width: 100%;
  border-radius: var(--r-pill);
  overflow: hidden;
}

.fill {
  height: 100%;
  border-radius: var(--r-pill);
  transition: width var(--t-base) var(--ease), background var(--t-base) var(--ease);
}
</style>
