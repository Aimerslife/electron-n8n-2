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
  <div class="ui-loading" :class="{ compact }" role="status" aria-live="polite">
    <UiIcon name="spinner" class="spin" />
    <span v-if="text">{{ text }}</span>
  </div>
</template>

<style scoped>
.ui-loading {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  flex: 1;
  padding: 32px 16px;
  font-size: 12px;
  color: var(--text-tertiary);
}

.ui-loading.compact {
  flex: none;
  justify-content: flex-start;
  padding: 10px var(--pad-panel);
  font-size: 11px;
}

.spin {
  animation: ui-loading-spin 0.9s linear infinite;
}

@keyframes ui-loading-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
