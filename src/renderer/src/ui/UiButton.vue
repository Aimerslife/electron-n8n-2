<script setup lang="ts">
/**
 * 主按钮。Aura 规范：
 *  - 圆角 8px（**不是胶囊** —— Aura 只有芯片/徽标/开关/进度条才是 999px）
 *  - 11px / 600，高度 22（x-sm）/ 28（sm）/ 32（md）/ 36（lg）
 *  - primary = Ink 实心（一个视图只允许一个）；secondary = 白底 hairline 描边（默认次级动作）
 *  - neutral = 中性灰实心（与主按钮并排的「常规确认」）；ghost = 无底；danger = 语义文字动作
 * 行为层直接复用 PrimeVue Button：aria / disabled / fluid / 键盘可达性都不必自己实现。
 */
import Button from 'primevue/button'
import UiIcon from './UiIcon.vue'
import type { IconName } from './icons'

withDefaults(
  defineProps<{
    variant?: 'primary' | 'secondary' | 'neutral' | 'ghost' | 'danger'
    /** x-sm 用于行内 / 密集工具条：比 sm 再矮 6px、字号小 1px */
    size?: 'x-sm' | 'sm' | 'md' | 'lg'
    icon?: IconName
    loading?: boolean
    disabled?: boolean
    block?: boolean
    type?: 'button' | 'submit'
  }>(),
  { variant: 'secondary', size: 'md', type: 'button' }
)
</script>

<template>
  <Button
    class="ui-btn no-drag"
    :class="{ 'ui-btn-xs': size === 'x-sm' }"
    :type="type"
    :disabled="disabled || loading"
    :fluid="block"
    :outlined="variant === 'secondary'"
    :text="variant === 'ghost' || variant === 'danger'"
    :severity="variant === 'neutral' ? 'secondary' : variant === 'danger' ? 'danger' : undefined"
    :size="size === 'x-sm' || size === 'sm' ? 'small' : size === 'lg' ? 'large' : undefined"
  >
    <UiIcon v-if="loading" name="spinner" class="spin" />
    <UiIcon v-else-if="icon" :name="icon" />
    <span v-if="$slots.default" class="label"><slot /></span>
  </Button>
</template>

<style scoped>
/* PrimeVue 已经给出底色 / 描边 / 圆角 / 字重，这里只补齐 Aura 的细节与动效 */
.ui-btn :deep(.p-button-label) {
  font-weight: 600;
}

.ui-btn {
  border-radius: 10px;
  /* 高度由令牌统一：以前完全靠 PrimeVue 的 padding 撑，字号一变高度就跟着飘 */
  min-height: var(--h-btn);
  transition: background var(--t-fast) var(--ease), color var(--t-fast) var(--ease),
    border-color var(--t-fast) var(--ease), transform var(--t-fast) var(--ease);
}

/* PrimeVue 的尺寸类挂在同一个根元素上 */
.ui-btn.p-button-sm {
  min-height: var(--h-btn-sm);
}

.ui-btn.p-button-lg {
  min-height: var(--h-btn-lg);
}

/* x-sm：比 sm 再矮一档，用于行内操作与密集工具条（字号已到 11px 下限，不再下调）。
   选择器带上 .p-button（与 base.css 的 html[data-theme] .p-button 同权重以上），
   否则全局的控件字号会把这里覆盖回去。 */
.ui-btn.ui-btn-xs.p-button {
  min-height: var(--h-btn-xs);
  padding: 0 7px;
  gap: 4px;
  border-radius: var(--r-field);
  font-size: var(--fs-control-sm);
}

/* 按下时下沉 1px —— Aura 规定的按压反馈，不用缩放 */
.ui-btn:not(:disabled):active {
  transform: translateY(1px);
}

.label {
  display: inline-block;
  white-space: nowrap;
}

.spin {
  animation: ui-spin 0.9s linear infinite;
}

@keyframes ui-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
