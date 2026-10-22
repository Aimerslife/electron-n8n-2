<script setup lang="ts">
/**
 * 徽标（状态胶囊）。Aura 规范：
 *  - 999px 胶囊，11px / 600，padding 3px 8px
 *  - 成对配色：柔和 tint 作底 + 同色系深色作字（success / info / warning / danger）
 *  - 语义色只允许出现在这里、状态点、进度条与图表上，绝不染按钮底色或面板背景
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
</script>

<template>
  <span class="ui-badge" :class="[`t-${tone}`, `s-${size}`]">
    <UiIcon v-if="icon" :name="icon" />
    <slot />
  </span>
</template>

<style scoped>
.ui-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  border: 1px solid transparent;
  border-radius: var(--r-pill);
  font-weight: 600;
  line-height: 1;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.s-sm {
  height: 18px;
  padding: 0 6px;
  font-size: 11px;
}
.s-md {
  height: 20px;
  padding: 0 8px;
  font-size: 11px;
}

.t-neutral {
  background: var(--surface-chip);
  color: var(--text-secondary);
}
.t-muted {
  background: transparent;
  border-color: var(--border-default);
  color: var(--text-tertiary);
}
.t-inverse {
  background: var(--surface-inverse);
  color: var(--text-inverse);
}

/* 状态色：tint 底 + 加深字（Aura 的成对约定） */
.t-running {
  background: var(--state-running-tint);
  color: var(--state-running-text);
}
.t-success {
  background: var(--state-success-tint);
  color: var(--state-success-text);
}
.t-warning {
  background: var(--state-warning-tint);
  color: var(--state-warning-text);
}
.t-danger {
  background: var(--state-danger-tint);
  color: var(--state-danger-text);
}
</style>
