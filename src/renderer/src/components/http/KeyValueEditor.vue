<script setup lang="ts">
/**
 * 键值对行编辑器 —— Query 参数与请求头共用。
 * 每行 28px（与 UiInput size="sm" 同档），左侧一个开关用于「临时停用」而不是删除，
 * 这是调试请求时最常用的动作（关掉一行看差异），因此它值得一个常驻控件。
 *
 * 键列可选下拉候选（keySuggestions，请求头传入常用 Header 清单）：
 * PrimeVue AutoComplete —— 输入按子串过滤，点右侧箭头看全量，仍可手输任意键名。
 * 未传 suggestions 的场景（Query 等）保持纯手输输入框，行为不变。
 */
import { ref } from 'vue'
import type { KvRow } from '@shared/http-config'
import { useI18n } from 'vue-i18n'
import AutoComplete from 'primevue/autocomplete'
import UiInput from '@/ui/UiInput.vue'
import UiButton from '@/ui/UiButton.vue'
import UiIconButton from '@/ui/UiIconButton.vue'

const props = defineProps<{
  modelValue: KvRow[]
  keyPlaceholder?: string
  valuePlaceholder?: string
  /** 空态提示 */
  emptyHint?: string
  /** 键列下拉候选（如常用请求头）：不传 = 纯手输 */
  keySuggestions?: readonly string[]
}>()

const { t } = useI18n()

/** 未显式传入占位文案时回退到当前语言的通用词条 */
const keyText = computed(() => props.keyPlaceholder ?? t('kv.key'))
const valueText = computed(() => props.valuePlaceholder ?? t('kv.value'))
const emptyText = computed(() => props.emptyHint ?? t('kv.empty'))

const emit = defineEmits<{ 'update:modelValue': [rows: KvRow[]] }>()

/* ---- 键列候选过滤（AutoComplete complete 回调） ---- */
const keyFiltered = ref<string[]>([])

function searchKeys(event: { query?: string }): void {
  const query = (event.query ?? '').trim().toLowerCase()
  const source = props.keySuggestions ?? []
  keyFiltered.value = query
    ? source.filter((key) => key.toLowerCase().includes(query))
    : [...source]
}

/** AutoComplete 剥 chrome + 塞进 28px 行：容器负责描边/高度，本体内核透明（与 UiInput 同一套手法） */
const autoCompletePt = {
  root: { style: { width: '100%', display: 'flex', alignItems: 'center', minWidth: '0' } },
  pcInputText: {
    root: {
      style: {
        width: '100%',
        minWidth: '0',
        height: '100%',
        background: 'transparent',
        border: 'none',
        outline: 'none',
        boxShadow: 'none',
        padding: '0',
        fontSize: 'var(--fs-control-sm)',
        color: 'inherit'
      }
    }
  },
  // v5 的下拉按钮是原生 <button>，pt 分区直接展开（无 root 嵌套）——
  // 这里必须压掉 Aura 预设的底色/描边，只留一枚幽灵箭头
  dropdown: {
    style: {
      width: '16px',
      height: '16px',
      flex: 'none',
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      padding: '0',
      border: 'none',
      background: 'transparent',
      color: 'var(--text-tertiary)',
      boxShadow: 'none',
      cursor: 'pointer'
    }
  },
  dropdownIcon: { style: { fontSize: '10px' } }
}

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
        <!-- 键列：传了候选 = AutoComplete（手输 + 下拉），否则纯手输 -->
        <div
          v-if="keySuggestions"
          class="flex h-[var(--h-input-sm)] min-w-0 items-center gap-[2px] rounded-[var(--r-field)] border border-hairline bg-surface px-[8px] transition-[border-color,box-shadow] duration-[var(--t-fast)] hover:border-[var(--border-strong)] focus-within:border-[var(--ring-border)] focus-within:[box-shadow:0_0_0_3px_var(--ring-color)]"
        >
          <AutoComplete
            class="min-w-0 flex-1"
            dropdown
            fluid
            :model-value="row.key"
            :suggestions="keyFiltered"
            :placeholder="keyText"
            :input-props="{ spellcheck: false }"
            :pt="autoCompletePt"
            @complete="searchKeys"
            @update:model-value="patch(index, 'key', String($event ?? ''))"
          />
        </div>
        <UiInput
          v-else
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
