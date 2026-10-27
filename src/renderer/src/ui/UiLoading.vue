<script setup lang="ts">
/**
 * 加载态。统一「转圈 + 说明文字」的呈现，替代各页面自己写的 .loading / .loading-more。
 *
 * 两种形态：
 * - 默认：块级，flex: 1 占满父容器并居中，用于页面 / 面板首屏
 * - compact：行内，左对齐、紧凑内边距，用于「加载更多」这类追加场景
 */
import UiIcon from './UiIcon.vue'

withDefaults(defineProps<{ text?: string; compact?: boolean }>(), { text: '' })
</script>

<template>
  <div
    class="flex items-center gap-[8px] text-3"
    :class="compact
      ? 'flex-none justify-start py-[10px] px-[var(--pad-panel)] text-[11px]'
      : 'flex-1 justify-center py-[32px] px-[16px] text-[12px]'"
    role="status"
    aria-live="polite"
  >
    <UiIcon name="spinner" class="animate-spin" />
    <span v-if="text">{{ text }}</span>
  </div>
</template>
