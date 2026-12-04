<script setup lang="ts">
/**
 * 主按钮。Aura 规范：
 *  - 圆角 8px（**不是胶囊** —— Aura 只有芯片/徽标/开关/进度条才是 999px）
 *  - 12px / 600，高度 26（x-sm）/ 32（sm）/ 36（md）/ 40（lg）
 *  - primary = Ink 实心（一个视图只允许一个）；secondary = 白底 hairline 描边（默认次级动作）
 *  - neutral = 中性灰实心（与主按钮并排的「常规确认」）；ghost = 无底；danger = 语义文字动作
 * 行为层直接复用 PrimeVue Button：aria / disabled / fluid / 键盘可达性都不必自己实现。
 */
import Button from 'primevue/button'
import UiIcon from './UiIcon.vue'
import type { IconName } from './icons'

withDefaults(
  defineProps<{
    /**
     * bare = 完全由调用方给类名（表格行、导航块、芯片式按钮）。
     * 这条分支渲染原生 <button>，因为 PrimeVue 会把插槽内容再包一层 `.p-button-label`，
     * 调用方的 grid/flex 布局会被这层 span 打断。
     */
    variant?: 'primary' | 'secondary' | 'neutral' | 'ghost' | 'danger' | 'bare'
    size?: 'x-sm' | 'sm' | 'md' | 'lg'
    icon?: IconName
    loading?: boolean
    disabled?: boolean
    block?: boolean
    type?: 'button' | 'submit'
  }>(),
  { variant: 'secondary', size: 'md', type: 'button' }
)

// bare 分支渲染原生 <button>，title 由调用方经透传传入；把它镜像成 aria-label，
// 让纯图标 bare 按钮（如设置页环境变量的编辑/删除）也有可访问名
const attrs = useAttrs()
const bareLabel = computed(() => (typeof attrs.title === 'string' ? attrs.title : undefined))
</script>

<template>
  <!-- bare：外观全部交给调用方，只有行为（disabled / loading / 图标）在这里统一 -->
  <button
    v-if="variant === 'bare'"
    type="button"
    class="no-drag"
    :aria-label="bareLabel"
    :disabled="disabled || loading"
  >
    <UiIcon v-if="loading" name="spinner" class="spin" />
    <UiIcon v-else-if="icon" :name="icon" />
    <slot />
  </button>

  <Button
    v-else
    class="ui-btn no-drag"
    :class="size === 'x-sm' && 'btn-xs'"
    :type="type"
    :disabled="disabled || loading"
    :fluid="block"
    :outlined="variant === 'secondary'"
    :text="variant === 'ghost' || variant === 'danger'"
    :severity="variant === 'neutral' ? 'secondary' : variant === 'danger' ? 'danger' : undefined"
    :size="size === 'sm' || size === 'x-sm' ? 'small' : size === 'lg' ? 'large' : undefined"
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

/* x-sm：比 small 再矮一档，用于工具栏内的次级动作。
   注意：类名绝不能用 size- 前缀加档位（如 size- 前缀 + xs）——UnoCSS 扫描整个文件文本，
   会把它当内置 size-* 工具类生成 width+height:20rem，把按钮撑成 320px 方块 */
.ui-btn.btn-xs {
  min-height: var(--h-btn-xs);
  padding-inline: 7px;
  font-size: 11px;
}

.ui-btn.p-button-lg {
  min-height: var(--h-btn-lg);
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
