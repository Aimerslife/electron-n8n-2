<script setup lang="ts">
/**
 * 内联错误块。统一「图标 + 标题 + 说明 + 可选堆栈」的结构，
 * 替代各页面自己写的 .error-block / .error / .pane-error（原来有五种写法）。
 *
 * 与 UiEmpty 的分工：UiEmpty 表示「本来就没有内容」，这里表示「有内容但失败了」。
 * 字段级校验错误仍用 UiField 自带的 .error，不要用这个组件。
 */
import UiIcon from './UiIcon.vue'
import type { IconName } from './icons'

withDefaults(
  defineProps<{
    /** 数据库里的错误字段常见 null，这里统一允许，省得每个调用点写 `?? undefined` */
    title?: string | null
    message?: string | null
    /** 原始堆栈 / 响应文本：等宽、可滚动，默认折叠高度 240px */
    detail?: string | null
    icon?: IconName
    tone?: 'danger' | 'warning'
    compact?: boolean
  }>(),
  { icon: 'times-circle', tone: 'danger' }
)
</script>

<template>
  <div
    class="flex border border-hairline rounded-[var(--r-card)] mb-4"
    :class="[
      tone === 'warning'
        ? 'bg-[var(--state-warning-tint)] text-[var(--state-warning-text)]'
        : 'bg-[var(--state-danger-tint)] text-[var(--state-danger-text)]',
      compact ? 'gap-[8px] px-[10px] py-[8px]' : 'gap-[10px] px-[14px] py-[12px]'
    ]"
    role="alert"
  >
    <UiIcon
      :name="icon"
      class="flex-none mt-[1px] text-[var(--icon-md)]"
      :class="tone === 'warning' ? 'text-[var(--state-warning)]' : 'text-[var(--state-danger)]'"
    />
    <div class="flex-1 min-w-0">
      <p v-if="title" class="m-0 font-600 leading-[1.4]" :class="compact ? 'text-[11px]' : 'text-[12px]'">{{ title }}</p>
      <p v-if="message" class="mt-[2px] break-words text-[11px] leading-[1.5]">{{ message }}</p>
      <pre
        v-if="detail"
        class="mt-[8px] max-h-[240px] overflow-auto rounded-[var(--r-inner)] bg-surface px-[10px] py-[8px] whitespace-pre-wrap break-words font-[var(--font-mono)] text-[11px] leading-[1.5] text-2"
      >{{ detail }}</pre>
      <div v-if="$slots.default" class="mt-[8px]"><slot /></div>
    </div>
  </div>
</template>
