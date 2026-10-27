<script setup lang="ts">
/**
 * 主按钮。Aura 规范：
 *  - 圆角 10px（**不是胶囊** —— Aura 只有芯片/徽标/开关/进度条才是 999px）
 *  - 11px / 600，高度 22（x-sm）/ 28（sm）/ 32（md）/ 36（lg）
 *  - primary = Ink 实心（一个视图只允许一个）；secondary = 白底 hairline 描边（默认次级动作）
 *  - neutral = 中性灰实心（与主按钮并排的「常规确认」）；ghost = 无底；danger = 语义文字动作
 * 行为层直接复用 PrimeVue Button：aria / disabled / fluid / 键盘可达性都不必自己实现。
 *
 * 高度用 min-h 钉住：PrimeVue 靠 padding 撑高，字号一改高度就飘。
 * 圆角需要 `!`：PrimeVue 运行时注入的 .p-button 同权重、且在 Uno 之后。
 */
import Button from 'primevue/button'
import UiIcon from './UiIcon.vue'
import type { IconName } from './icons'

withDefaults(
  defineProps<{
    /**
     * bare：完全交给调用方的工具类（`unstyled`），用于卡片 / 列表行 / 页签这类
     * 「结构即按钮」的场景 —— 只借用 Button 的 button 语义、disabled 与键盘可达性。
     */
    variant?: 'primary' | 'secondary' | 'neutral' | 'ghost' | 'danger' | 'bare'
    /** x-sm 用于行内 / 密集工具条：比 sm 再矮一档 */
    size?: 'x-sm' | 'sm' | 'md' | 'lg'
    icon?: IconName
    loading?: boolean
    disabled?: boolean
    block?: boolean
    type?: 'button' | 'submit'
  }>(),
  { variant: 'secondary', size: 'md', type: 'button' }
)

const SIZE_CLASS: Record<'x-sm' | 'sm' | 'md' | 'lg', string> = {
  // 圆角只在这里出现一次：基础类不再写 rounded，避免两个 !rounded 互相抢
  'x-sm': 'min-h-[var(--h-btn-xs)] px-[7px] gap-[4px] !rounded-[var(--r-field)] text-[11px]',
  sm: 'min-h-[var(--h-btn-sm)] !rounded-[10px]',
  md: 'min-h-[var(--h-btn)] !rounded-[10px]',
  lg: 'min-h-[var(--h-btn-lg)] !rounded-[10px]'
}
</script>

<template>
  <Button
    class="ui-btn no-drag transition-[background,color,border-color,transform] duration-[var(--t-fast)]"
    :class="
      variant === 'bare'
        ? 'ui-btn-bare active:translate-y-0'
        : [SIZE_CLASS[size], 'whitespace-nowrap active:translate-y-[1px]']
    "
    :unstyled="variant === 'bare'"
    :type="type"
    :disabled="disabled || loading"
    :fluid="block"
    :outlined="variant === 'secondary'"
    :text="variant === 'ghost' || variant === 'danger'"
    :severity="variant === 'neutral' ? 'secondary' : variant === 'danger' ? 'danger' : undefined"
    :size="size === 'x-sm' || size === 'sm' ? 'small' : size === 'lg' ? 'large' : undefined"
  >
    <UiIcon v-if="loading" name="spinner" class="animate-spin" />
    <UiIcon v-else-if="icon" :name="icon" />
    <!-- contents：让插槽里的多个节点直接成为按钮的 flex / grid 子项，
         复合内容（图标 + 名称 + 路径）的间距与截断才不会失效 -->
    <span v-if="$slots.default" class="contents"><slot /></span>
  </Button>
</template>
