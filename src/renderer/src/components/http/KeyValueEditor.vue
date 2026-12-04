<script setup lang="ts">
/**
 * 键值对行编辑器 —— Query 参数与请求头共用。
 * 每行 28px（与 UiInput size="sm" 同档），左侧一个开关用于「临时停用」而不是删除，
 * 这是调试请求时最常用的动作（关掉一行看差异），因此它值得一个常驻控件。
 *
 * 键列可选下拉候选（keySuggestions，请求头传入常用 Header 清单）：
 * PrimeVue AutoComplete —— 输入按子串过滤，点右侧箭头看全量，仍可手输任意键名。
 * 未传 suggestions 的场景（Query 等）保持纯手输输入框，行为不变。
 *
 * 值列可选「展开编辑」（expandable）：行内展开多行编辑区，长模板表达式不再挤单行；
 * 传入 varRefs（上游运行数据拍平出的引用路径）时，展开区给候选清单，
 * 点击即在该值光标处插入 `{{路径}}` 引用——路径来自 expr-drop 的 flattenFields，
 * 与上游数据面板拖出的表达式同源，运行时必然可解析。
 */
import { ref } from 'vue'
import type { KvRow } from '@shared/http-config'
import type { UpstreamField } from '@/lib/expr-drop'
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
  /** 值列给「展开编辑」按钮（行内多行编辑区） */
  expandable?: boolean
  /** 展开区可点击插入的上游引用路径（flattenFields 产出）；不传 = 只有多行编辑没有候选 */
  varRefs?: readonly UpstreamField[]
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
  if (expandedRows.value[index]) toggleExpand(index)
  update(props.modelValue.filter((_, i) => i !== index))
}

/* ---- 值列展开编辑 + 引用插入 ---- */

/** 每行的展开状态（行数少，按索引存足够） */
const expandedRows = ref<Record<number, boolean>>({})

/** 展开行的多行编辑区 DOM（引用插入要定位光标） */
const valueAreas = ref<Record<number, HTMLTextAreaElement | null>>({})

function setValueArea(index: number, el: unknown): void {
  if (el) valueAreas.value[index] = el as HTMLTextAreaElement
  else delete valueAreas.value[index]
}

function toggleExpand(index: number): void {
  const next = { ...expandedRows.value }
  if (next[index]) {
    delete next[index]
    delete valueAreas.value[index]
  } else {
    next[index] = true
  }
  expandedRows.value = next
}

/** 模板里渲染字面引用文本（插值表达式内不能出现字面双花括号，走函数拼接） */
function refText(path: string): string {
  return `{{${path}}}`
}

/** 在展开区的光标处插入引用；没有 DOM（极端时序）就追加到值尾 */
function insertVar(index: number, path: string): void {
  const field = valueAreas.value[index]
  const text = refText(path)
  if (!field) {
    patch(index, 'value', `${props.modelValue[index]?.value ?? ''}${text}`)
    return
  }
  const start = field.selectionStart ?? field.value.length
  const end = field.selectionEnd ?? start
  field.setRangeText(text, start, end, 'end')
  patch(index, 'value', field.value)
  field.focus()
}
</script>

<template>
  <div class="flex min-w-0 flex-col gap-[8px]">
    <div v-if="modelValue.length" class="flex flex-col gap-[var(--pad-chip)]">
      <template v-for="(row, index) in modelValue" :key="index">
        <div
          class="items-center gap-[var(--pad-chip)]"
          :class="[
            expandable
              ? 'grid grid-cols-[20px_minmax(0,1fr)_minmax(0,1.4fr)_20px_24px]'
              : 'grid grid-cols-[20px_minmax(0,1fr)_minmax(0,1.4fr)_24px]',
            row.enabled === false && 'opacity-50'
          ]"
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
              class="flex h-[var(--h-input-sm)] min-w-0 items-center gap-[2px] rounded-[var(--r-input)] border border-hairline bg-surface px-[8px] transition-[border-color,box-shadow] duration-[var(--t-fast)] hover:border-[var(--border-strong)] focus-within:border-[var(--ring-border)] focus-within:[box-shadow:0_0_0_3px_var(--ring-color)]"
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
            v-if="expandable"
            :icon="expandedRows[index] ? 'chevron-up' : 'chevron-down'"
            size="xs"
            variant="ghost"
            :title="expandedRows[index] ? t('kv.collapse') : t('kv.expandValue')"
            @click="toggleExpand(index)"
          />
          <UiIconButton
            icon="times"
            size="sm"
            variant="ghost"
            :title="t('kv.deleteRow')"
            @click="removeRow(index)"
          />
        </div>

        <!-- 展开编辑区：多行编辑 + 上游引用候选（点击在光标处插入） -->
        <div
          v-if="expandable && expandedRows[index]"
          class="flex flex-col gap-[var(--pad-chip)] rounded-[var(--r-input)] border border-hairline bg-subtle px-[8px] py-[8px]"
          :class="row.enabled === false && 'opacity-50'"
        >
          <textarea
            :ref="(el) => setValueArea(index, el)"
            :value="row.value"
            rows="3"
            spellcheck="false"
            class="min-h-[72px] w-full resize-y rounded-[var(--r-input)] border border-hairline bg-surface px-[var(--pad-panel-sm)] py-[7px] font-[var(--font-mono)] text-[var(--fs-control-sm)] leading-[1.55] text-1 outline-none transition-[border-color,box-shadow] duration-[var(--t-fast)] placeholder:text-3 hover:border-[var(--border-strong)] focus:border-[var(--ring-border)] focus:[box-shadow:0_0_0_3px_var(--ring-color)]"
            :placeholder="valueText"
            @input="patch(index, 'value', ($event.target as HTMLTextAreaElement).value)"
          />
          <p class="m-0 text-[11px] leading-[1.5] text-3">
            {{ varRefs?.length ? t('kv.varHint') : t('kv.varEmpty') }}
          </p>
          <div
            v-if="varRefs?.length"
            class="flex max-h-[92px] flex-wrap gap-[4px] overflow-y-auto"
          >
            <button
              v-for="field in varRefs"
              :key="field.path"
              type="button"
              class="max-w-full truncate rounded-[var(--r-chip)] border border-hairline bg-surface px-[7px] py-[3px] font-[var(--font-mono)] text-[11px] leading-[1.4] text-2 transition-colors hover:border-[var(--ring-border)] hover:text-1"
              :title="field.preview"
              @click="insertVar(index, field.path)"
            >
              {{ refText(field.path) }}
            </button>
          </div>
        </div>
      </template>
    </div>

    <p v-else class="m-0 py-[var(--pad-chip)] text-[11px] text-3">{{ emptyText }}</p>

    <!-- 「添加一行」是次级动作：Aura 用「凹陷填充」表达可添加的目标，不用虚线描边 -->
    <UiButton variant="secondary" size="sm" icon="plus" class="!h-[var(--h-input-sm)]" @click="addRow">
      {{ t('kv.addRow') }}
    </UiButton>
  </div>
</template>
