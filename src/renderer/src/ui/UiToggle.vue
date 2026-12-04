<script setup lang="ts">
/**
 * 开关。改用 PrimeVue ToggleSwitch：键盘可达、aria role=switch、滑块位移动画。
 * Aura 规范：32×18 轨道 + 14px 白钮，关闭态轨道 #cbd5e1，开启态 Ink（暗色下反转）。
 *
 * label 默认只做 title / aria-label（大量调用点是「左侧字段名 + 右侧开关」的布局，
 * 开关自带可见文字会重复）。需要开关旁直接显示文字时传 show-label。
 */
import ToggleSwitch from 'primevue/toggleswitch'

const props = defineProps<{
  modelValue?: boolean
  disabled?: boolean
  label?: string
  /** 在开关右侧渲染可见文字（并支持点击文字切换） */
  showLabel?: boolean
}>()
const emit = defineEmits<{ 'update:modelValue': [value: boolean] }>()

function toggle(): void {
  if (props.disabled) return
  emit('update:modelValue', !props.modelValue)
}
</script>

<template>
  <div class="ui-toggle-wrap no-drag inline-flex flex-none items-center gap-[var(--pad-chip)]">
    <ToggleSwitch
      class="ui-toggle flex-none"
      :model-value="!!modelValue"
      :disabled="disabled"
      :title="label"
      :aria-label="label"
      @update:model-value="emit('update:modelValue', $event)"
    />
    <span
      v-if="showLabel && label"
      class="select-none text-[11px] leading-none text-2"
      :class="disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'"
      @click="toggle"
    >
      {{ label }}
    </span>
  </div>
</template>
