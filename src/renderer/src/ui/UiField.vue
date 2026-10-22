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
  <div class="ui-field" :class="{ inline }">
    <div v-if="label || $slots.label" class="head">
      <label class="label">
        <slot name="label">{{ label }}</slot>
        <span v-if="required" class="req">*</span>
      </label>
      <div v-if="$slots.action" class="action"><slot name="action" /></div>
    </div>
    <div class="body"><slot /></div>
    <p v-if="error" class="error">{{ error }}</p>
    <p v-else-if="hint" class="hint">{{ hint }}</p>
  </div>
</template>

<style scoped>
.ui-field {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.ui-field.inline {
  flex-direction: row;
  align-items: center;
  gap: 12px;
}

.ui-field.inline .body {
  flex: 1;
  min-width: 0;
}

.head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 18px;
}

.label {
  font-size: var(--fs-control-sm);
  font-weight: 500;
  color: var(--text-secondary);
}

.req {
  color: var(--state-danger);
  margin-left: 2px;
}

.body {
  min-width: 0;
}

.hint,
.error {
  margin: 0;
  font-size: 11px;
  line-height: 1.45;
}

.hint {
  color: var(--text-tertiary);
}

.error {
  color: var(--state-danger);
}
</style>
