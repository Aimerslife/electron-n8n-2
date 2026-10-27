<script setup lang="ts">
/**
 * 下拉选择。改用 PrimeVue Select：虚拟滚动、键盘导航、浮层自动避让与翻转、
 * 以及 aria 组合框语义，都是自研版本没有的（自研版在滚动容器里会错位）。
 * 外观 100% 来自 design/primevue.ts 的预设：触发器 8px 圆角 + hairline，
 * 浮层 8px + var(--shadow-2)，选项 6px 圆角。
 *
 * 触发器高度钉在输入框的同一档：PrimeVue 只靠 padding 撑高，
 * 字号缩放后与 UiInput 并排会出现 2–4px 的高低差。
 * 反色态的深层覆盖用 Uno 的 [&_...] 变体（等价于原来的 :deep），
 * 但根节点自身的颜色用 `!` 保证压过 PrimeVue 运行时注入的 .p-select 规则。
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

const SIZE_CLASS: Record<'sm' | 'md', string> = {
  sm: 'h-[var(--h-input-sm)]',
  md: 'h-[var(--h-input)]'
}

const INVERSE_CLASS =
  '!bg-[var(--surface-inverse)] !border-[var(--surface-inverse)] !text-[var(--text-inverse)] [&_.p-select-label]:!text-[var(--text-inverse)] [&_.p-select-dropdown]:!text-[var(--text-inverse)]'
</script>

<template>
  <Select
    class="ui-select no-drag min-w-0 items-center [&_.p-select-dropdown]:!w-[20px] [&_.p-select-dropdown]:!justify-center"
    :class="[SIZE_CLASS[props.size ?? 'md'], block && 'w-full', inverse && INVERSE_CLASS]"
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
