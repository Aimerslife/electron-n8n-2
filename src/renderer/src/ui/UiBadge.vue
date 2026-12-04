<script setup lang="ts">
/**
 * 徽标（状态胶囊）。Aura 规范：
 *  - 999px 胶囊，11px / 600，padding 3px 8px
 *  - 成对配色：柔和 tint 作底 + 同色系深色作字（success / info / warning / danger）
 *  - 语义色只允许出现在这里、状态点、进度条与图表上，绝不染按钮底色或面板背景
 *
 * 配色写成静态类名表：UnoCSS 只识别源码中完整出现的类名。
 */
import UiIcon from './UiIcon.vue'
import type { IconName } from './icons'
import type { Tone } from './types'

withDefaults(
  defineProps<{
    tone?: Tone
    icon?: IconName
    size?: 'sm' | 'md'
  }>(),
  { tone: 'neutral', size: 'md' }
)

const SIZE_CLASS: Record<'sm' | 'md', string> = {
  sm: 'h-[18px] px-[var(--pad-chip)] text-[11px]',
  md: 'h-[20px] px-[8px] text-[11px]'
}

/** 状态色成对使用（tint 底 + text 字），与 tokens.css 的 --state-* 一一对应 */
const TONE_CLASS: Record<Tone, string> = {
  neutral: 'bg-subtle text-2',
  muted: 'bg-transparent !border-hairline text-3',
  inverse: 'bg-[var(--surface-inverse)] text-[var(--text-inverse)]',
  running: 'bg-[var(--state-running-tint)] text-[var(--state-running-text)]',
  success: 'bg-[var(--state-success-tint)] text-[var(--state-success-text)]',
  warning: 'bg-[var(--state-warning-tint)] text-[var(--state-warning-text)]',
  danger: 'bg-[var(--state-danger-tint)] text-[var(--state-danger-text)]'
}
</script>

<template>
  <span
    class="inline-flex items-center gap-[4px] whitespace-nowrap border border-transparent rounded-full font-600 leading-none tabular"
    :class="[SIZE_CLASS[size], TONE_CLASS[tone]]"
  >
    <UiIcon v-if="icon" :name="icon" />
    <slot />
  </span>
</template>
