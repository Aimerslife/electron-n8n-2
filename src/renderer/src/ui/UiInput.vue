<script setup lang="ts">
/**
 * 输入框。Aura 规范：白底 + 1px hairline + 8px 圆角 + 32px 高，padding 0 10px。
 *  - 悬停：描边转 #cbd5e1
 *  - 聚焦：描边转 #94a3b8 **并且**叠一层 3px 柔和外环（不是反色内嵌环）
 *  - 占位符 #94a3b8；值文本走 --fs-control（12px）
 * 前缀 / 后缀图标与清除按钮都是「容器内的兄弟节点」，输入本体的边框交给容器统一表达。
 */
import { computed } from 'vue'
import UiIcon from './UiIcon.vue'
import type { IconName } from './icons'

const props = withDefaults(
  defineProps<{
    modelValue?: string | number
    placeholder?: string
    type?: string
    multiline?: boolean
    rows?: number
    mono?: boolean
    size?: 'sm' | 'md'
    prefixIcon?: IconName
    suffixIcon?: IconName
    clearable?: boolean
    disabled?: boolean
    readonly?: boolean
    block?: boolean
    /** 多行时撑满父容器剩余高度（父级须是 flex 列），rows 退化为最小高度 */
    fill?: boolean
  }>(),
  { type: 'text', size: 'md', rows: 4 }
)

const emit = defineEmits<{
  'update:modelValue': [value: string]
  enter: []
  blur: []
  focus: []
}>()

const model = computed({
  get: () => (props.modelValue === undefined || props.modelValue === null ? '' : String(props.modelValue)),
  set: (v: string) => emit('update:modelValue', v)
})

function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'Enter' && !props.multiline) emit('enter')
}
</script>

<template>
  <div class="ui-input" :class="[`s-${size}`, { block, disabled, mono, multiline, fill }]">
    <UiIcon v-if="prefixIcon" :name="prefixIcon" class="affix" />
    <textarea
      v-if="multiline"
      v-model="model"
      class="control"
      :rows="rows"
      :placeholder="placeholder"
      :disabled="disabled"
      :readonly="readonly"
      @blur="emit('blur')"
      @focus="emit('focus')"
    />
    <input
      v-else
      v-model="model"
      class="control"
      :type="type"
      :placeholder="placeholder"
      :disabled="disabled"
      :readonly="readonly"
      spellcheck="false"
      @keydown="onKeydown"
      @blur="emit('blur')"
      @focus="emit('focus')"
    />
    <button
      v-if="clearable && model"
      class="affix clear"
      title="清空"
      type="button"
      @click="model = ''"
    >
      <UiIcon name="times" />
    </button>
    <UiIcon v-if="suffixIcon" :name="suffixIcon" class="affix" />
  </div>
</template>

<style scoped>
.ui-input {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  padding: 0 10px;
  border: 1px solid var(--border-default);
  border-radius: var(--r-field);
  background: var(--surface-panel);
  transition: border-color var(--t-fast) var(--ease), box-shadow var(--t-fast) var(--ease);
}

.ui-input.block {
  display: flex;
  width: 100%;
}

.ui-input:hover:not(.disabled) {
  border-color: var(--border-strong);
}

/* 聚焦 = 描边转 #94a3b8 + 3px 柔和环 */
.ui-input:focus-within {
  border-color: var(--ring-border);
  box-shadow: 0 0 0 3px var(--ring-color);
}

.ui-input.disabled {
  opacity: 0.5;
}

.s-sm {
  height: var(--h-input-sm);
}
.s-md {
  height: var(--h-input);
}

/**
 * 多行输入框不能沿用单行高度：容器被钉死在 --h-input 时，4 行文本会被压进 40px，
 * 文本框自带的缩放手柄和边框就会叠在容器边框上，看起来像「框套框」。
 * 这里让高度由 rows / 用户拖拽决定，容器跟着长高。
 */
.ui-input.multiline {
  height: auto;
  min-height: var(--h-input);
  align-items: stretch;
}

/* 撑满父容器：HTTP 请求体这类「面板多高、编辑器多高」的多行框。
   父级高度不确定时 height:100% 会退回 auto，仍按 rows 渲染，不会塌成一条线。 */
.ui-input.fill {
  height: 100%;
  min-height: 0;
}

.ui-input.fill textarea.control {
  height: 100%;
}

.mono .control {
  font-family: var(--font-mono);
  /* 整数像素：JetBrains Mono 的字干在小数号下会出现粗细不匀 */
  font-size: var(--fs-control-sm);
}

.control {
  flex: 1;
  min-width: 0;
  height: 100%;
  border: none;
  background: transparent;
  color: var(--text-body);
  font-family: inherit;
  font-size: var(--fs-control);
  outline: none;
}

textarea.control {
  /* 覆盖 .control 的 height: 100%：多行框的高度来自 rows，不再反向被容器压缩 */
  height: auto;
  padding: 7px 0;
  border: none;
  outline: none;
  resize: vertical;
  line-height: 1.55;
  font-size: var(--fs-control-sm);
}

.control::placeholder {
  color: var(--text-tertiary);
}

.affix {
  flex: none;
  color: var(--text-tertiary);
  font-size: var(--icon-sm);
}

.clear {
  border: none;
  background: transparent;
  padding: 0;
  cursor: pointer;
  display: inline-flex;
}
.clear:hover {
  color: var(--text-primary);
}
</style>
