<script setup lang="ts">
/**
 * 图标按钮。Aura 规范：28×28（紧凑）/ 30×30（工具栏），圆角 12px，图标 14–16px。
 * 激活态 = Ink 实心（Aura 的「只有一个激活信号」原则），hover = #f1f5f9。
 */
import Button from 'primevue/button'
import UiIcon from './UiIcon.vue'
import type { IconName } from './icons'

withDefaults(
  defineProps<{
    icon: IconName
    size?: 'sm' | 'md' | 'lg'
    variant?: 'ghost' | 'chip' | 'inverse' | 'outline'
    active?: boolean
    disabled?: boolean
    title?: string
    iconSize?: number
  }>(),
  { size: 'md', variant: 'ghost' }
)
</script>

<template>
  <Button class="ui-icon-btn no-drag" :class="[`s-${size}`, `v-${variant}`, { on: active }]" :title="title"
    :aria-label="title" :disabled="disabled" :text="variant === 'ghost'"
    :outlined="variant === 'outline' || variant === 'chip'" severity="contrast">
    <UiIcon :name="icon" :size="iconSize" />
  </Button>
</template>

<style scoped>
.ui-icon-btn {
  flex: none;
}

/* 覆写预设的横向 padding：图标按钮必须是正方形 */
.ui-icon-btn:deep(.p-button) {
  padding: 0;
}

.s-sm {
  width: var(--h-icon-btn-sm);
  height: var(--h-icon-btn-sm);
  font-size: var(--icon-sm);
}

.s-md {
  width: var(--h-icon-btn-md);
  height: var(--h-icon-btn-md);
  font-size: var(--icon-md);
}

.s-lg {
  width: var(--h-icon-btn-lg);
  height: var(--h-icon-btn-lg);
  font-size: var(--icon-lg);
}

/* 落在着色表面（如分段轨道）上的图标按钮不描边，只给悬停底色 */
.v-chip {
  border-color: transparent;
}

.v-inverse:deep(.p-button),
.on:deep(.p-button) {
  background: var(--surface-inverse);
  border-color: var(--surface-inverse);
  color: var(--text-inverse);
}

.on:deep(.p-button):hover {
  background: var(--surface-inverse-hover);
  border-color: var(--surface-inverse-hover);
}
</style>
