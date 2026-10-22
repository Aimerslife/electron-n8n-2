<script setup lang="ts">
/**
 * 分段控件 —— Aura 的「模式切换」首选载体（优于 Tab，且绝不用下拉代替）。
 * 规范：轨道 #f1f5f9 + 8px 圆角 + 3px 内边距；激活段是**白底 + 耳语阴影**（把控件从
 * 着色轨道上抬起来，这是 Aura 允许阴影的两种场景之一），文字转 Ink / 600。
 *
 * 注：这里没有用 PrimeVue 的 SelectButton —— 它的主题 token 只有 root.borderRadius，
 * 无法表达「白底激活段 + 耳语阴影 + 轨道内边距」这一整套 Aura 特征，硬套会变成
 * 一堆靠猜类名的脆弱覆盖。分段控件只有 100 行，自己实现反而更可靠。
 */
import type { SegmentItem } from './types'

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
</script>

<template>
  <div class="ui-segmented" :class="[`s-${size}`, { block }]" role="tablist">
    <button
      v-for="item in items"
      :key="item.value"
      class="seg"
      :class="{ active: item.value === modelValue }"
      :disabled="item.disabled"
      role="tab"
      :aria-selected="item.value === modelValue"
      type="button"
      @click="emit('update:modelValue', item.value)"
    >
      <span v-if="item.icon" :class="item.icon" />
      <span class="label">{{ item.label }}</span>
      <span v-if="item.count !== undefined" class="count">{{ item.count }}</span>
    </button>
  </div>
</template>

<style scoped>
/* 轨道 */
.ui-segmented {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  border-radius: var(--r-field);
  background: var(--surface-chip);
}

.ui-segmented.block {
  display: flex;
  width: 100%;
}

.ui-segmented.block .seg {
  flex: 1;
}

/* 段 */
.seg {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  border: none;
  border-radius: var(--r-chip);
  background: transparent;
  color: var(--text-secondary);
  font-family: inherit;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  transition: background var(--t-fast) var(--ease), color var(--t-fast) var(--ease),
    box-shadow var(--t-fast) var(--ease);
}

.seg:focus-visible {
  outline: 1px solid var(--ring-border);
  outline-offset: 0;
}

.seg:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.s-sm .seg {
  height: 21px;
  padding: 0 8px;
  font-size: var(--fs-control-sm);
}

.s-md .seg {
  height: 25px;
  padding: 0 12px;
  font-size: var(--fs-control-sm);
}

.seg:not(.active):hover {
  color: var(--text-primary);
}

/* 激活段：白底 + 耳语阴影 + Ink 字（Aura 唯一允许给控件加阴影的场景） */
.seg.active {
  background: var(--surface-panel);
  box-shadow: var(--shadow-1);
  color: var(--text-primary);
  font-weight: 600;
}

.count {
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  opacity: 0.7;
}
</style>
