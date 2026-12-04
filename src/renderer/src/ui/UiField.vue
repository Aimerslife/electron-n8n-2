<script setup lang="ts">
/**
 * 表单字段容器。Aura 规范：
 *  - 标签 11px / 500 / #64748b，位于字段上方 8px；标签永远比值小、比值淡
 *  - 帮助与错误文本 11px，颜色分别降到 #94a3b8 与 #ef4444
 */
withDefaults(
  defineProps<{
    label?: string
    hint?: string
    error?: string
    required?: boolean
    inline?: boolean
  }>(),
  {}
)
</script>

<template>
  <div class="flex min-w-0 gap-[8px]" :class="inline ? 'flex-row items-center gap-[var(--pad-panel-md)]' : 'flex-col'">
    <div v-if="label || $slots.label" class="flex min-h-[18px] items-center justify-between gap-[8px]">
      <label class="text-[var(--fs-control-sm)] font-500 text-2 text-[11px] mt-1">
        <slot name="label">{{ label }}</slot>
        <span v-if="required" class="ml-[2px] text-[var(--state-danger)]">*</span>
      </label>
      <div v-if="$slots.action"><slot name="action" /></div>
    </div>
    <!-- ui-field-body：给需要「字段内控件撑满剩余高度」的调用方一个稳定钩子
         （UnoCSS 的 [&_.ui-field-body]:flex-1 依赖它，替代原来的 :deep(.body)） -->
    <div class="ui-field-body min-w-0" :class="inline && 'flex-1'"><slot /></div>
    <p v-if="error" class="m-0 text-[11px] leading-[1.45] text-[var(--state-danger)]">{{ error }}</p>
    <p v-else-if="hint" class="m-0 text-[11px] leading-[1.45] text-3">{{ hint }}</p>
  </div>
</template>
