<script setup lang="ts">
/**
 * 下拉选择。改用 PrimeVue Select：虚拟滚动、键盘导航、浮层自动避让与翻转、
 * 以及 aria 组合框语义，都是自研版本没有的（自研版在滚动容器里会错位）。
 * 外观 100% 来自 design/primevue.ts 的预设：触发器 8px 圆角 + hairline，
 * 浮层 8px + var(--shadow-2)，选项 6px 圆角。
 */
import Select from 'primevue/select'
import { useI18n } from 'vue-i18n'
import type { SelectOption } from './types'

const props = defineProps<{
  modelValue?: string
  options: SelectOption[]
  placeholder?: string
  size?: 'sm' | 'md'
  disabled?: boolean
  block?: boolean
  /** 反色触发器：用于画布 / 深色工具条上的主选择 */
  inverse?: boolean
}>()

const { t } = useI18n()

/** 未显式传入占位文案时回退到当前语言的通用词条 */
const placeholderText = computed(() => props.placeholder ?? t('common.pleaseSelect'))

const emit = defineEmits<{ 'update:modelValue': [value: string] }>()
</script>

<template>
  <Select
    class="ui-select no-drag"
    :class="[`s-${size ?? 'md'}`, { block, inverse }]"
    :model-value="modelValue"
    :options="options"
    option-label="label"
    option-value="value"
    :option-disabled="(option: SelectOption) => !!option.disabled"
    :placeholder="placeholderText"
    :disabled="disabled"
    :fluid="block"
    :size="size === 'sm' ? 'small' : undefined"
    @update:model-value="emit('update:modelValue', $event)"
  />
</template>

<style scoped>
.ui-select {
  min-width: 0;
}

/* 触发器高度钉在输入框的同一档：PrimeVue 只靠 padding 撑高，
   字号缩放后与 UiInput 并排会出现 2–4px 的高低差。 */
.ui-select.s-sm {
  height: var(--h-input-sm);
}

.ui-select.s-md {
  height: var(--h-input);
}

.ui-select.block {
  width: 100%;
}

/* 反色触发器：画布工具条上的主选择，用 Ink 实心与画布拉开层次 */
.inverse :deep(.p-select) {
  background: var(--surface-inverse);
  border-color: var(--surface-inverse);
  color: var(--text-inverse);
}

.inverse :deep(.p-select-label),
.inverse :deep(.p-select-dropdown) {
  color: var(--text-inverse);
}
</style>
