<script setup lang="ts">
/**
 * 分段控件 —— Aura 的「模式切换」首选载体（优于 Tab，且绝不用下拉代替）。
 * 规范：轨道 #f1f5f9 + 8px 圆角 + 3px 内边距；激活段是**白底 + 耳语阴影**（把控件从
 * 着色轨道上抬起来，这是 Aura 允许阴影的两种场景之一），文字转 Ink / 600。
 *
 * 基于 PrimeVue SelectButton：它的 `#option` 插槽允许自定义段内容，图标与计数因此不会丢。
 * 主题只给了 root.borderRadius，轨道底色 / 段高 / 白底激活段都靠带 `!` 的后代变体覆盖
 * （主题是运行时注入、在 Uno 之后，同权重会被压回去）。
 */
import SelectButton from 'primevue/selectbutton'
import UiIcon from './UiIcon.vue'
import type { SegmentItem } from './types'
import type { IconName } from './icons'

withDefaults(
  defineProps<{
    items: SegmentItem[]
    modelValue?: string
    size?: 'sm' | 'md'
    block?: boolean
  }>(),
  { size: 'md' }
)

const emit = defineEmits<{ 'update:modelValue': [value: string] }>()

/** 段高/横向内边距按尺寸分档；其余视觉在基础类里统一覆盖 */
const SIZE_CLASS: Record<'sm' | 'md', string> = {
  sm: '[&_.p-togglebutton]:!h-[21px] [&_.p-togglebutton]:!px-[4px]',
  md: '[&_.p-togglebutton]:!h-[25px] [&_.p-togglebutton]:!px-[8px]'
}

/** SelectButton 的根与段都带预设底色/描边，必须逐条压回去 */
const BASE_CLASS = [
  '!gap-0 !p-[3px] !border-0 !rounded-[var(--r-field)] !bg-subtle',
  '[&_.p-togglebutton]:!m-0 [&_.p-togglebutton]:!min-h-0 [&_.p-togglebutton]:!border-0',
  /* 所有段一律透明：选中态只靠文字/图标转 Ink 表达，避免轨道内部再出现一层白底圆角块 */
  '[&_.p-togglebutton]:!bg-transparent',
  // '[&_.p-togglebutton]:!items-center [&_.p-togglebutton]:!justify-center',
  '[&_.p-togglebutton]:!rounded-[var(--r-inner)]',
  '[&_.p-togglebutton]:!gap-[2px] [&_.p-togglebutton]:!whitespace-nowrap',
  '[&_.p-togglebutton]:!py-0.5 [&_.p-togglebutton]:!text-[11px] [&_.p-togglebutton]:!font-500',
  '[&_.p-togglebutton]:!leading-none [&_.p-togglebutton]:!text-[var(--text-secondary)]',
  '[&_.p-togglebutton]:!shadow-none [&_.p-togglebutton]:!transition-colors',
  '[&_.p-togglebutton]:!duration-[var(--t-fast)]',
  // 根元素 overflow:hidden 会裁掉溢出内容：允许 content 收缩，让 label 截断而不是把计数挤出段外
  '[&_.p-togglebutton-content]:!min-w-0',
  '[&_.p-togglebutton:not(.p-togglebutton-checked):hover]:!text-[var(--text-primary)]',
  '[&_.p-togglebutton-checked]:!font-600',
  '[&_.p-togglebutton-checked]:!text-[var(--text-primary)]'
]
</script>

<template>
  <SelectButton
    :model-value="modelValue"
    :options="items"
    option-value="value"
    option-label="label"
    option-disabled="disabled"
    :allow-empty="false"
    :class="[
      BASE_CLASS,
      SIZE_CLASS[size],
      block
        ? '!flex !w-full [&_.p-togglebutton]:!flex-1'
        : // 默认按内容宽排列：段一旦可收缩，窄容器里最后一项会被压到只剩一两个字宽（文字竖排）
          '!inline-flex !max-w-full [&_.p-togglebutton]:!shrink-0'

    ]"
    @update:model-value="emit('update:modelValue', $event as string)"
  >
    <template #option="{ option }">
      <UiIcon v-if="option.icon" :name="option.icon as IconName" />
      <span class="min-w-0 truncate">{{ option.label }}</span>
      <span v-if="option.count !== undefined" class="shrink-0 text-[11px] font-600 tabular opacity-70">{{ option.count }}</span>
    </template>
  </SelectButton>
</template>
