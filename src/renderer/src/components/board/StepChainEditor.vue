<script setup lang="ts">
/**
 * 预处理步骤链编辑器（共用组件）。
 *
 * 原为 WidgetConfigDrawer 内嵌段（board 步骤链编辑），抽出来给数据视图创建
 * 对话框复用（view 的 steps 与卡片 bind.steps 同构，同一引擎执行）。
 *
 * 自足性：op 选项/空步工厂/join 右表列懒加载/上下移/增删全部内聚，
 * 调用方只需给 steps + 列候选 + 数据源候选，监听 update:steps 回写。
 */
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { PreprocessStep } from '@shared/types'
import { api } from '@/lib/api'
import UiSelect from '@/ui/UiSelect.vue'
import UiInput from '@/ui/UiInput.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiSegmented from '@/ui/UiSegmented.vue'

const props = defineProps<{
  /** 步骤链（v-model:steps 双向） */
  steps: PreprocessStep[]
  /** 当前数据集的候选列（derive/dedupe/sort 等的下拉） */
  columns: string[]
  /** join 右数据源候选（id/name/type；不传隐藏 join 选项） */
  sources?: Array<{ id: string; name: string; type: string }>
  /** 上限（缺省 10，与 schema 一致） */
  maxSteps?: number
}>()

const emit = defineEmits<{ 'update:steps': [steps: PreprocessStep[]] }>()

const { t } = useI18n()

const columnOptions = computed(() => props.columns.map((c) => ({ label: c, value: c })))
const sourceSelectOptions = computed(() =>
  (props.sources ?? []).map((s) => ({ label: `${s.name}（${s.type}）`, value: s.id }))
)
const limit = computed(() => props.maxSteps ?? 10)

const stepOpOptions = computed(() => {
  const base = [
    { label: t('board.ppDerive'), value: 'derive' },
    { label: t('board.ppDedupe'), value: 'dedupe' },
    { label: t('board.ppDropEmpty'), value: 'dropEmpty' },
    { label: t('board.ppRename'), value: 'rename' },
    { label: t('board.ppSort'), value: 'sort' },
    { label: t('board.ppFilterEx'), value: 'filterEx' }
  ]
  if (props.sources?.length) base.push({ label: t('board.ppJoin'), value: 'join' })
  return base
})

const cmpOptions = computed(() => [
  { label: t('board.ppCmpGt'), value: 'gt' },
  { label: t('board.ppCmpGte'), value: 'gte' },
  { label: t('board.ppCmpLt'), value: 'lt' },
  { label: t('board.ppCmpLte'), value: 'lte' },
  { label: t('board.ppCmpEq'), value: 'eq' },
  { label: t('board.ppCmpNe'), value: 'ne' }
])

const joinTypeOptions = computed(() => [
  { label: t('board.ppJoinInner'), value: 'inner' },
  { label: t('board.ppJoinLeft'), value: 'left' },
  { label: t('board.ppJoinRight'), value: 'right' },
  { label: t('board.ppJoinFull'), value: 'full' }
])

/** join 右表列候选懒加载（预览前 5 行取列名并集；按 dataSourceId 缓存） */
const joinRightColumns = ref<Record<string, string[]>>({})
const joinRightLoading = ref('')
async function loadJoinRightColumns(dataSourceId: string): Promise<void> {
  if (!dataSourceId || joinRightColumns.value[dataSourceId]) return
  joinRightLoading.value = dataSourceId
  try {
    const preview = await api.datasource.preview(dataSourceId, 5)
    joinRightColumns.value = { ...joinRightColumns.value, [dataSourceId]: preview.columns }
  } catch {
    joinRightColumns.value = { ...joinRightColumns.value, [dataSourceId]: [] }
  } finally {
    joinRightLoading.value = ''
  }
}

function joinSelectOptions(dataSourceId: string): Array<{ label: string; value: string }> {
  return (joinRightColumns.value[dataSourceId] ?? []).map((c) => ({ label: c, value: c }))
}

/** 已保存的 join 步骤引用的右数据源集合变化 → 补拉右表列 */
watch(
  () =>
    (props.steps ?? [])
      .filter((s) => s.op === 'join')
      .map((s) => (s as { rightDataSourceId: string }).rightDataSourceId)
      .join(','),
  (ids) => {
    for (const id of ids.split(',').filter(Boolean)) void loadJoinRightColumns(id)
  },
  { immediate: true }
)

/** 空步工厂：op 选定即落一份可编辑的默认配置 */
function emptyStep(op: string): PreprocessStep {
  switch (op) {
    case 'derive':
      return { op: 'derive', expr: '', as: t('board.ppDerivedName') }
    case 'dedupe':
      return { op: 'dedupe', keys: [props.columns[0] ?? ''] }
    case 'dropEmpty':
      return { op: 'dropEmpty', keys: [props.columns[0] ?? ''] }
    case 'rename':
      return { op: 'rename', map: {} }
    case 'sort':
      return { op: 'sort', key: props.columns[0] ?? '', desc: true }
    case 'join':
      return {
        op: 'join',
        rightDataSourceId: props.sources?.[0]?.id ?? '',
        type: 'left',
        leftKey: props.columns[0] ?? '',
        rightKey: ''
      }
    default:
      return { op: 'filterEx', key: props.columns[0] ?? '', cmp: 'gt', value: 0 }
  }
}

function patchStep(index: number, part: Partial<PreprocessStep> & Record<string, unknown>): void {
  const steps = [...props.steps]
  steps[index] = { ...steps[index], ...part } as PreprocessStep
  emit('update:steps', steps)
}

function removeStep(index: number): void {
  emit('update:steps', props.steps.filter((_, i) => i !== index))
}

function moveStep(index: number, dir: -1 | 1): void {
  const steps = [...props.steps]
  const to = index + dir
  if (to < 0 || to >= steps.length) return
  const [s] = steps.splice(index, 1)
  steps.splice(to, 0, s)
  emit('update:steps', steps)
}

function addStep(op: string): void {
  if (props.steps.length >= limit.value) return
  emit('update:steps', [...props.steps, emptyStep(op)])
}
</script>

<template>
  <div class="flex flex-col gap-1.5">
    <div v-for="(step, index) in steps" :key="index" class="rounded border p-1.5" style="border-color: var(--border-subtle, var(--border-default))">
      <div class="mb-1 flex items-center gap-1.5">
        <span class="w-4 text-center text-[11px]" style="color: var(--text-tertiary, var(--text-secondary))">{{ index + 1 }}</span>
        <UiSelect
          class="min-w-0 flex-1"
          :model-value="step.op"
          :options="stepOpOptions"
          @update:model-value="(v: string) => patchStep(index, emptyStep(v))"
        />
        <UiIconButton icon="chevron-up" size="sm" :disabled="index === 0" @click="moveStep(index, -1)" />
        <UiIconButton icon="chevron-down" size="sm" :disabled="index === steps.length - 1" @click="moveStep(index, 1)" />
        <UiIconButton icon="trash" size="sm" @click="removeStep(index)" />
      </div>
      <!-- derive：表达式 + 目标列名 -->
      <template v-if="step.op === 'derive'">
        <UiInput
          class="mb-1 w-full"
          :model-value="step.expr"
          :placeholder="t('board.ppExprHint')"
          @update:model-value="(v: string) => patchStep(index, { expr: v })"
        />
        <UiInput
          class="w-full"
          :model-value="step.as"
          :placeholder="t('board.ppDerivedName')"
          @update:model-value="(v: string) => patchStep(index, { as: v || t('board.ppDerivedName') })"
        />
      </template>
      <!-- dedupe / dropEmpty：键列多选 chips -->
      <template v-else-if="step.op === 'dedupe' || step.op === 'dropEmpty'">
        <div class="flex flex-wrap gap-1">
          <button
            v-for="col in columnOptions"
            :key="col.value"
            type="button"
            class="rounded border px-2 py-0.5 text-[11px] transition-colors"
            :class="step.keys.includes(col.value) ? 'is-selected' : ''"
            style="border-color: var(--border-default); color: var(--text-secondary)"
            @click=";(() => { const set = new Set(step.keys); if (set.has(col.value)) set.delete(col.value); else set.add(col.value); patchStep(index, { keys: [...set] }) })()"
          >
            {{ col.label }}
          </button>
        </div>
      </template>
      <!-- rename：旧名 → 新名 行编辑 -->
      <template v-else-if="step.op === 'rename'">
        <div v-for="(to, from) in step.map" :key="from" class="mb-1 flex items-center gap-1.5">
          <span class="w-24 flex-none truncate text-[11px]" :title="from" style="color: var(--text-secondary)">{{ from }}</span>
          <UiInput
            class="min-w-0 flex-1"
            :model-value="to"
            @update:model-value="(v: string) => { const map = { ...(step.map) }; if (v) map[from] = v; else delete map[from]; patchStep(index, { map }) }"
          />
          <UiIconButton icon="trash" size="sm" @click=";(() => { const map = { ...(step.map) }; delete map[from]; patchStep(index, { map }) })()" />
        </div>
        <UiSelect
          v-if="Object.keys(step.map).length < columnOptions.length"
          class="w-full"
          :model-value="''"
          :options="[{ label: t('board.ppRenameAdd'), value: '' }, ...columnOptions.filter((c) => !(c.value in step.map))]"
          @update:model-value="(v: string | number) => { if (v) { const map = { ...(step.map), [String(v)]: '' }; patchStep(index, { map }) } }"
        />
      </template>
      <!-- sort：键列 + 方向 -->
      <template v-else-if="step.op === 'sort'">
        <div class="flex items-center gap-1.5">
          <UiSelect
            class="min-w-0 flex-1"
            :model-value="step.key"
            :options="columnOptions"
            @update:model-value="(v: string) => patchStep(index, { key: v })"
          />
          <UiSegmented
            class="flex-none"
            :model-value="step.desc ? 'desc' : 'asc'"
            :items="[{ label: t('board.ppAsc'), value: 'asc' }, { label: t('board.ppDesc'), value: 'desc' }]"
            size="sm"
            @update:model-value="(v: string) => patchStep(index, { desc: v === 'desc' })"
          />
        </div>
      </template>
      <!-- filterEx：键列 + 比较符 + 值 -->
      <template v-else-if="step.op === 'filterEx'">
        <div class="flex items-center gap-1.5">
          <UiSelect
            class="min-w-0 flex-1"
            :model-value="step.key"
            :options="columnOptions"
            @update:model-value="(v: string) => patchStep(index, { key: v })"
          />
          <UiSelect
            class="w-20 flex-none"
            :model-value="step.cmp"
            :options="cmpOptions"
            @update:model-value="(v: string) => patchStep(index, { cmp: v })"
          />
          <UiInput
            class="min-w-0 flex-1"
            :model-value="String(step.value)"
            :placeholder="t('board.ppFilterValue')"
            @update:model-value="(v: string) => { const n = Number(v); patchStep(index, { value: v !== '' && Number.isFinite(n) ? n : v }) }"
          />
        </div>
      </template>
      <!-- join：右数据源 + 连接类型 + 左右键 + 取列 + 前缀 -->
      <template v-else-if="step.op === 'join'">
        <div class="flex flex-col gap-1.5">
          <div class="flex items-center gap-1.5">
            <UiSelect
              class="min-w-0 flex-1"
              :model-value="step.rightDataSourceId"
              :options="sourceSelectOptions"
              :placeholder="t('board.ppJoinRightSource')"
              @update:model-value="(v: string) => { patchStep(index, { rightDataSourceId: v }); loadJoinRightColumns(v) }"
            />
            <UiSelect
              class="w-24 flex-none"
              :model-value="step.type"
              :options="joinTypeOptions"
              @update:model-value="(v: string) => patchStep(index, { type: v as typeof step.type })"
            />
          </div>
          <div class="flex items-center gap-1.5">
            <UiSelect
              class="min-w-0 flex-1"
              :model-value="step.leftKey"
              :options="columnOptions"
              :placeholder="t('board.ppJoinLeftKey')"
              @update:model-value="(v: string) => patchStep(index, { leftKey: v })"
            />
            <span class="flex-none text-[11px]" style="color: var(--text-tertiary, var(--text-secondary))">=</span>
            <UiSelect
              class="min-w-0 flex-1"
              :model-value="step.rightKey"
              :options="joinSelectOptions(step.rightDataSourceId)"
              :placeholder="t('board.ppJoinRightKey')"
              @update:model-value="(v: string) => patchStep(index, { rightKey: v })"
            />
          </div>
          <div class="flex flex-wrap gap-1">
            <button
              v-for="col in joinSelectOptions(step.rightDataSourceId)"
              :key="col.value"
              type="button"
              class="rounded border px-2 py-0.5 text-[11px] transition-colors"
              :class="step.select?.includes(col.value) ? 'is-selected' : ''"
              style="border-color: var(--border-default); color: var(--text-secondary)"
              :title="t('board.ppJoinSelectHint')"
              @click=";(() => { const set = new Set(step.select ?? []); if (!col.value) return; if (set.has(col.value)) set.delete(col.value); else set.add(col.value); patchStep(index, { select: [...set] }) })()"
            >
              {{ col.label }}
            </button>
            <span v-if="joinRightLoading === step.rightDataSourceId" class="text-[11px]" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.ppJoinLoadingColumns') }}</span>
            <span v-else-if="!joinRightColumns[step.rightDataSourceId]?.length" class="text-[11px]" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.ppJoinNoColumns') }}</span>
          </div>
          <UiInput
            class="w-full"
            :model-value="step.prefix ?? ''"
            :placeholder="t('board.ppJoinPrefixHint')"
            @update:model-value="(v: string) => patchStep(index, { prefix: v || undefined })"
          />
        </div>
      </template>
    </div>
    <UiSelect
      :model-value="''"
      block
      :options="[{ label: t('board.ppAddStep'), value: '' }, ...stepOpOptions]"
      @update:model-value="(v: string | number) => { if (v) addStep(String(v)) }"
    />
    <div class="text-[11px]" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.ppHint') }}</div>
  </div>
</template>

<style scoped>
/* 键列/取列多选 chips 选中态（与原抽屉内嵌段同款） */
.is-selected {
  background: color-mix(in srgb, var(--surface-inverse) 12%, transparent);
  border-color: var(--surface-inverse);
  color: var(--text-primary);
}
</style>
