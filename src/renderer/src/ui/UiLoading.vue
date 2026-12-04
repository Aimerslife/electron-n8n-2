<script setup lang="ts">
/**
 * 加载态。统一「转圈 + 说明文字」的呈现，替代各页面自己写的 .loading / .loading-more。
 *
 * 三种形态：
 * - 默认：块级，flex: 1 占满父容器并居中，用于页面 / 面板首屏
 * - compact：行内，左对齐、紧凑内边距，用于「加载更多」这类追加场景
 * - overlay：整页遮罩层（scrim + 模糊 + 居中卡片），用于「启动锁」这类
 *   挡指针的全屏等待。overlay 与卡片文案通过 slots 组合：默认插槽放正文，
 *   hint 插槽放次要说明行。
 */
import UiIcon from './UiIcon.vue'

withDefaults(defineProps<{ text?: string; compact?: boolean; overlay?: boolean }>(), {
  text: ''
})
</script>

<template>
  <div
    v-if="overlay"
    class="absolute inset-0 z-40 flex items-center justify-center bg-[var(--surface-scrim)] backdrop-blur-[3px]"
    role="status"
    aria-live="polite"
    @click.stop
    @mousedown.stop
    @mouseup.stop
    @keydown.stop
    @contextmenu.stop
    @wheel.stop
    @touchstart.stop
    @touchmove.stop
  >
    <div
      class="flex items-center gap-[var(--pad-panel-sm)] rounded-[var(--r-card)] border border-hairline bg-surface px-[18px] py-[var(--pad-panel-md)] shadow-[var(--shadow-float)]"
    >
      <UiIcon name="spinner" size="16" class="animate-spin text-1 flex-none" />
      <span class="text-[13px] font-500 text-1">
        <slot>{{ text }}</slot>
      </span>
      <span v-if="$slots.hint" class="text-[11px] text-3"><slot name="hint" /></span>
    </div>
  </div>
  <div
    v-else
    class="flex items-center gap-[8px] text-3"
    :class="compact
      ? 'flex-none justify-start py-[var(--pad-panel-sm)] px-[var(--pad-panel)] text-[11px]'
      : 'flex-1 justify-center py-[32px] px-[16px] text-[12px]'"
    role="status"
    aria-live="polite"
  >
    <UiIcon name="spinner" class="animate-spin" />
    <span v-if="text">{{ text }}</span>
  </div>
</template>
