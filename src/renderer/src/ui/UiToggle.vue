<script setup lang="ts">
/**
 * 开关。改用 PrimeVue ToggleSwitch：键盘可达、aria role=switch、滑块位移动画。
 * Aura 规范：32×18 轨道 + 14px 白钮，关闭态轨道 #cbd5e1，开启态 Ink（暗色下反转）。
 */
import ToggleSwitch from 'primevue/toggleswitch'

defineProps<{ modelValue?: boolean; disabled?: boolean; label?: string }>()
const emit = defineEmits<{ 'update:modelValue': [value: boolean] }>()
</script>

<template>
  <ToggleSwitch
    class="ui-toggle no-drag flex-none"
    :model-value="!!modelValue"
    :disabled="disabled"
    :title="label"
    :aria-label="label"
    @update:model-value="emit('update:modelValue', $event)"
  />
</template>
