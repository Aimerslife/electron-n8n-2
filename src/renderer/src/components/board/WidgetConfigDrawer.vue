<script setup lang="ts">
/**
 * 卡片配置抽屉：顶部 Tab（数据/字段/样式/高级）。
 * 数据：来源（数据源/静态 JSON）；字段：绑定维度/指标/聚合；
 * 样式：数值格式 + 图表配色 + 卡片外观（背景/边框/间距/标题区）；
 * 高级：ECharts option 覆盖。
 * 叙事卡（text/image/progress/kpiGrid/iframe）无数据 Tab，只出各自内容字段。
 */
import { computed, ref, watch } from 'vue'
import type { BoardWidget } from '@shared/types'
import { useI18n } from 'vue-i18n'
import UiField from '@/ui/UiField.vue'
import UiSelect from '@/ui/UiSelect.vue'
import UiInput from '@/ui/UiInput.vue'
import UiToggle from '@/ui/UiToggle.vue'
import UiButton from '@/ui/UiButton.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiSegmented from '@/ui/UiSegmented.vue'
import UiColorPicker from '@/ui/UiColorPicker.vue'
import MonacoEditor from '@/components/common/MonacoEditor.vue'
import { api } from '@/lib/api'

const props = defineProps<{ widget: BoardWidget | null }>()
const emit = defineEmits<{ close: []; change: [] }>()

const { t } = useI18n()

/* ---------------- 数据源 ---------------- */

/** 数据源列表（打开抽屉时拉一次） */
const sources = ref<Array<{ id: string; name: string; type: string }>>([])
/** 当前绑定数据源的候选列 */
const columns = ref<string[]>([])
const columnsLoading = ref(false)

watch(
  () => props.widget?.id,
  async () => {
    if (!sources.value.length) {
      try {
        sources.value = (await api.datasource.list()).map((s) => ({ id: s.id, name: s.name, type: s.type }))
      } catch {
        sources.value = []
      }
    }
  },
  { immediate: true }
)

/** 数据源变化 → 拉预览列作为字段候选 */
async function loadColumns(dataSourceId: string): Promise<void> {
  columns.value = []
  if (!dataSourceId) return
  columnsLoading.value = true
  try {
    const preview = await api.datasource.preview(dataSourceId, 5)
    columns.value = preview.columns
  } catch {
    columns.value = []
  } finally {
    columnsLoading.value = false
  }
}

watch(
  () => props.widget?.query.dataSourceId,
  (id) => {
    if (id) void loadColumns(id)
  },
  { immediate: true }
)

const widget = computed(() => props.widget)

/* ---------------- Tab 状态 ---------------- */

type TabKey = 'data' | 'fields' | 'style' | 'advanced'
const tab = ref<TabKey>('data')

const isDataCard = computed(() => ['kpi', 'chart', 'table', 'progress', 'kpiGrid'].includes(widget.value?.type ?? ''))
/** kpiGrid 的字段绑定在内容项里配（items[].field），字段 Tab 只给 chart/table/kpi/progress */
const showFieldsTab = computed(() => ['kpi', 'chart', 'table', 'progress'].includes(widget.value?.type ?? ''))

watch(
  () => props.widget?.id,
  () => {
    tab.value = 'data'
  }
)

const tabItems = computed(() => {
  const items: Array<{ label: string; value: TabKey }> = []
  if (isDataCard.value) items.push({ label: t('board.tabData'), value: 'data' })
  if (showFieldsTab.value) items.push({ label: t('board.tabFields'), value: 'fields' })
  items.push({ label: t('board.tabStyle'), value: 'style' })
  if (widget.value?.type === 'chart') items.push({ label: t('board.tabAdvanced'), value: 'advanced' })
  return items
})

/* ---------------- 更新助手 ---------------- */

function setQuery(part: Partial<BoardWidget['query']>): void {
  if (!widget.value) return
  Object.assign(widget.value.query, part)
  emit('change')
}
function setBind(part: Partial<BoardWidget['bind']>): void {
  if (!widget.value) return
  Object.assign(widget.value.bind, part)
  emit('change')
}
function setStyle(part: Partial<BoardWidget['style']>): void {
  if (!widget.value) return
  Object.assign(widget.value.style, part)
  emit('change')
}
/** 外观：null 值键直接落对象（「跟随主题」语义），解析器会 clean 掉 */
function setAppearance(part: Partial<NonNullable<BoardWidget['appearance']>>): void {
  if (!widget.value) return
  if (!widget.value.appearance) widget.value.appearance = {}
  const target = widget.value.appearance as Record<string, unknown>
  for (const [k, v] of Object.entries(part)) {
    if (v === '' || v === null || v === undefined) delete target[k]
    else target[k] = v
  }
  emit('change')
}
function setField<K extends keyof BoardWidget>(key: K, value: BoardWidget[K]): void {
  if (!widget.value) return
  widget.value[key] = value
  emit('change')
}

const AGG_OPTIONS = ['sum', 'avg', 'max', 'min', 'count', 'none'] as const
const CHART_KINDS = ['line', 'bar', 'area', 'pie', 'scatter', 'funnel', 'gauge', 'radar', 'heatmap', 'waterfall', 'treemap', 'combo'] as const

/** inline 静态数据的 JSON 文本缓冲（解析失败不动原值） */
const inlineText = ref('')
const inlineError = ref<string | null>(null)
watch(
  () => props.widget?.id,
  () => {
    inlineText.value = widget.value?.query.rows?.length ? JSON.stringify(widget.value.query.rows, null, 1) : ''
    inlineError.value = null
  },
  { immediate: true }
)
function applyInline(): void {
  if (!widget.value) return
  try {
    const parsed = JSON.parse(inlineText.value || '[]') as Array<Record<string, unknown>>
    if (!Array.isArray(parsed)) throw new Error('not array')
    setQuery({ kind: 'inline', rows: parsed })
    inlineError.value = null
    columns.value = parsed.length ? Object.keys(parsed[0]) : []
  } catch (e) {
    inlineError.value = e instanceof Error ? e.message : String(e)
  }
}

/** optionOverride 的 Monaco 缓冲 */
const overrideText = ref('')
const overrideError = ref<string | null>(null)
watch(
  () => props.widget?.id,
  () => {
    overrideText.value = widget.value?.optionOverride ? JSON.stringify(widget.value.optionOverride, null, 1) : ''
    overrideError.value = null
  },
  { immediate: true }
)
function applyOverride(): void {
  if (!widget.value) return
  const text = overrideText.value.trim()
  if (!text) {
    setField('optionOverride', null)
    overrideError.value = null
    return
  }
  try {
    setField('optionOverride', JSON.parse(text) as Record<string, unknown>)
    overrideError.value = null
  } catch (e) {
    overrideError.value = e instanceof Error ? e.message : String(e)
  }
}

/** kpiGrid 内容项助手 */
function setItems(items: BoardWidget['items']): void {
  setField('items', items)
}
function addKpiItem(): void {
  if (!widget.value) return
  setItems([...(widget.value.items ?? []), { label: '', field: undefined, unit: '' }])
}
function patchKpiItem(index: number, part: Partial<NonNullable<BoardWidget['items']>[number]>): void {
  if (!widget.value?.items) return
  const next = [...widget.value.items]
  next[index] = { ...next[index], ...part }
  setItems(next)
}
function removeKpiItem(index: number): void {
  if (!widget.value?.items) return
  setItems(widget.value.items.filter((_, i) => i !== index))
}

/* ---------------- 外观局部状态映射 ---------------- */

const appearance = computed(() => (widget.value?.appearance ?? {}) as NonNullable<BoardWidget['appearance']>)

const bgModeItems = computed(() => [
  { label: t('board.bgTheme'), value: 'theme' },
  { label: t('board.bgSolid'), value: 'solid' },
  { label: t('board.bgGradient'), value: 'gradient' },
  { label: t('board.bgTransparent'), value: 'transparent' }
])
const alignItems = computed(() => [
  { label: t('board.alignLeft'), value: 'left' },
  { label: t('board.alignCenter'), value: 'center' },
  { label: t('board.alignRight'), value: 'right' }
])
const weightItems = computed(() => [
  { label: t('board.weightNormal'), value: 'normal' },
  { label: t('board.weightMedium'), value: 'medium' },
  { label: t('board.weightSemibold'), value: 'semibold' },
  { label: t('board.weightBold'), value: 'bold' }
])
const shadowItems = computed(() => [
  { label: t('board.shadowNone'), value: 'none' },
  { label: t('board.shadowSm'), value: 'sm' },
  { label: t('board.shadowMd'), value: 'md' },
  { label: t('board.shadowLg'), value: 'lg' }
])
const borderStyleItems = computed(() => [
  { label: t('board.borderSolid'), value: 'solid' },
  { label: t('board.borderDashed'), value: 'dashed' },
  { label: t('board.borderDotted'), value: 'dotted' }
])
const paletteItems = computed(() =>
  (['theme', 'tableau10', 'tableau20', 'monochrome', 'warm', 'cool'] as const).map((p) => ({ label: t(`board.palette_${p}`), value: p }))
)
const imageFitItems = computed(() => [
  { label: t('board.fitContain'), value: 'contain' },
  { label: t('board.fitCover'), value: 'cover' },
  { label: t('board.fitFill'), value: 'fill' }
])

/* ---------------- 选项 ---------------- */

const sourceOptions = computed(() => [
  { label: t('board.cfgSourceDatasource'), value: 'datasource' },
  { label: t('board.cfgSourceInline'), value: 'inline' }
])
const aggOptions = computed(() =>
  AGG_OPTIONS.map((a) => ({ label: t(`board.agg${a[0]!.toUpperCase()}${a.slice(1)}`), value: a }))
)
const kindOptions = computed(() => CHART_KINDS.map((k) => ({ label: t(`board.kind${k[0]!.toUpperCase()}${k.slice(1)}`), value: k })))
const typeOptions = computed(() => [
  { label: t('board.typeKpi'), value: 'kpi' },
  { label: t('board.typeChart'), value: 'chart' },
  { label: t('board.typeTable'), value: 'table' },
  { label: t('board.typeText'), value: 'text' },
  { label: t('board.typeImage'), value: 'image' },
  { label: t('board.typeProgress'), value: 'progress' },
  { label: t('board.typeKpiGrid'), value: 'kpiGrid' },
  { label: t('board.typeIframe'), value: 'iframe' }
])
const columnOptions = computed(() => columns.value.map((c) => ({ label: c, value: c })))
const sourceSelectOptions = computed(() => sources.value.map((s) => ({ label: `${s.name}（${s.type}）`, value: s.id })))

/** 类型切换：换 type 时把形态/内容字段清到位（避免脏字段） */
function switchType(next: string): void {
  if (!widget.value) return
  setField('type', next as BoardWidget['type'])
  if (next !== 'chart') setField('chartKind', undefined)
}
</script>

<template>
  <div v-if="widget" class="flex h-full flex-col">
    <!-- Tab 头 -->
    <div class="flex-none border-b px-3 pb-2 pt-1" style="border-color: var(--border-default)">
      <UiSegmented v-model="tab" :items="tabItems" size="sm" block />
    </div>

    <!-- Tab 面板：v-show 保活而非 v-if 销毁——数据/高级 Tab 里的 Monaco 切走即 dispose、
         切回再重建（大 JSON 时 dispose+重建数百 ms，即「转到字段卡顿」的来源）。
         隐藏面板 display:none，Monaco 实例与输入状态全保留，切换零开销。 -->
    <div class="flex min-h-0 flex-1 flex-col">
      <!-- ============ 数据 Tab ============ -->
      <div v-show="tab === 'data'" class="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto px-3 py-3">
        <UiField :label="t('board.cfgTitle')">
          <UiInput block :model-value="widget.title" @update:model-value="(v: string) => setField('title', v)" />
        </UiField>

        <UiField :label="t('board.cfgType')">
          <UiSelect
            block
            :model-value="widget.type"
            :options="typeOptions"
            @update:model-value="(v: string) => switchType(v)"
          />
        </UiField>

        <UiField v-if="widget.type === 'chart'" :label="t('board.cfgChartKind')">
          <UiSelect
            block
            :model-value="widget.chartKind ?? 'line'"
            :options="kindOptions"
            @update:model-value="(v: string) => setField('chartKind', v as BoardWidget['chartKind'])"
          />
        </UiField>

        <!-- 叙事卡内容字段 -->
        <template v-if="widget.type === 'text'">
          <UiField :label="t('board.cfgText')">
            <div class="h-32 overflow-hidden rounded border" style="border-color: var(--border-default)">
              <MonacoEditor :model-value="widget.text ?? ''" language="markdown" @update:model-value="(v: string) => setField('text', v)" />
            </div>
          </UiField>
        </template>
        <template v-else-if="widget.type === 'image'">
          <UiField :label="t('board.cfgImageSrc')">
            <UiInput block :model-value="widget.src ?? ''" :placeholder="'https://… 或 data:image/…'" @update:model-value="(v: string) => setField('src', v)" />
          </UiField>
          <UiField :label="t('board.cfgImageFit')">
            <UiSegmented block :model-value="widget.imageFit ?? 'contain'" :items="imageFitItems" size="sm" @update:model-value="(v: string) => setField('imageFit', v as BoardWidget['imageFit'])" />
          </UiField>
        </template>
        <template v-else-if="widget.type === 'iframe'">
          <UiField :label="t('board.cfgIframeUrl')">
            <UiInput block :model-value="widget.url ?? ''" placeholder="https://…" @update:model-value="(v: string) => setField('url', v)" />
          </UiField>
        </template>
        <template v-else-if="widget.type === 'kpiGrid'">
          <div class="flex flex-col gap-1.5">
            <div v-for="(item, index) in widget.items ?? []" :key="index" class="flex items-center gap-1.5">
              <UiInput class="min-w-0 flex-1" :model-value="item.label" :placeholder="t('board.cfgItemLabel')" @update:model-value="(v: string) => patchKpiItem(index, { label: v })" />
              <UiSelect class="w-30 flex-none" :model-value="item.field ?? ''" :options="columnOptions" @update:model-value="(v: string) => patchKpiItem(index, { field: v || undefined })" />
              <UiInput class="w-16 flex-none" :model-value="item.unit ?? ''" :placeholder="t('board.cfgUnit')" @update:model-value="(v: string) => patchKpiItem(index, { unit: v })" />
              <UiIconButton icon="trash" size="sm" class="flex-none" @click="removeKpiItem(index)" />
            </div>
            <UiButton size="sm" variant="ghost" @click="addKpiItem">+ {{ t('board.cfgAddItem') }}</UiButton>
          </div>
        </template>

        <!-- 数据卡：来源 -->
        <template v-if="isDataCard">
          <div class="h-px" style="background: var(--border-default)"></div>
          <UiField :label="t('board.cfgSource')">
            <UiSelect
              block
              :model-value="widget.query.kind"
              :options="sourceOptions"
              @update:model-value="(v: string) => setQuery({ kind: v as 'datasource' | 'inline' })"
            />
          </UiField>

          <template v-if="widget.query.kind === 'datasource'">
            <UiField :label="t('board.cfgDatasource')">
              <UiSelect
                block
                :model-value="widget.query.dataSourceId ?? ''"
                :options="sourceSelectOptions"
                :placeholder="t('board.cfgFieldHint')"
                @update:model-value="(v: string) => setQuery({ dataSourceId: v })"
              />
            </UiField>
          </template>
          <template v-else>
            <UiField :label="t('board.cfgInlineJson')">
              <div class="h-32 overflow-hidden rounded border" style="border-color: var(--border-default)">
                <MonacoEditor v-model="inlineText" language="json" />
              </div>
              <UiButton class="mt-1" size="sm" @click="applyInline">{{ t('common.confirm') }}</UiButton>
              <div v-if="inlineError" class="mt-1 text-xs" style="color: var(--state-danger)">{{ inlineError }}</div>
            </UiField>
          </template>

          <!-- 进度卡目标值 -->
          <UiField v-if="widget.type === 'progress'" :label="t('board.cfgTarget')">
            <UiInput
              block
              :model-value="String(widget.target ?? 100)"
              type="number"
              @update:model-value="(v: string) => setField('target', Number(v) || 0)"
            />
          </UiField>
        </template>
      </div>

      <!-- ============ 字段 Tab ============ -->
      <div v-show="tab === 'fields'" class="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto px-3 py-3">
        <div v-if="!columns.length && widget.query.kind !== 'inline'" class="text-xs" style="color: var(--text-tertiary, var(--text-secondary))">
          {{ t('board.cfgFieldHint') }}
        </div>
        <template v-else>
          <UiField :label="t('board.cfgCategory')">
            <UiSelect
              block
              :model-value="widget.bind.category ?? ''"
              :options="columnOptions"
              @update:model-value="(v: string) => setBind({ category: v || undefined })"
            />
          </UiField>
          <UiField v-if="widget.type !== 'table'" :label="t('board.cfgValue')">
            <div class="flex flex-col gap-1.5">
              <!-- 行容器占满（min-w-0）：选择器 flex-1 吃满除删除钮外的宽度——block(w-full) 在 flex 行里会被收缩到 0 宽 -->
              <div v-for="(field, index) in widget.bind.value ?? []" :key="index" class="flex min-w-0 items-center gap-1.5">
                <UiSelect
                  class="min-w-0 flex-1"
                  :model-value="field"
                  :options="columnOptions"
                  @update:model-value="(v: string) => { const next = [...((widget as NonNullable<typeof widget>).bind.value ?? [])]; next[index] = v; setBind({ value: next.filter(Boolean) }) }"
                />
                <UiIconButton icon="trash" size="sm" class="flex-none" @click="setBind({ value: (widget.bind.value ?? []).filter((_, i) => i !== index) })" />
              </div>
              <UiButton size="sm" variant="ghost" @click="setBind({ value: [...(widget.bind.value ?? []), ''] })">
                + {{ t('board.cfgValue') }}
              </UiButton>
            </div>
          </UiField>
          <UiField :label="t('board.cfgAgg')">
            <UiSelect
              block
              :model-value="widget.bind.agg ?? 'sum'"
              :options="aggOptions"
              @update:model-value="(v: string) => setBind({ agg: v as typeof AGG_OPTIONS[number] })"
            />
          </UiField>
          <UiField v-if="widget.type === 'chart'" :label="t('board.cfgSeriesBy')">
            <UiSelect
              block
              :model-value="widget.bind.seriesBy ?? ''"
              :options="columnOptions"
              @update:model-value="(v: string) => setBind({ seriesBy: v || undefined })"
            />
          </UiField>
          <UiField :label="t('board.cfgTopN')">
            <UiInput
              block
              :model-value="String(widget.bind.topN ?? 0)"
              type="number"
              @update:model-value="(v: string) => setBind({ topN: Number(v) || 0 })"
            />
          </UiField>

          <!-- 筛选器：bind.filters 已有后端实现（子串包含、AND 组合），这里是配置入口 -->
          <div class="flex flex-col gap-1.5">
            <div class="text-[11px] font-600" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.cfgFilters') }}</div>
            <div v-for="(f, index) in widget.bind.filters ?? []" :key="index" class="flex min-w-0 items-center gap-1.5">
              <UiSelect
                class="w-32 flex-none"
                :model-value="f.key"
                :options="columnOptions"
                @update:model-value="(v: string) => { const next = [...((widget as NonNullable<typeof widget>).bind.filters ?? [])]; next[index] = { ...next[index], key: v }; setBind({ filters: next.filter((x) => x.key) }) }"
              />
              <UiInput
                class="min-w-0 flex-1"
                :model-value="f.value"
                :placeholder="t('board.cfgFilterValue')"
                @update:model-value="(v: string) => { const next = [...((widget as NonNullable<typeof widget>).bind.filters ?? [])]; next[index] = { ...next[index], value: v }; setBind({ filters: next }) }"
              />
              <UiIconButton icon="trash" size="sm" class="flex-none" @click="setBind({ filters: (widget.bind.filters ?? []).filter((_, i) => i !== index) })" />
            </div>
            <UiButton size="sm" variant="ghost" @click="setBind({ filters: [...(widget.bind.filters ?? []), { key: columns[0] ?? '', value: '' }] })">
              + {{ t('board.cfgFilterAdd') }}
            </UiButton>
            <div class="text-[11px]" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.cfgFilterHint') }}</div>
          </div>
        </template>
      </div>

      <!-- ============ 样式 Tab ============ -->
      <div v-show="tab === 'style'" class="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto px-3 py-3">
        <!-- —— 标题区 —— -->
        <div class="text-[11px] font-600" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.secTitle') }}</div>
        <UiToggle :model-value="appearance.titleShow ?? true" :label="t('board.cfgShowTitle')" show-label @update:model-value="(v: boolean) => setAppearance({ titleShow: v })" />
        <UiField :label="t('board.cfgSubtitle')">
          <UiInput block :model-value="appearance.subtitle ?? ''" @update:model-value="(v: string) => setAppearance({ subtitle: v })" />
        </UiField>
        <div class="grid grid-cols-2 gap-2">
          <UiField :label="t('board.cfgTitleAlign')">
            <!-- 段高 30px + 上下 3px 内边距 = 36px，与同行的 UiSelect（--h-input）等高；双类名变体保证压过 sm 档内置高度 -->
            <UiSegmented block class="[&_.p-togglebutton.p-togglebutton]:!h-[30px]" :model-value="appearance.titleAlign ?? 'left'" :items="alignItems" size="sm" @update:model-value="(v: string) => setAppearance({ titleAlign: v as 'left' | 'center' | 'right' })" />
          </UiField>
          <UiField :label="t('board.cfgTitleWeight')">
            <UiSelect block :model-value="appearance.titleWeight ?? 'medium'" :options="weightItems" @update:model-value="(v: string) => setAppearance({ titleWeight: v as NonNullable<BoardWidget['appearance']>['titleWeight'] })" />
          </UiField>
        </div>
        <UiField :label="t('board.cfgTitleSize')">
          <UiInput block :model-value="String(appearance.titleSize ?? 12)" type="number" @update:model-value="(v: string) => setAppearance({ titleSize: Number(v) || 12 })" />
        </UiField>
        <UiField :label="t('board.cfgTitleColor')">
          <UiColorPicker :model-value="appearance.titleColor ?? ''" @update:model-value="(v: string) => setAppearance({ titleColor: v })" />
        </UiField>
        <UiToggle :model-value="Boolean(appearance.titleDivider)" :label="t('board.cfgTitleDivider')" show-label @update:model-value="(v: boolean) => setAppearance({ titleDivider: v })" />

        <div class="my-1 h-px" style="background: var(--border-default)"></div>

        <!-- —— 背景 —— -->
        <div class="text-[11px] font-600" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.secBackground') }}</div>
        <UiField :label="t('board.cfgBgMode')">
          <UiSegmented block :model-value="appearance.bgMode ?? 'theme'" :items="bgModeItems" size="sm" @update:model-value="(v: string) => setAppearance({ bgMode: v as NonNullable<BoardWidget['appearance']>['bgMode'] })" />
        </UiField>
        <UiField v-if="appearance.bgMode === 'solid'" :label="t('board.cfgBgColor')">
          <UiColorPicker :model-value="appearance.bgColor ?? ''" :theme-fallback="false" @update:model-value="(v: string) => setAppearance({ bgColor: v })" />
        </UiField>
        <template v-if="appearance.bgMode === 'gradient'">
          <UiField :label="t('board.cfgGradientFrom')">
            <UiColorPicker :model-value="appearance.bgGradient?.[0] ?? ''" :theme-fallback="false" @update:model-value="(v: string) => setAppearance({ bgGradient: [v, appearance.bgGradient?.[1] ?? '#ffffff'] })" />
          </UiField>
          <UiField :label="t('board.cfgGradientTo')">
            <UiColorPicker :model-value="appearance.bgGradient?.[1] ?? ''" :theme-fallback="false" @update:model-value="(v: string) => setAppearance({ bgGradient: [appearance.bgGradient?.[0] ?? '#6366f1', v] })" />
          </UiField>
        </template>

        <div class="my-1 h-px" style="background: var(--border-default)"></div>

        <!-- —— 边框与间距 —— -->
        <div class="text-[11px] font-600" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.secBorder') }}</div>
        <div class="grid grid-cols-2 gap-2">
          <UiField :label="t('board.cfgBorderWidth')">
            <UiInput block :model-value="String(appearance.borderWidth ?? 0)" type="number" @update:model-value="(v: string) => setAppearance({ borderWidth: Math.max(0, Number(v) || 0) })" />
          </UiField>
          <UiField :label="t('board.cfgBorderStyle')">
            <UiSelect block :model-value="appearance.borderStyle ?? 'solid'" :options="borderStyleItems" @update:model-value="(v: string) => setAppearance({ borderStyle: v as NonNullable<BoardWidget['appearance']>['borderStyle'] })" />
          </UiField>
        </div>
        <UiField :label="t('board.cfgBorderColor')">
          <UiColorPicker :model-value="appearance.borderColor ?? ''" @update:model-value="(v: string) => setAppearance({ borderColor: v })" />
        </UiField>
        <div class="grid grid-cols-2 gap-2">
          <UiField :label="t('board.cfgRadius')">
            <UiInput block :model-value="String(appearance.radius ?? 8)" type="number" @update:model-value="(v: string) => setAppearance({ radius: Math.max(0, Number(v) || 0) })" />
          </UiField>
          <UiField :label="t('board.cfgPadding')">
            <UiInput block :model-value="String(appearance.padding ?? 0)" type="number" @update:model-value="(v: string) => setAppearance({ padding: Math.max(0, Number(v) || 0) })" />
          </UiField>
        </div>
        <UiField :label="t('board.cfgShadow')">
          <UiSegmented block :model-value="appearance.shadow ?? 'sm'" :items="shadowItems" size="sm" @update:model-value="(v: string) => setAppearance({ shadow: v as NonNullable<BoardWidget['appearance']>['shadow'] })" />
        </UiField>

        <div class="my-1 h-px" style="background: var(--border-default)"></div>

        <!-- —— 图表配色 / 数值格式 —— -->
        <div class="text-[11px] font-600" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.secChart') }}</div>
        <UiField v-if="widget.type === 'chart'" :label="t('board.cfgPalette')">
          <UiSelect block :model-value="widget.style.palette ?? 'theme'" :options="paletteItems" @update:model-value="(v: string) => setStyle({ palette: v as BoardWidget['style']['palette'] })" />
        </UiField>
        <UiField v-if="widget.type === 'chart'" :label="t('board.cfgSeriesColors')">
          <div class="flex flex-col gap-1.5">
            <UiColorPicker
              v-for="(c, i) in widget.style.seriesColors ?? []"
              :key="i"
              :model-value="c"
              :theme-fallback="false"
              @update:model-value="(v: string) => { const next = [...((widget as NonNullable<typeof widget>).style.seriesColors ?? [])]; next[i] = v; setStyle({ seriesColors: next }) }"
            />
            <UiButton size="sm" variant="ghost" @click="setStyle({ seriesColors: [...(widget.style.seriesColors ?? []), '#6366f1'] })">
              + {{ t('board.cfgSeriesAdd') }}
            </UiButton>
          </div>
        </UiField>
        <UiField :label="t('board.cfgUnit')">
          <UiInput block :model-value="widget.style.unit ?? ''" @update:model-value="(v: string) => setStyle({ unit: v || undefined })" />
        </UiField>
        <UiField :label="t('board.cfgDecimals')">
          <UiInput block :model-value="String(widget.style.decimals ?? 0)" type="number" @update:model-value="(v: string) => setStyle({ decimals: Number(v) || 0 })" />
        </UiField>
        <UiToggle :model-value="widget.style.thousands ?? true" :label="t('board.cfgThousands')" show-label @update:model-value="(v: boolean) => setStyle({ thousands: v })" />
        <UiToggle v-if="widget.type !== 'chart' || !widget.bind.seriesBy" :model-value="Boolean(widget.style.percent)" :label="t('board.cfgPercent')" show-label @update:model-value="(v: boolean) => setStyle({ percent: v })" />
        <UiField :label="t('board.cfgDateFormat')">
          <UiInput block :model-value="widget.style.dateFormat ?? ''" :placeholder="'YYYY-MM-DD'" @update:model-value="(v: string) => setStyle({ dateFormat: v || undefined })" />
        </UiField>
        <template v-if="widget.type === 'chart'">
          <UiToggle :model-value="widget.style.smooth ?? true" :label="t('board.cfgSmooth')" show-label @update:model-value="(v: boolean) => setStyle({ smooth: v })" />
          <UiToggle v-if="widget.chartKind === 'bar'" :model-value="widget.style.stack ?? false" :label="t('board.cfgStack')" show-label @update:model-value="(v: boolean) => setStyle({ stack: v })" />
          <UiToggle v-if="widget.chartKind === 'pie'" :model-value="Boolean(widget.style.donut)" :label="t('board.cfgDonut')" show-label @update:model-value="(v: boolean) => setStyle({ donut: v ? 60 : 0 })" />
          <UiToggle
            v-if="['line', 'area', 'bar', 'scatter', 'combo'].includes(widget.chartKind ?? '')"
            :model-value="Boolean(widget.style.dataZoom)"
            :label="t('board.cfgDataZoom')"
            show-label
            @update:model-value="(v: boolean) => setStyle({ dataZoom: v })"
          />
        </template>
        <UiToggle v-if="widget.type === 'progress'" :model-value="Boolean(widget.style.donut)" :label="t('board.cfgDonutProgress')" show-label @update:model-value="(v: boolean) => setStyle({ donut: v ? 1 : 0 })" />
      </div>

      <!-- ============ 高级 Tab ============ -->
      <div v-show="tab === 'advanced'" class="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto px-3 py-3">
        <UiField :label="t('board.cfgOptionOverride')">
          <div class="h-40 overflow-hidden rounded border" style="border-color: var(--border-default)">
            <MonacoEditor v-model="overrideText" language="json" />
          </div>
          <UiButton class="mt-1" size="sm" @click="applyOverride">{{ t('common.confirm') }}</UiButton>
          <div v-if="overrideError" class="mt-1 text-xs" style="color: var(--state-danger)">{{ overrideError }}</div>
        </UiField>
      </div>
    </div>
  </div>
</template>
