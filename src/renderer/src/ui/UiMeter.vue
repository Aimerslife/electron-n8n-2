<script setup lang="ts">
/**
 * 细进度条：资源占用 / 任务进度。
 * 内部使用 PrimeVue ProgressBar（动画 / aria 由官方组件承担），
 * 外观按 Aura 规范通过 pt 收紧：轨道 4px、999px 圆角；
 * 填充用 Ink，只有进入 warning / danger 时才换成状态色。
 */
import { computed } from 'vue'
import ProgressBar from 'primevue/progressbar'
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

/** ProgressBar 默认 1.5rem 高、带内边距，这里用 pt 收成 4px 细条 */
const pt = computed(() => ({
  root: {
    style: {
      height: `${props.height}px`,
      background: props.showTrack ? 'var(--surface-chip)' : 'transparent',
      borderRadius: '999px',
      overflow: 'hidden',
      border: 'none'
    }
  },
  value: {
    style: {
      background: color.value,
      borderRadius: '999px',
      transition: 'width var(--t-base) var(--ease)'
    }
  }
}))
</script>

<template>
  <ProgressBar :value="pct" :show-value="false" :pt="pt" class="w-full" />
</template>
