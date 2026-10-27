<script setup lang="ts">
/**
 * 轻提示。Aura 里 toast 是「浮层」，所以走白底 + hairline + var(--shadow-float)
 * （阴影的两种合法用途之一：把浮层抬到平面之上），而不是反色块。
 * 彩色只出现在 16px 的状态图标上 —— 状态色是允许的例外。
 *
 * 图标配色写静态表：`:class="t-${tone}"` 这种拼接 UnoCSS 扫不到。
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

const TONE_COLOR: Record<string, string> = {
  neutral: 'text-2',
  inverse: 'text-2',
  muted: 'text-2',
  running: 'text-[var(--state-running)]',
  success: 'text-[var(--state-success)]',
  warning: 'text-[var(--state-warning)]',
  danger: 'text-[var(--state-danger)]'
}
</script>

<template>
  <div
    class="pointer-events-none fixed right-[16px] bottom-[calc(var(--h-statusbar)+16px)] z-[var(--z-toast)] flex flex-col gap-[8px]"
  >
    <TransitionGroup name="slide-up">
      <div
        v-for="toast in ui.toasts"
        :key="toast.id"
        class="pointer-events-auto flex max-w-[380px] cursor-pointer items-start gap-[10px] border border-hairline rounded-[var(--r-card)] bg-surface px-[14px] py-[12px] text-[12px] text-body shadow-[var(--shadow-float)]"
        @click="ui.dismiss(toast.id)"
      >
        <span class="flex-none text-[var(--icon-md)] leading-[1.4]" :class="TONE_COLOR[toast.tone] ?? 'text-2'">
          <UiIcon :name="TONE_ICON[toast.tone] ?? TONE_ICON.neutral" />
        </span>
        <div class="min-w-0">
          <div class="font-500 text-1">{{ toast.message }}</div>
          <div v-if="toast.detail" class="mt-[4px] break-all font-[var(--font-mono)] text-[11px] text-2">{{ toast.detail }}</div>
        </div>
      </div>
    </TransitionGroup>
  </div>
</template>
