<script setup lang="ts">
/**
 * 轻提示。Aura 里 toast 是「浮层」，所以走白底 + hairline + var(--shadow-float)
 * （阴影的两种合法用途之一：把浮层抬到平面之上），而不是反色块。
 * 彩色只出现在 16px 的状态图标上 —— 状态色是允许的例外。
 */
import { useUiStore } from '@/stores/ui'
import UiIcon from '@/ui/UiIcon.vue'
import type { IconName } from '@/ui/icons'

const ui = useUiStore()

const TONE_ICON: Record<string, IconName> = {
  neutral: 'info',
  inverse: 'info',
  muted: 'info',
  running: 'spinner',
  success: 'check-circle',
  warning: 'exclamation-triangle',
  danger: 'times-circle'
}
</script>

<template>
  <div class="toast-host">
    <TransitionGroup name="slide-up">
      <div
        v-for="toast in ui.toasts"
        :key="toast.id"
        class="toast"
        @click="ui.dismiss(toast.id)"
      >
        <span class="tone-icon" :class="`t-${toast.tone}`">
          <UiIcon :name="TONE_ICON[toast.tone] ?? TONE_ICON.neutral" />
        </span>
        <div class="content">
          <div class="message">{{ toast.message }}</div>
          <div v-if="toast.detail" class="detail">{{ toast.detail }}</div>
        </div>
      </div>
    </TransitionGroup>
  </div>
</template>

<style scoped>
.toast-host {
  position: fixed;
  right: 16px;
  bottom: calc(var(--h-statusbar) + 16px);
  z-index: var(--z-toast);
  display: flex;
  flex-direction: column;
  gap: 8px;
  pointer-events: none;
}

.toast {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  max-width: 380px;
  padding: 12px 14px;
  border: 1px solid var(--border-default);
  border-radius: var(--r-card);
  background: var(--surface-panel);
  box-shadow: var(--shadow-float);
  color: var(--text-body);
  font-size: 12px;
  cursor: pointer;
  pointer-events: auto;
}

.tone-icon {
  flex: none;
  font-size: var(--icon-md);
  line-height: 1.4;
  color: var(--text-secondary);
}

.t-running {
  color: var(--state-running);
}
.t-success {
  color: var(--state-success);
}
.t-warning {
  color: var(--state-warning);
}
.t-danger {
  color: var(--state-danger);
}

.content {
  min-width: 0;
}

.message {
  font-weight: 500;
  color: var(--text-primary);
}

.detail {
  margin-top: 4px;
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-secondary);
  word-break: break-all;
}
</style>
