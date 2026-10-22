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
  <div class="ui-inline-error" :class="[`tone-${tone}`, { compact }]" role="alert">
    <UiIcon :name="icon" class="ic" />
    <div class="body">
      <p v-if="title" class="title">{{ title }}</p>
      <p v-if="message" class="message">{{ message }}</p>
      <pre v-if="detail" class="detail mono">{{ detail }}</pre>
      <div v-if="$slots.default" class="extra"><slot /></div>
    </div>
  </div>
</template>

<style scoped>
.ui-inline-error {
  display: flex;
  gap: 10px;
  padding: 12px 14px;
  border: 1px solid var(--border-default);
  border-radius: var(--r-card);
  background: var(--state-danger-tint);
  color: var(--state-danger-text);
}

.ui-inline-error.compact {
  padding: 8px 10px;
  gap: 8px;
}

.tone-warning {
  background: var(--state-warning-tint);
  color: var(--state-warning-text);
}

.ic {
  flex: none;
  margin-top: 1px;
  font-size: var(--icon-md);
  color: var(--state-danger);
}

.tone-warning .ic {
  color: var(--state-warning);
}

.body {
  flex: 1;
  min-width: 0;
}

.title {
  margin: 0;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.4;
}

.message {
  margin: 2px 0 0;
  font-size: 11px;
  line-height: 1.5;
  word-break: break-word;
}

.compact .title {
  font-size: 11px;
}

.compact .message {
  font-size: 11px;
}

.detail {
  max-height: 240px;
  margin: 8px 0 0;
  padding: 8px 10px;
  overflow: auto;
  border-radius: var(--r-inner);
  background: var(--surface-panel);
  color: var(--text-secondary);
  font-size: 11px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
}

.extra {
  margin-top: 8px;
}
</style>
