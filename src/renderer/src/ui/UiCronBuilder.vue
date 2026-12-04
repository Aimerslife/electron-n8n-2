<script setup lang="ts">
/**
 * 可视化 cron 生成器：把表达式拆成「分 / 时 / 日 / 月 / 周」五个字段逐项配置。
 *
 * 每个字段三种模式：
 *  - 每（`*`）
 *  - 每 N（`* / N`）
 *  - 指定（直接写这一段的取值，如 `5`、`1,15`、`1-5`）
 *
 * 与父组件的交互始终是「一条完整的 5 段表达式」，所以外部仍然可以继续用
 * 原始输入框做高级编辑，两种入口互相同步。
 */
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { cnCron, isValidCron } from '@/lib/cron'
import UiInput from './UiInput.vue'
import UiSelect from './UiSelect.vue'

type Mode = 'every' | 'step' | 'value'
type FieldKey = 'minute' | 'hour' | 'day' | 'month' | 'week'

interface FieldState {
  mode: Mode
  step: number
  value: string
}

const props = defineProps<{ modelValue: string }>()
const emit = defineEmits<{ 'update:modelValue': [value: string] }>()

const { t } = useI18n()

const FIELDS: FieldKey[] = ['minute', 'hour', 'day', 'month', 'week']
const MAX_STEP: Record<FieldKey, number> = { minute: 59, hour: 23, day: 31, month: 12, week: 7 }

const state = ref<Record<FieldKey, FieldState>>({
  minute: { mode: 'every', step: 5, value: '' },
  hour: { mode: 'every', step: 1, value: '' },
  day: { mode: 'every', step: 1, value: '' },
  month: { mode: 'every', step: 1, value: '' },
  week: { mode: 'every', step: 1, value: '' }
})

/** 父级回传的表达式（含我们刚发出去的那条）——用它判断是否需要重新解析 */
let lastEmitted = ''

const modeOptions = computed(() => [
  { value: 'every', label: t('project.cron.every') },
  { value: 'step', label: t('project.cron.step') },
  { value: 'value', label: t('project.cron.value') }
])

function clampStep(key: FieldKey, raw: number): number {
  const max = MAX_STEP[key]
  if (!Number.isFinite(raw) || raw < 1) return 1
  return Math.min(max, Math.max(1, Math.round(raw)))
}

function parseToken(key: FieldKey, token: string | undefined): FieldState {
  if (!token || token === '*') return { mode: 'every', step: key === 'minute' ? 5 : 1, value: '' }
  const stepMatch = /^\*\/(\d+)$/.exec(token)
  if (stepMatch) {
    return { mode: 'step', step: clampStep(key, Number(stepMatch[1])), value: '' }
  }
  return { mode: 'value', step: 1, value: token }
}

function syncFromModel(raw: string): void {
  const tokens = raw.trim().split(/\s+/).filter(Boolean)
  const normalized = tokens.length === 5 ? tokens : ['*', '*', '*', '*', '*']
  FIELDS.forEach((key, index) => {
    state.value[key] = parseToken(key, normalized[index])
  })
}

function serialize(field: FieldState): string {
  if (field.mode === 'every') return '*'
  if (field.mode === 'step') return `*/${field.step}`
  return field.value.trim() || '*'
}

const expression = computed(() => FIELDS.map((key) => serialize(state.value[key])).join(' '))
const valid = computed(() => isValidCron(expression.value))
const description = computed(() => (valid.value ? cnCron(expression.value) : ''))

function emitChange(): void {
  const next = expression.value
  lastEmitted = next
  emit('update:modelValue', next)
}

function setMode(key: FieldKey, mode: string): void {
  state.value[key].mode = mode as Mode
  // 切到「指定」但还没有值时，给一个合理的默认，避免表达式里出现空段
  if (mode === 'value' && !state.value[key].value.trim()) {
    state.value[key].value = key === 'week' ? '1-5' : '0'
  }
  emitChange()
}

function setStep(key: FieldKey, raw: string): void {
  state.value[key].step = clampStep(key, Number(raw))
  emitChange()
}

function setValue(key: FieldKey, raw: string): void {
  state.value[key].value = raw
  emitChange()
}

watch(
  () => props.modelValue,
  (value) => {
    // 自己刚发出去的那条不再解析：否则「指定」模式里输入到一半的中间态会被覆盖
    if (value === lastEmitted) return
    syncFromModel(value)
  },
  { immediate: true }
)
</script>

<template>
  <div class="flex flex-col gap-[var(--pad-chip)]">
    <div v-for="key in FIELDS" :key="key" class="flex items-center gap-[var(--pad-chip)]">
      <span class="w-[22px] flex-none text-[11px] text-[var(--text-tertiary)]">
        {{ t(`project.cron.fields.${key}`) }}
      </span>

      <UiSelect
        size="sm"
        class="w-[92px] flex-none"
        :model-value="state[key].mode"
        :options="modeOptions"
        @update:model-value="setMode(key, $event)"
      />

      <UiInput
        v-if="state[key].mode === 'step'"
        type="number"
        size="sm"
        class="w-[64px] flex-none"
        :model-value="state[key].step"
        @update:model-value="setStep(key, $event)"
      />

      <UiInput
        v-else-if="state[key].mode === 'value'"
        size="sm"
        mono
        class="w-[124px] flex-none"
        :placeholder="t(`project.cron.placeholders.${key}`)"
        :model-value="state[key].value"
        @update:model-value="setValue(key, $event)"
      />

      <span v-else class="min-w-0 flex-1 truncate text-[11px] text-[var(--text-tertiary)]">
        {{ t(`project.cron.everyHints.${key}`) }}
      </span>
    </div>

    <div class="mt-[2px] flex flex-col gap-[2px] border-t border-[var(--border-subtle)] pt-[var(--pad-chip)]">
      <code class="font-[var(--font-mono)] text-[11px] text-[var(--text-secondary)]">{{ expression }}</code>
      <span v-if="description" class="text-[11px] leading-[1.45] text-[var(--text-tertiary)]">
        {{ description }}
      </span>
      <span v-else-if="!valid" class="text-[11px] text-[var(--state-danger)]">
        {{ t('project.cron.invalid') }}
      </span>
    </div>
  </div>
</template>
