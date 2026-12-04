<script setup lang="ts">
/**
 * 内联错误块（内部使用 PrimeVue Message 外壳）。
 * 统一「图标 + 标题 + 说明 + 可选堆栈」的结构，通过 #container 槽位接管内容，
 * 底色/文字色仍走我们的 state-tint 语义变量，保证全站一致。
 *
 * 与 UiEmpty 的分工：UiEmpty 表示「本来就没有内容」，这里表示「有内容但失败了」。
 * 字段级校验错误仍用 UiField 自带的 .error，不要用这个组件。
 */
import { computed } from 'vue'
import Message from 'primevue/message'
import UiIcon from './UiIcon.vue'
import type { IconName } from './icons'

const props = withDefaults(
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

const severity = computed(() => (props.tone === 'warning' ? 'warn' : 'error'))

/** Message 默认用 PrimeVue 语义色，这里改写为我们的 state-tint 体系 */
const pt = computed(() => ({
  root: {
    style: {
      background: props.tone === 'warning' ? 'var(--state-warning-tint)' : 'var(--state-danger-tint)',
      color: props.tone === 'warning' ? 'var(--state-warning-text)' : 'var(--state-danger-text)',
      borderColor: 'transparent'
    }
  }
}))
</script>

<template>
  <Message :severity="severity" :pt="pt" class="w-full !mb-4" role="alert">
    <template #container>
      <div
        class="flex w-full border-hairline rounded-[var(--r-card)]"
        :class="compact ? 'gap-[8px] px-[var(--pad-panel-sm)] py-[8px]' : 'gap-[var(--pad-panel-sm)] px-[var(--pad-row)] py-[var(--pad-panel-md)]'"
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
            class="mt-[8px] max-h-[240px] overflow-auto rounded-[var(--r-inner)] bg-surface px-[var(--pad-panel-sm)] py-[8px] whitespace-pre-wrap break-words font-[var(--font-mono)] text-[11px] leading-[1.5] text-2"
          >{{ detail }}</pre>
          <div v-if="$slots.default" class="mt-[8px]"><slot /></div>
        </div>
      </div>
    </template>
  </Message>
</template>
