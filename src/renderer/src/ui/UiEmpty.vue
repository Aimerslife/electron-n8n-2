<script setup lang="ts">
/**
 * 空状态。Aura 禁止在 chrome 里放插画与装饰图形 —— 这里只用「柔和底方块 + 线性图标」，
 * 标题走分节尺度，不抢页标题的位置。
 *
 * compact 变体只改尺寸，因此用条件类拼在同一个元素上，不再需要 .compact 后代选择器。
 */
import UiIcon from './UiIcon.vue'
import type { IconName } from './icons'

withDefaults(
  defineProps<{ title: string; description?: string; icon?: IconName; compact?: boolean }>(),
  { icon: 'inbox' }
)
</script>

<template>
  <div
    class="flex flex-col items-center justify-center gap-[8px] text-center"
    :class="compact ? 'px-[16px] py-[24px]' : 'px-[24px] py-[48px]'"
  >
    <div
      class="flex items-center justify-center mb-[8px] rounded-[var(--r-inner)] bg-recessed text-3"
      :class="compact ? 'w-[36px] h-[36px] text-[16px]' : 'w-[48px] h-[48px] text-[20px]'"
    >
      <UiIcon :name="icon" />
    </div>
    <h2 class="font-600 leading-[1.3] text-1" :class="compact ? 'text-[13px]' : 'text-[16px]'">{{ title }}</h2>
    <p
      v-if="description"
      class="m-0 max-w-[420px] leading-[1.5] text-2"
      :class="compact ? 'text-[12px]' : 'text-[13px]'"
    >{{ description }}</p>
    <div v-if="$slots.default" class="mt-[8px]"><slot /></div>
  </div>
</template>
