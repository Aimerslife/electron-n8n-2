<script setup lang="ts">
/**
 * 状态点 —— 语义状态色的最小载体。
 * 运行中带呼吸（全应用唯一循环动画），其余为静态点。
 * Aura：色只给「状态」，点的直径 8px，配白环用于叠在头像 / 图标上。
 *
 * 颜色/尺寸是运行时数据（status / size），走内联样式；
 * 形状与圆环是静态结构，交给 UnoCSS。
 */
import type { StatusKey } from './types'

const props = withDefaults(
  defineProps<{ status: StatusKey; size?: number; ring?: boolean }>(),
  { size: 8 }
)

const COLOR: Record<StatusKey, string> = {
  running: 'var(--state-running)',
  queued: 'var(--text-tertiary)',
  paused: 'var(--state-warning)',
  success: 'var(--state-success)',
  failed: 'var(--state-danger)',
  stopped: 'var(--text-tertiary)',
  pending: 'var(--text-tertiary)',
  skipped: 'var(--text-tertiary)',
  idle: 'var(--text-tertiary)',
  warning: 'var(--state-warning)'
}

const color = computed(() => COLOR[props.status] ?? 'var(--text-tertiary)')
const pulsing = computed(() => props.status === 'running')
</script>

<template>
  <span
    class="inline-block flex-none rounded-full"
    :class="[pulsing && 'pulse', ring && '[box-shadow:0_0_0_2px_var(--surface-panel)]']"
    :style="{ width: `${size}px`, height: `${size}px`, background: color, color }"
  />
</template>
