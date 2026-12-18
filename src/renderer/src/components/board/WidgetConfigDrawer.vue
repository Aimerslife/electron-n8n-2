<script setup lang="ts">
/**
 * 卡片配置抽屉：顶部 Tab（数据/字段/样式/高级）。
 * 数据：来源（数据源/静态 JSON）；字段：绑定维度/指标/聚合；
 * 样式：数值格式 + 图表配色 + 卡片外观（背景/边框/间距/标题区）；
 * 高级：ECharts option 覆盖。
 * 叙事卡（text/image/progress/kpiGrid/iframe）无数据 Tab，只出各自内容字段。
 */
import { computed, ref, watch } from 'vue'
import type { BoardWidget, MarkLineSpec } from '@shared/types'
import { useI18n } from 'vue-i18n'
import { useWorkflowStore } from '@/stores/workflow'
import StepChainEditor from './StepChainEditor.vue'
import { joinDiagRows, type JoinDiagRow } from '@/lib/join-diag'
import UiField from '@/ui/UiField.vue'
import UiSelect from '@/ui/UiSelect.vue'
import UiInput from '@/ui/UiInput.vue'
import UiToggle from '@/ui/UiToggle.vue'
import UiButton from '@/ui/UiButton.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiSegmented from '@/ui/UiSegmented.vue'
import UiColorPicker from '@/ui/UiColorPicker.vue'
import WidgetAppearanceForm from './WidgetAppearanceForm.vue'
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

/* ---------------- 工作流数据集 ----------------
 * kind=workflow：绑定某工作流最近一次成功运行的节点输出作为行集。
 * 节点清单来自主进程（读 run_record.context.nodeOutputs 的键），字段列
 * 由一次真实 runQuery 推导（工作流输出没有 datasource.preview 这类预览通道）。 */

const workflowStore = useWorkflowStore()
const wfNodes = ref<Array<{ key: string; preview: string }>>([])
const wfLastEndedAt = ref('')

watch(
  () => props.widget?.id,
  async () => {
    if (!workflowStore.summaries.length) {
      try {
        await workflowStore.refresh()
      } catch {
        // 列表拉不到按空处理（下拉为空，用户可稍后重开抽屉）
      }
    }
  },
  { immediate: true }
)

const workflowOptions = computed(() =>
  workflowStore.summaries.filter((s) => !s.archived).map((s) => ({ label: s.name, value: s.id }))
)

watch(
  () => props.widget?.query.workflowId,
  async (wfId) => {
    wfNodes.value = []
    wfLastEndedAt.value = ''
    if (props.widget?.query.kind !== 'workflow' || !wfId) return
    try {
      const out = await api.dashboard.workflowOutput(wfId)
      if (out) {
        wfNodes.value = out.nodes
        wfLastEndedAt.value = out.endedAt
      }
    } catch {
      // 无成功运行记录：节点下拉为空 + 提示先运行一次
    }
  },
  { immediate: true }
)

/** workflow 数据的字段列：跑一次真实取数（agg=none 直取原始行）拿列名 */
async function loadWorkflowColumns(): Promise<void> {
  const w = props.widget
  if (!w || w.query.kind !== 'workflow' || !w.query.workflowId || !w.query.nodeKey) {
    columns.value = []
    return
  }
  columnsLoading.value = true
  try {
    const result = await api.dashboard.runQuery({ widgetId: w.id, query: w.query, bind: { agg: 'none' } })
    columns.value = result.columns
  } catch {
    columns.value = []
  } finally {
    columnsLoading.value = false
  }
}

watch(
  () => [props.widget?.query.kind, props.widget?.query.workflowId, props.widget?.query.nodeKey, props.widget?.query.dataPath],
  ([kind]) => {
    if (kind === 'workflow') void loadWorkflowColumns()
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
/** 系列色覆盖：逐位写入（与新增按钮同一条 setStyle 链路，保证 markDirty 一致） */
function setSeriesColor(index: number, color: string): void {
  if (!widget.value) return
  const next = [...(widget.value.style.seriesColors ?? [])]
  next[index] = color
  setStyle({ seriesColors: next })
}
/** 删除某一系列色；删空时把键整个摘掉，回落调色板（避免留下空数组） */
function removeSeriesColor(index: number): void {
  if (!widget.value) return
  const next = (widget.value.style.seriesColors ?? []).filter((_, i) => i !== index)
  if (next.length) {
    setStyle({ seriesColors: next })
    return
  }
  delete widget.value.style.seriesColors
  emit('change')
}

/* ---------------- 参考线 / 参考区间 ---------------- */

/** 参考线行：旧单值 markLine 归一化为首行（编辑后统一写 markLines，避免两处配置打架） */
const markLineRows = computed<MarkLineSpec[]>(() => {
  const s = widget.value?.style
  if (!s) return []
  const legacy: MarkLineSpec[] = s.markLine ? [{ value: s.markLine.value, label: s.markLine.label }] : []
  return [...legacy, ...(s.markLines ?? [])]
})
function writeMarkLineRows(rows: MarkLineSpec[]): void {
  if (!widget.value) return
  // 旧单值字段迁到 markLines：同一张卡只留一套参考线配置
  if (widget.value.style.markLine) delete widget.value.style.markLine
  setStyle({ markLines: rows.length ? rows : undefined })
}
function patchMarkLineRow(index: number, part: Partial<MarkLineSpec>): void {
  writeMarkLineRows(markLineRows.value.map((row, i) => (i === index ? { ...row, ...part } : row)))
}
function addMarkLine(): void {
  writeMarkLineRows([...markLineRows.value, { value: 0 }])
}
function removeMarkLine(index: number): void {
  writeMarkLineRows(markLineRows.value.filter((_, i) => i !== index))
}

/** 参考区间（两值之间着色）：两端都填才生效；清空任一端即撤掉 */
function setMarkAreaPart(part: { from?: number | ''; to?: number | ''; label?: string }): void {
  if (!widget.value) return
  const cur = widget.value.style.markArea ?? { from: 0, to: 0 }
  const from = part.from === undefined ? cur.from : part.from === '' ? undefined : Number(part.from)
  const to = part.to === undefined ? cur.to : part.to === '' ? undefined : Number(part.to)
  const label = part.label === undefined ? cur.label : part.label || undefined
  if (from === undefined || to === undefined || !Number.isFinite(from) || !Number.isFinite(to)) {
    setStyle({ markArea: null })
    return
  }
  setStyle({ markArea: { from, to, label } })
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
/** widget 顶层可选字段的兜底写入（undefined = 删除键，保持落库干净） */
function patchWidget(part: Partial<BoardWidget>): void {
  if (!widget.value) return
  const target = widget.value as unknown as Record<string, unknown>
  for (const [k, v] of Object.entries(part)) {
    if (v === undefined) delete target[k]
    else target[k] = v
  }
  emit('change')
}

const AGG_OPTIONS = ['sum', 'avg', 'max', 'min', 'count', 'distinctCount', 'median', 'none'] as const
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
  { label: t('board.cfgSourceWorkflow'), value: 'workflow' },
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

/** 卡片跳转的站内看板下拉（排除自身；打开抽屉时拉一次） */
const boardOptions = ref<Array<{ label: string; value: string }>>([])
watch(
  () => props.widget?.id,
  () => {
    void (async () => {
      try {
        const list = await api.dashboard.list()
        boardOptions.value = list
          .filter((b) => b.id !== props.widget?.id)
          .map((b) => ({ label: b.name, value: b.id }))
      } catch {
        boardOptions.value = []
      }
    })()
  },
  { immediate: true }
)

/** 类型切换：换 type 时把形态/内容字段清到位（避免脏字段） */
function switchType(next: string): void {
  if (!widget.value) return
  setField('type', next as BoardWidget['type'])
  if (next !== 'chart') setField('chartKind', undefined)
}

/* ---------------- 预处理步骤链（bind.steps 编辑）：编辑器抽为共用组件 StepChainEditor ---------------- */

/** join 参数（右源/类型/键/取列/前缀）变化 → 300ms 防抖后用当前完整 bind 试跑取数 */

/** 诊断行格式化抽到 lib/join-diag（数据源页 view 预览共用同一渲染） */
const joinDiags = ref<JoinDiagRow[]>([])
const joinDiagRunning = ref(false)

/** 步骤链变化 → 有 join 时 300ms 防抖试跑（诊断展示连接质量） */
watch(
  () =>
    JSON.stringify(
      (widget.value?.bind.steps ?? [])
        .filter((s) => s.op === 'join')
        .map((s) => ({ ...s }))
    ),
  () => {
    if (!widget.value) return
    const hasJoin = (widget.value.bind.steps ?? []).some((s) => s.op === 'join')
    if (!hasJoin) {
      joinDiags.value = []
      return
    }
    // join 没配完（刚添加还没选右表/连接键）时先不发试跑——schema min(1) 会拒绝并回显 issue JSON
    const joinReady = (widget.value.bind.steps ?? []).every(
      (s) => s.op !== 'join' || (s.rightDataSourceId !== '' && s.leftKey.trim() !== '' && s.rightKey.trim() !== '')
    )
    if (!joinReady) {
      joinDiags.value = []
      return
    }
    joinDiagRunning.value = true
    window.clearTimeout(diagTimer)
    diagTimer = window.setTimeout(async () => {
      const w = widget.value
      if (!w) return
      try {
        const result = await api.dashboard.runQuery({ widgetId: w.id, query: w.query, bind: w.bind })
        joinDiags.value = joinDiagRows(result.joinDiags ?? [], t)
      } catch (error) {
        joinDiags.value = [
          {
            label: t('board.ppJoinDiagFail'),
            detail: error instanceof Error ? error.message : String(error),
            tone: 'danger'
          }
        ]
      } finally {
        joinDiagRunning.value = false
      }
    }, 300)
  }
)
let diagTimer = 0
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
              @update:model-value="(v: string) => setQuery({ kind: v as BoardWidget['query']['kind'] })"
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
          <template v-else-if="widget.query.kind === 'workflow'">
            <UiField :label="t('board.cfgWorkflow')">
              <UiSelect
                block
                :model-value="widget.query.workflowId ?? ''"
                :options="workflowOptions"
                :placeholder="t('board.cfgFieldHint')"
                @update:model-value="(v: string | number) => setQuery({ workflowId: String(v) || undefined, nodeKey: undefined })"
              />
            </UiField>
            <template v-if="widget.query.workflowId">
              <UiField :label="t('board.cfgWorkflowNode')">
                <UiSelect
                  block
                  :model-value="widget.query.nodeKey ?? ''"
                  :options="wfNodes.map((n) => ({ label: n.key, value: n.key }))"
                  :placeholder="t('board.cfgWorkflowNodeHint')"
                  @update:model-value="(v: string | number) => setQuery({ nodeKey: String(v) })"
                />
              </UiField>
              <div v-if="wfLastEndedAt" class="text-xs" style="color: var(--text-tertiary, var(--text-secondary))">
                {{ t('board.cfgWorkflowLastRun', { time: new Date(wfLastEndedAt).toLocaleString() }) }}
              </div>
              <div v-else class="text-xs" style="color: var(--state-warning)">
                {{ t('board.cfgWorkflowNoRun') }}
              </div>
              <UiField :label="t('board.cfgDataPath')">
                <UiInput
                  block
                  :model-value="widget.query.dataPath ?? ''"
                  :placeholder="'$.result.rows'"
                  @update:model-value="(v: string) => setQuery({ dataPath: v || undefined })"
                />
              </UiField>
              <div class="text-xs" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.cfgWorkflowHint') }}</div>
            </template>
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
          <UiField v-if="widget.type === 'chart' && widget.bind.category" :label="t('board.cfgDrillField')">
            <UiSelect
              block
              :model-value="widget.bind.drillField ?? ''"
              :options="[{ label: t('board.drillNone'), value: '' }, ...columnOptions]"
              @update:model-value="(v: string) => setBind({ drillField: v || undefined })"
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
          <!-- 维度排序方向：desc 按指标降序（默认）/ asc 升序 / raw 保持行集原序（时间轴） -->
          <UiField v-if="widget.bind.category" :label="t('board.cfgCategorySort')">
            <UiSelect
              block
              :model-value="widget.bind.categorySort ?? 'desc'"
              :options="[
                { label: t('board.sortDesc'), value: 'desc' },
                { label: t('board.sortAsc'), value: 'asc' },
                { label: t('board.sortRaw'), value: 'raw' }
              ]"
              @update:model-value="(v: string | number) => setBind({ categorySort: v as BoardWidget['bind']['categorySort'] })"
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

          <!-- 预处理步骤链：filterRows 之后、聚合之前的声明式变换（主/worker 同源执行） -->
          <div class="flex flex-col gap-1.5">
            <div class="text-[11px] font-600" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.ppTitle') }}</div>
            <StepChainEditor
              :steps="widget.bind.steps ?? []"
              :columns="columns"
              :sources="sources"
              @update:steps="(s) => setBind({ steps: s })"
            />
            <!-- join 诊断：试跑结果展示（匹配率 / 未匹配 / 键重复） -->
            <template v-if="joinDiags.length || joinDiagRunning">
              <div class="mt-1 flex flex-col gap-1 rounded border p-1.5" style="border-color: var(--border-subtle, var(--border-default))">
                <div class="text-[11px] font-600" style="color: var(--text-secondary)">
                  {{ t('board.ppJoinDiagSection') }}
                  <span v-if="joinDiagRunning">{{ t('board.ppJoinDiagRunning') }}</span>
                </div>
                <div v-for="(d, i) in joinDiags" :key="i" class="text-[11px] leading-snug">
                  <span
                    class="font-600"
                    :style="{ color: d.tone === 'danger' ? 'var(--state-danger, #dc2626)' : d.tone === 'warning' ? 'var(--state-warning, #d97706)' : 'var(--text-secondary)' }"
                  >{{ d.label }}</span>
                  <span style="color: var(--text-tertiary, var(--text-secondary))"> · {{ d.detail }}</span>
                </div>
              </div>
            </template>
          </div>
        </template>
      </div>

      <!-- ============ 样式 Tab ============ -->
      <div v-show="tab === 'style'" class="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto px-3 py-3">
        <!-- —— 卡片外观（标题区/标题框/背景/边框与间距）—— -->
        <!-- 控件抽到 WidgetAppearanceForm：板级「默认外观」弹窗复用同一套表单，避免字段漂移 -->
        <WidgetAppearanceForm :value="appearance" show-lock @patch="setAppearance" />

        <div class="my-1 h-px" style="background: var(--border-default)"></div>

        <!-- —— 图表配色 / 数值格式 —— -->
        <div class="text-[11px] font-600" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.secChart') }}</div>
        <UiField v-if="widget.type === 'chart'" :label="t('board.cfgPalette')">
          <UiSelect block :model-value="widget.style.palette ?? 'theme'" :options="paletteItems" @update:model-value="(v: string) => setStyle({ palette: v as BoardWidget['style']['palette'] })" />
        </UiField>
        <UiField v-if="widget.type === 'chart'" :label="t('board.cfgSeriesColors')">
          <div class="flex flex-col gap-1.5">
            <div
              v-for="(c, i) in widget.style.seriesColors ?? []"
              :key="i"
              class="flex items-center gap-1"
              :data-testid="`ui-series-color-${i}`"
            >
              <div class="min-w-0 flex-1">
                <UiColorPicker
                  :model-value="c"
                  :theme-fallback="false"
                  @update:model-value="(v: string) => setSeriesColor(i, v)"
                />
              </div>
              <UiIconButton
                icon="trash"
                size="sm"
                :title="t('common.delete')"
                :data-testid="`ui-series-color-remove-${i}`"
                @click="removeSeriesColor(i)"
              />
            </div>
            <UiButton size="sm" variant="ghost" @click="setStyle({ seriesColors: [...(widget.style.seriesColors ?? []), '#6366f1'] })">
              + {{ t('board.cfgSeriesAdd') }}
            </UiButton>
          </div>
        </UiField>
        <UiField :label="t('board.cfgUnit')">
          <UiInput block :model-value="widget.style.unit ?? ''" @update:model-value="(v: string) => setStyle({ unit: v || undefined })" />
        </UiField>
        <UiField v-if="widget.type === 'kpi'" :label="t('board.cfgCompare')">
          <UiSelect
            block
            :model-value="widget.style.compare ?? ''"
            :options="[
              { label: t('board.compareNone'), value: '' },
              { label: t('board.comparePrev'), value: 'prev' },
              { label: t('board.compareYoy'), value: 'yoy' }
            ]"
            @update:model-value="(v: string | number) => setStyle({ compare: (v === '' ? undefined : v) as BoardWidget['style']['compare'] })"
          />
        </UiField>
        <UiToggle v-if="widget.type === 'kpi' && widget.style.compare" :model-value="Boolean(widget.style.compareInverted)" :label="t('board.cfgCompareInverted')" show-label @update:model-value="(v: boolean) => setStyle({ compareInverted: v })" />
        <UiField v-if="widget.type === 'kpi'" :label="t('board.cfgTarget')">
          <UiInput block :model-value="widget.target ?? ''" type="number" :placeholder="t('board.cfgTargetHint')" @update:model-value="(v: string) => patchWidget({ target: v === '' ? undefined : Number(v) })" />
        </UiField>
        <div v-if="widget.type === 'kpi'" class="text-[11px]" style="color: var(--text-tertiary, var(--text-secondary))">
          {{ t('board.kpiMiniHint') }}
        </div>
        <!-- —— 数值卡字号与颜色（KPI / KPI 网格共用） —— -->
        <template v-if="widget.type === 'kpi' || widget.type === 'kpiGrid'">
          <div class="my-1 h-px" style="background: var(--border-default)"></div>
          <div class="text-[11px] font-600" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.secValueFont') }}</div>
          <div class="grid grid-cols-2 gap-2">
            <UiField :label="t('board.cfgValueSize')">
              <UiInput
                block
                type="number"
                placeholder="auto"
                :model-value="widget.style.valueSize ?? ''"
                @update:model-value="(v: string) => setStyle({ valueSize: v === '' ? undefined : Math.max(0, Number(v) || 0) })"
              />
            </UiField>
            <UiField :label="t('board.cfgLabelSize')">
              <UiInput
                block
                type="number"
                placeholder="11"
                :model-value="widget.style.labelSize ?? ''"
                @update:model-value="(v: string) => setStyle({ labelSize: v === '' ? undefined : Math.max(0, Number(v) || 0) })"
              />
            </UiField>
          </div>
          <UiField :label="t('board.cfgValueColor')">
            <UiColorPicker :model-value="widget.style.valueColor ?? ''" @update:model-value="(v: string) => setStyle({ valueColor: v || undefined })" />
          </UiField>
          <div class="text-[11px]" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.cfgValueSizeHint') }}</div>
        </template>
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

          <!-- —— 字号 / 数据标签（全部图表形态共用） —— -->
          <div class="my-1 h-px" style="background: var(--border-default)"></div>
          <div class="text-[11px] font-600" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.secChartFont') }}</div>
          <div class="grid grid-cols-2 gap-2">
            <UiField :label="t('board.cfgLegendSize')">
              <UiInput block type="number" placeholder="11" :model-value="widget.style.legendSize ?? ''" @update:model-value="(v: string) => setStyle({ legendSize: v === '' ? undefined : Math.max(6, Number(v) || 11) })" />
            </UiField>
            <UiField :label="t('board.cfgTooltipSize')">
              <UiInput block type="number" placeholder="12" :model-value="widget.style.tooltipSize ?? ''" @update:model-value="(v: string) => setStyle({ tooltipSize: v === '' ? undefined : Math.max(8, Number(v) || 12) })" />
            </UiField>
          </div>
          <UiToggle :model-value="widget.style.dataLabelShow ?? false" :label="t('board.cfgDataLabel')" show-label @update:model-value="(v: boolean) => setStyle({ dataLabelShow: v })" />
          <template v-if="widget.style.dataLabelShow">
            <div class="grid grid-cols-2 gap-2">
              <UiField :label="t('board.cfgDataLabelSize')">
                <UiInput block type="number" placeholder="11" :model-value="widget.style.dataLabelSize ?? ''" @update:model-value="(v: string) => setStyle({ dataLabelSize: v === '' ? undefined : Math.max(6, Number(v) || 11) })" />
              </UiField>
              <UiField :label="t('board.cfgDataLabelPos')">
                <UiSelect
                  block
                  :model-value="widget.style.dataLabelPos ?? 'top'"
                  :options="[
                    { label: t('board.posTop'), value: 'top' },
                    { label: t('board.posInside'), value: 'inside' },
                    { label: t('board.posBottom'), value: 'bottom' }
                  ]"
                  @update:model-value="(v: string | number) => setStyle({ dataLabelPos: v as BoardWidget['style']['dataLabelPos'] })"
                />
              </UiField>
            </div>
          </template>

          <!-- —— 坐标轴 / 图例 / 参考线 / 动画 —— -->
          <template v-if="['line', 'area', 'bar', 'scatter', 'combo', 'heatmap'].includes(widget.chartKind ?? '')">
            <div class="my-1 h-px" style="background: var(--border-default)"></div>
            <div class="text-[11px] font-600" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.secAxis') }}</div>
            <div class="grid grid-cols-2 gap-2">
              <UiField :label="t('board.cfgYMin')">
                <UiInput block :model-value="widget.style.yMin ?? ''" type="number" placeholder="auto" @update:model-value="(v: string) => setStyle({ yMin: v === '' ? null : Number(v) })" />
              </UiField>
              <UiField :label="t('board.cfgYMax')">
                <UiInput block :model-value="widget.style.yMax ?? ''" type="number" placeholder="auto" @update:model-value="(v: string) => setStyle({ yMax: v === '' ? null : Number(v) })" />
              </UiField>
            </div>
            <UiField :label="t('board.cfgAxisRotate')">
              <UiSelect
                block
                :model-value="String(widget.style.axisRotate ?? 0)"
                :options="[0, 15, 30, 45, 90].map((n) => ({ label: `${n}°`, value: String(n) }))"
                @update:model-value="(v: string | number) => setStyle({ axisRotate: Number(v) || 0 })"
              />
            </UiField>
            <div class="grid grid-cols-2 gap-2">
              <UiField :label="t('board.cfgAxisLabelSize')">
                <UiInput block type="number" placeholder="10" :model-value="widget.style.axisLabelSize ?? ''" @update:model-value="(v: string) => setStyle({ axisLabelSize: v === '' ? undefined : Math.max(6, Number(v) || 10) })" />
              </UiField>
              <UiField :label="t('board.cfgAxisNameSize')">
                <UiInput block type="number" placeholder="10" :model-value="widget.style.axisNameSize ?? ''" @update:model-value="(v: string) => setStyle({ axisNameSize: v === '' ? undefined : Math.max(6, Number(v) || 10) })" />
              </UiField>
            </div>
            <UiField :label="t('board.cfgXAxisName')">
              <UiInput block :model-value="widget.style.xAxisName ?? ''" :placeholder="t('board.cfgXAxisNameHint')" @update:model-value="(v: string) => setStyle({ xAxisName: v || undefined })" />
            </UiField>
            <div class="grid grid-cols-2 gap-2">
              <UiField :label="t('board.cfgGridStyle')">
                <UiSelect
                  block
                  :model-value="widget.style.gridStyle ?? 'solid'"
                  :options="[
                    { label: t('board.borderSolid'), value: 'solid' },
                    { label: t('board.borderDashed'), value: 'dashed' },
                    { label: t('board.borderDotted'), value: 'dotted' }
                  ]"
                  @update:model-value="(v: string | number) => setStyle({ gridStyle: v as BoardWidget['style']['gridStyle'] })"
                />
              </UiField>
              <div class="flex flex-col justify-end gap-1 pb-1">
                <UiToggle :model-value="widget.style.gridShow ?? true" :label="t('board.cfgGridShow')" show-label @update:model-value="(v: boolean) => setStyle({ gridShow: v })" />
                <UiToggle :model-value="Boolean(widget.style.zeroLine)" :label="t('board.cfgZeroLine')" show-label @update:model-value="(v: boolean) => setStyle({ zeroLine: v })" />
              </div>
            </div>
            <UiToggle :model-value="widget.style.legendShow ?? false" :label="t('board.cfgLegendShow')" show-label @update:model-value="(v: boolean) => setStyle({ legendShow: v })" />
            <UiField v-if="widget.style.legendShow" :label="t('board.cfgLegendPos')">
              <UiSelect
                block
                :model-value="widget.style.legendPos ?? 'top'"
                :options="[
                  { label: t('board.legendTop'), value: 'top' },
                  { label: t('board.legendBottom'), value: 'bottom' },
                  { label: t('board.legendRight'), value: 'right' }
                ]"
                @update:model-value="(v: string | number) => setStyle({ legendPos: v as BoardWidget['style']['legendPos'] })"
              />
            </UiField>
            <!-- —— 参考线（多值，可配颜色/线型/粗细） —— -->
            <div class="text-[11px] font-600" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.secReference') }}</div>
            <div
              v-for="(row, i) in markLineRows"
              :key="i"
              class="flex flex-col gap-1.5 rounded border p-1.5"
              style="border-color: var(--border-default)"
            >
              <div class="grid grid-cols-2 gap-1.5">
                <UiField :label="t('board.cfgMarkValue')">
                  <UiInput block type="number" placeholder="—" :model-value="row.value" @update:model-value="(v: string) => patchMarkLineRow(i, { value: Number(v) || 0 })" />
                </UiField>
                <UiField :label="t('board.cfgMarkLabel')">
                  <UiInput block :model-value="row.label ?? ''" placeholder="目标" @update:model-value="(v: string) => patchMarkLineRow(i, { label: v || undefined })" />
                </UiField>
              </div>
              <div class="grid grid-cols-2 gap-1.5">
                <UiField :label="t('board.cfgMarkColor')">
                  <UiColorPicker :model-value="row.color ?? ''" :theme-fallback="false" @update:model-value="(v: string) => patchMarkLineRow(i, { color: v || undefined })" />
                </UiField>
                <div class="flex items-end gap-1">
                  <UiSelect
                    block
                    :model-value="row.style ?? 'dashed'"
                    :options="[
                      { label: t('board.borderSolid'), value: 'solid' },
                      { label: t('board.borderDashed'), value: 'dashed' },
                      { label: t('board.borderDotted'), value: 'dotted' }
                    ]"
                    @update:model-value="(v: string | number) => patchMarkLineRow(i, { style: v as MarkLineSpec['style'] })"
                  />
                  <UiIconButton icon="trash" size="sm" :title="t('common.delete')" @click="removeMarkLine(i)" />
                </div>
              </div>
            </div>
            <UiButton size="sm" variant="ghost" @click="addMarkLine">+ {{ t('board.cfgMarkAdd') }}</UiButton>

            <!-- —— 参考区间（两值之间着色） —— -->
            <div class="grid grid-cols-2 gap-2">
              <UiField :label="t('board.cfgAreaFrom')">
                <UiInput
                  block
                  type="number"
                  placeholder="—"
                  :model-value="widget.style.markArea?.from ?? ''"
                  @update:model-value="(v: string) => setMarkAreaPart({ from: v === '' ? '' : Number(v) || 0 })"
                />
              </UiField>
              <UiField :label="t('board.cfgAreaTo')">
                <UiInput
                  block
                  type="number"
                  placeholder="—"
                  :model-value="widget.style.markArea?.to ?? ''"
                  @update:model-value="(v: string) => setMarkAreaPart({ to: v === '' ? '' : Number(v) || 0 })"
                />
              </UiField>
            </div>
            <UiField :label="t('board.cfgAreaLabel')">
              <UiInput block :model-value="widget.style.markArea?.label ?? ''" :placeholder="t('board.cfgAreaLabelHint')" @update:model-value="(v: string) => setMarkAreaPart({ label: v })" />
            </UiField>

            <UiToggle :model-value="widget.style.animation ?? true" :label="t('board.cfgAnimation')" show-label @update:model-value="(v: boolean) => setStyle({ animation: v })" />
          </template>
        </template>

        <!-- —— 表格排版 —— -->
        <template v-if="widget.type === 'table'">
          <div class="my-1 h-px" style="background: var(--border-default)"></div>
          <div class="text-[11px] font-600" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.secTable') }}</div>
          <div class="grid grid-cols-2 gap-2">
            <UiField :label="t('board.cfgTableHeaderSize')">
              <UiInput block type="number" placeholder="11" :model-value="widget.style.tableHeaderSize ?? ''" @update:model-value="(v: string) => setStyle({ tableHeaderSize: v === '' ? undefined : Math.max(6, Number(v) || 11) })" />
            </UiField>
            <UiField :label="t('board.cfgTableCellSize')">
              <UiInput block type="number" placeholder="12" :model-value="widget.style.tableCellSize ?? ''" @update:model-value="(v: string) => setStyle({ tableCellSize: v === '' ? undefined : Math.max(6, Number(v) || 12) })" />
            </UiField>
          </div>
          <div class="grid grid-cols-2 gap-2">
            <UiField :label="t('board.cfgTableHeaderColor')">
              <UiColorPicker :model-value="widget.style.tableHeaderColor ?? ''" @update:model-value="(v: string) => setStyle({ tableHeaderColor: v || undefined })" />
            </UiField>
            <UiField :label="t('board.cfgTableHeaderBg')">
              <UiColorPicker :model-value="widget.style.tableHeaderBg ?? ''" :theme-fallback="false" @update:model-value="(v: string) => setStyle({ tableHeaderBg: v || undefined })" />
            </UiField>
          </div>
          <UiField :label="t('board.cfgTableDensity')">
            <UiSegmented
              block
              :model-value="widget.style.tableDensity ?? 'normal'"
              :items="[
                { label: t('board.densityCompact'), value: 'compact' },
                { label: t('board.densityNormal'), value: 'normal' },
                { label: t('board.densityRelaxed'), value: 'relaxed' }
              ]"
              size="sm"
              @update:model-value="(v: string) => setStyle({ tableDensity: v as BoardWidget['style']['tableDensity'] })"
            />
          </UiField>
          <UiToggle :model-value="Boolean(widget.style.tableZebra)" :label="t('board.cfgTableZebra')" show-label @update:model-value="(v: boolean) => setStyle({ tableZebra: v })" />
        </template>

        <!-- —— 文本卡排版 —— -->
        <template v-if="widget.type === 'text'">
          <div class="my-1 h-px" style="background: var(--border-default)"></div>
          <div class="text-[11px] font-600" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.secText') }}</div>
          <div class="grid grid-cols-2 gap-2">
            <UiField :label="t('board.cfgTextAlign')">
              <UiSegmented
                block
                class="[&_.p-togglebutton.p-togglebutton]:!h-[30px]"
                :model-value="widget.style.textAlign ?? 'left'"
                :items="[
                  { label: t('board.alignLeft'), value: 'left' },
                  { label: t('board.alignCenter'), value: 'center' },
                  { label: t('board.alignRight'), value: 'right' }
                ]"
                size="sm"
                @update:model-value="(v: string) => setStyle({ textAlign: v as BoardWidget['style']['textAlign'] })"
              />
            </UiField>
            <UiField :label="t('board.cfgTextVAlign')">
              <UiSelect
                block
                :model-value="widget.style.textVAlign ?? 'top'"
                :options="[
                  { label: t('board.posTop'), value: 'top' },
                  { label: t('board.posMiddle'), value: 'middle' },
                  { label: t('board.posBottom'), value: 'bottom' }
                ]"
                @update:model-value="(v: string | number) => setStyle({ textVAlign: v as BoardWidget['style']['textVAlign'] })"
              />
            </UiField>
          </div>
          <div class="grid grid-cols-2 gap-2">
            <UiField :label="t('board.cfgTextSize')">
              <UiInput block type="number" placeholder="12" :model-value="widget.style.textSize ?? ''" @update:model-value="(v: string) => setStyle({ textSize: v === '' ? undefined : Math.max(8, Number(v) || 12) })" />
            </UiField>
            <UiField :label="t('board.cfgTextLineHeight')">
              <UiInput block type="number" step="0.1" placeholder="1.6" :model-value="widget.style.textLineHeight ?? ''" @update:model-value="(v: string) => setStyle({ textLineHeight: v === '' ? undefined : Math.max(1, Number(v) || 1.6) })" />
            </UiField>
          </div>
        </template>
        <UiToggle v-if="widget.type === 'progress'" :model-value="Boolean(widget.style.donut)" :label="t('board.cfgDonutProgress')" show-label @update:model-value="(v: boolean) => setStyle({ donut: v ? 1 : 0 })" />
      </div>

      <!-- ============ 高级 Tab ============ -->
      <div v-show="tab === 'advanced'" class="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto px-3 py-3">
        <!-- —— 行为 —— -->
        <div class="text-[11px] font-600" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.secBehavior') }}</div>
        <UiToggle
          v-if="['kpi', 'chart', 'table', 'progress', 'kpiGrid'].includes(widget.type)"
          :model-value="Boolean(widget.hideWhenEmpty)"
          :label="t('board.cfgHideWhenEmpty')"
          show-label
          @update:model-value="(v: boolean) => patchWidget({ hideWhenEmpty: v || undefined })"
        />
        <UiField :label="t('board.cfgLinkUrl')">
          <UiInput block :model-value="widget.link?.url ?? ''" :placeholder="'https://…'" @update:model-value="(v: string) => patchWidget({ link: v ? { ...(widget as NonNullable<typeof widget>).link, url: v } : undefined })" />
        </UiField>
        <UiField :label="t('board.cfgLinkBoard')">
          <UiSelect
            block
            :model-value="widget.link?.boardId ?? ''"
            :options="[{ label: t('board.linkNone'), value: '' }, ...boardOptions]"
            @update:model-value="(v: string | number) => patchWidget({ link: v ? { ...(widget as NonNullable<typeof widget>).link, boardId: String(v) } : undefined })"
          />
        </UiField>
        <template v-if="widget.type === 'iframe'">
          <UiField :label="t('board.cfgIframeRefresh')">
            <UiSelect
              block
              :model-value="String(widget.refreshSec ?? 0)"
              :options="[
                { label: t('board.refreshOff'), value: '0' },
                { label: '30s', value: '30' },
                { label: '60s', value: '60' },
                { label: '300s', value: '300' }
              ]"
              @update:model-value="(v: string | number) => patchWidget({ refreshSec: Number(v) || 0 })"
            />
          </UiField>
        </template>
        <template v-if="widget.type === 'image'">
          <div class="grid grid-cols-2 gap-2">
            <UiField :label="t('board.cfgImageRadius')">
              <UiInput block :model-value="String(widget.imageRadius ?? 8)" type="number" @update:model-value="(v: string) => patchWidget({ imageRadius: Math.max(0, Number(v) || 0) })" />
            </UiField>
          </div>
          <UiToggle :model-value="Boolean(widget.imageBorder)" :label="t('board.cfgImageBorder')" show-label @update:model-value="(v: boolean) => patchWidget({ imageBorder: v })" />
        </template>

        <div class="my-1 h-px" style="background: var(--border-default)"></div>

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

<style scoped>
.is-selected {
  background: var(--surface-selected, var(--surface-chip));
  color: var(--text-primary);
}
</style>
