<script setup lang="ts">
/**
 * 键值对行编辑器 —— Query 参数与请求头共用。
 * 每行 32px（Aura 的紧凑输入高度），左侧一个开关用于「临时停用」而不是删除，
 * 这是调试请求时最常用的动作（关掉一行看差异），因此它值得一个常驻控件。
 */
import type { KvRow } from '@shared/http-config'
import { useI18n } from 'vue-i18n'
import UiInput from '@/ui/UiInput.vue'
import UiIcon from '@/ui/UiIcon.vue'

const props = defineProps<{
  modelValue: KvRow[]
  keyPlaceholder?: string
  valuePlaceholder?: string
  /** 空态提示 */
  emptyHint?: string
}>()

const { t } = useI18n()

/** 未显式传入占位文案时回退到当前语言的通用词条 */
const keyText = computed(() => props.keyPlaceholder ?? t('kv.key'))
const valueText = computed(() => props.valuePlaceholder ?? t('kv.value'))
const emptyText = computed(() => props.emptyHint ?? t('kv.empty'))

const emit = defineEmits<{ 'update:modelValue': [rows: KvRow[]] }>()

function update(rows: KvRow[]): void {
  emit('update:modelValue', rows)
}

function patch(index: number, key: keyof KvRow, value: string | boolean): void {
  const next = props.modelValue.map((row, i) => (i === index ? { ...row, [key]: value } : row))
  update(next)
}

function addRow(): void {
  // 新增一行时自动聚焦：连续录入参数是高频动作，不该每次都用鼠标点一下
  update([...props.modelValue, { key: '', value: '', enabled: true }])
}

function removeRow(index: number): void {
  update(props.modelValue.filter((_, i) => i !== index))
}
</script>

<template>
  <div class="kved">
    <div v-if="modelValue.length" class="rows">
      <div v-for="(row, index) in modelValue" :key="index" class="row" :class="{ off: row.enabled === false }">
        <button
          class="toggle"
          :name="row.enabled === false ? 'stop' : 'check-square'"
          :title="row.enabled === false ? t('kv.enableRow') : t('kv.disableRow')"
          type="button"
          @click="patch(index, 'enabled', row.enabled === false)"
        />
        <UiInput
          size="sm"
          block
          :placeholder="keyText"
          :model-value="row.key"
          @update:model-value="patch(index, 'key', $event)"
        />
        <UiInput
          size="sm"
          block
          :placeholder="valueText"
          :model-value="row.value"
          @update:model-value="patch(index, 'value', $event)"
        />
        <button class="del" :title="t('kv.deleteRow')" type="button" @click="removeRow(index)">
      <UiIcon name="times" />
    </button>
      </div>
    </div>

    <p v-else class="empty">{{ emptyText }}</p>

    <button class="add" type="button" @click="addRow">
      <UiIcon name="plus" />
      {{ t('kv.addRow') }}
    </button>
  </div>
</template>

<style scoped>
.kved {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.rows {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.row {
  display: grid;
  grid-template-columns: 20px minmax(0, 1fr) minmax(0, 1.4fr) 24px;
  align-items: center;
  gap: 6px;
}

.row.off {
  opacity: 0.5;
}

.toggle,
.del {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border: none;
  border-radius: var(--r-chip);
  background: transparent;
  color: var(--text-tertiary);
  font-size: var(--icon-sm);
  cursor: pointer;
  transition: color var(--t-fast) var(--ease), background var(--t-fast) var(--ease);
}

.toggle:hover,
.del:hover {
  background: var(--surface-chip);
  color: var(--text-primary);
}

.del {
  width: 24px;
  height: 24px;
}

.empty {
  margin: 0;
  padding: 6px 0;
  font-size: 11px;
  color: var(--text-tertiary);
}

/* 「添加一行」是次级动作：Aura 用「凹陷填充」表达可添加的目标，不用虚线描边 */
.add {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: var(--h-input-sm);
  border: 1px solid var(--border-default);
  border-radius: var(--r-btn);
  background: var(--surface-inset);
  color: var(--text-secondary);
  font-family: inherit;
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
  transition: color var(--t-fast) var(--ease), border-color var(--t-fast) var(--ease),
    background var(--t-fast) var(--ease);
}

.add:hover {
  border-color: var(--border-strong);
  background: var(--surface-chip);
  color: var(--text-primary);
}
</style>
