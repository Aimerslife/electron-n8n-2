<script setup lang="ts">
/**
 * 键值对行编辑器 —— Query 参数与请求头共用。
 * 每行 28px（与 UiInput size="sm" 同档），左侧一个开关用于「临时停用」而不是删除，
 * 这是调试请求时最常用的动作（关掉一行看差异），因此它值得一个常驻控件。
 */
import type { KvRow } from '@shared/http-config'
import { useI18n } from 'vue-i18n'
import UiInput from '@/ui/UiInput.vue'
import UiButton from '@/ui/UiButton.vue'
import UiIconButton from '@/ui/UiIconButton.vue'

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
  <div class="flex min-w-0 flex-col gap-[8px]">
    <div v-if="modelValue.length" class="flex flex-col gap-[6px]">
      <div
        v-for="(row, index) in modelValue"
        :key="index"
        class="grid grid-cols-[20px_minmax(0,1fr)_minmax(0,1.4fr)_24px] items-center gap-[6px]"
        :class="row.enabled === false && 'opacity-50'"
      >
        <UiIconButton
          :icon="row.enabled === false ? 'ban' : 'check'"
          size="xs"
          variant="ghost"
          :title="row.enabled === false ? t('kv.enableRow') : t('kv.disableRow')"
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
        <UiIconButton
          icon="times"
          size="sm"
          variant="ghost"
          :title="t('kv.deleteRow')"
          @click="removeRow(index)"
        />
      </div>
    </div>

    <p v-else class="m-0 py-[6px] text-[11px] text-3">{{ emptyText }}</p>

    <!-- 「添加一行」是次级动作：Aura 用「凹陷填充」表达可添加的目标，不用虚线描边 -->
    <UiButton variant="secondary" size="sm" icon="plus" class="!h-[var(--h-input-sm)]" @click="addRow">
      {{ t('kv.addRow') }}
    </UiButton>
  </div>
</template>
