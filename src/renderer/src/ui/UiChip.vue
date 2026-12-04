<script setup lang="ts">
/**
 * 芯片。Aura 规范：
 *  - 分类标签用 **6px 圆角**（不是胶囊），中性填充 #f1f5f9 + #334155 文字，11px / 600
 *  - 分类永不按颜色编码：语义由文字承担
 *  - 选中态 = Ink 实心（Aura 的二元交互语言：tint = 被动，ink = 激活）
 *
 * 尺寸/变体的类名写成静态表：UnoCSS 只认源码里完整出现的类名，模板拼字符串扫不到。
 */
import UiIcon from './UiIcon.vue'
import type { IconName } from './icons'

withDefaults(
  defineProps<{
    active?: boolean
    size?: 'sm' | 'md'
    variant?: 'chip' | 'outline' | 'plain'
    icon?: IconName
    clickable?: boolean
    title?: string
  }>(),
  { size: 'md', variant: 'chip' }
)

const SIZE_CLASS: Record<'sm' | 'md', string> = {
  sm: 'h-[20px] px-[var(--pad-chip)] text-[11px]',
  md: 'h-[24px] px-[8px] text-[11px]'
}

const VARIANT_CLASS: Record<'chip' | 'outline' | 'plain', string> = {
  chip: 'bg-subtle text-body',
  outline: 'bg-transparent border-hairline text-body',
  plain: 'bg-transparent text-2'
}

/** 可点击时的悬停反馈：与变体绑定，静态书写才能被 UnoCSS 收集 */
const HOVER_CLASS: Record<'chip' | 'outline' | 'plain', string> = {
  chip: 'hover:bg-[var(--surface-selected)] hover:text-1',
  outline: 'hover:bg-[var(--surface-hover)] hover:border-[var(--border-strong)]',
  plain: 'hover:bg-[var(--surface-hover)] hover:text-1'
}
</script>

<template>
  <component
    :is="clickable ? 'button' : 'span'"
    class="inline-flex items-center gap-[4px] whitespace-nowrap border border-transparent rounded-[var(--r-chip)] font-600 leading-none transition-colors duration-[var(--t-fast)]"
    :class="[
      SIZE_CLASS[size],
      VARIANT_CLASS[variant],
      clickable && HOVER_CLASS[variant],
      clickable && 'cursor-pointer focus-visible:outline-1 focus-visible:outline-[var(--ring-border)] focus-visible:outline-offset-0 focus-visible:[box-shadow:0_0_0_3px_var(--ring-color)]',
      active && '!bg-[var(--surface-inverse)] !text-[var(--text-inverse)] !border-transparent hover:!bg-[var(--surface-inverse)] hover:!text-[var(--text-inverse)]'
    ]"
    :title="title"
    :type="clickable ? 'button' : undefined"
  >
    <UiIcon v-if="icon" :name="icon" />
    <slot />
  </component>
</template>
