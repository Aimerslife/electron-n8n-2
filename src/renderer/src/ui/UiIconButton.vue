<script setup lang="ts">
/**
 * 图标按钮。Aura 规范：18×18（输入框内嵌）/ 24×24（紧凑）/ 28×28 / 32×32（工具栏），
 * 圆角 12px，图标 10–16px。
 * 激活态 = Ink 实心（Aura 的「只有一个激活信号」原则），hover = #f1f5f9。
 *
 * 尺寸与变体都用静态类名表：UnoCSS 在构建期扫描源码，`:class="s-${size}"` 这类拼接不会被识别。
 * 这里需要覆盖 PrimeVue 自带的 .p-button 规则，因此关键视觉加 `!` 提升优先级。
 */
import Button from 'primevue/button'
import UiIcon from './UiIcon.vue'
import type { IconName } from './icons'

const props = withDefaults(
  defineProps<{
    icon: IconName
    size?: 'xs' | 'sm' | 'md' | 'lg'
    variant?: 'ghost' | 'chip' | 'inverse' | 'outline'
    active?: boolean
    disabled?: boolean
    title?: string
    iconSize?: number
    /** 图标自身的类（加载态转圈等）：按钮只负责外框，动画得落在图标上 */
    iconClass?: string
    iconOnly?:boolean
  }>(),
  { size: 'md', variant: 'ghost' }
)

const SIZE_CLASS: Record<'xs' | 'sm' | 'md' | 'lg', string> = {
  xs: '!w-[var(--h-icon-btn-xs)] !h-[var(--h-icon-btn-xs)] !text-[var(--icon-xs)]',
  sm: '!w-[var(--h-icon-btn-sm)] !h-[var(--h-icon-btn-sm)] !text-[var(--icon-sm)]',
  md: '!w-[var(--h-icon-btn-md)] !h-[var(--h-icon-btn-md)] !text-[var(--icon-md)]',
  lg: '!w-[var(--h-icon-btn-lg)] !h-[var(--h-icon-btn-lg)] !text-[var(--icon-lg)]'
}

const VARIANT_CLASS: Record<'ghost' | 'chip' | 'inverse' | 'outline', string> = {
  ghost: '',
  // 落在着色表面（如分段轨道）上的图标按钮不描边，只给悬停底色
  chip: '!border-transparent',
  inverse: '!bg-[var(--surface-inverse)] !border-[var(--surface-inverse)] !text-[var(--text-inverse)]',
  outline: ''
}

const ACTIVE_CLASS =
  '!bg-[var(--surface-inverse)] !border-[var(--surface-inverse)] !text-[var(--text-inverse)] hover:!bg-[var(--surface-inverse-hover)] hover:!border-[var(--surface-inverse-hover)]'
</script>

<template>
  <Button
    class="ui-icon-btn no-drag flex-none !p-0"
    :class="[SIZE_CLASS[props.size], VARIANT_CLASS[props.variant], props.active && ACTIVE_CLASS]"
    :title="title"
    :aria-label="title"
    :disabled="disabled"
    :text="variant === 'ghost'"
    :outlined="variant === 'outline' || variant === 'chip'"
    severity="contrast"
    iconOnly
  >
    <UiIcon :name="icon" :size="iconSize" :class="iconClass" />
  </Button>
</template>
