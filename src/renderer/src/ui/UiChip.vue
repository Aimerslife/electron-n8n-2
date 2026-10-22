<script setup lang="ts">
/**
 * 芯片。Aura 规范：
 *  - 分类标签用 **6px 圆角**（不是胶囊），中性填充 #f1f5f9 + #334155 文字，11px / 600
 *  - 分类永不按颜色编码：语义由文字承担
 *  - 选中态 = Ink 实心（Aura 的二元交互语言：tint = 被动，ink = 激活）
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
</script>

<template>
  <component
    :is="clickable ? 'button' : 'span'"
    class="ui-chip"
    :class="[`s-${size}`, `v-${variant}`, { active, clickable }]"
    :title="title"
    :type="clickable ? 'button' : undefined"
  >
    <UiIcon v-if="icon" :name="icon" />
    <slot />
  </component>
</template>

<style scoped>
.ui-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  border: 1px solid transparent;
  /* Aura：芯片 6px，按钮 8px，卡片 12px —— 绝不使用胶囊按钮/胶囊芯片 */
  border-radius: var(--r-chip);
  font-weight: 600;
  line-height: 1;
  white-space: nowrap;
  transition: background var(--t-fast) var(--ease), color var(--t-fast) var(--ease),
    border-color var(--t-fast) var(--ease);
}

/* 高度必须容得下 13px 的图标下限，否则图标会被压成灰糊 */
.s-sm {
  height: 20px;
  padding: 0 6px;
  font-size: 11px;
}
.s-md {
  height: 24px;
  padding: 0 8px;
  font-size: 11px;
}

.clickable {
  cursor: pointer;
}

.clickable:focus-visible {
  outline: 1px solid var(--ring-border);
  outline-offset: 0;
  box-shadow: 0 0 0 3px var(--ring-color);
}

.v-chip {
  background: var(--surface-chip);
  color: var(--text-body);
}
.v-chip.clickable:hover {
  background: var(--surface-selected);
  color: var(--text-primary);
}

/* 可移除芯片：白底 + hairline */
.v-outline {
  background: transparent;
  border-color: var(--border-default);
  color: var(--text-body);
}
.v-outline.clickable:hover {
  background: var(--surface-hover);
  border-color: var(--border-strong);
}

.v-plain {
  background: transparent;
  color: var(--text-secondary);
}
.v-plain.clickable:hover {
  background: var(--surface-hover);
  color: var(--text-primary);
}

.active,
.active:hover {
  background: var(--surface-inverse);
  color: var(--text-inverse);
  border-color: transparent;
}
</style>
