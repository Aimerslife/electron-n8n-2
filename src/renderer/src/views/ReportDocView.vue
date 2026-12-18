<script setup lang="ts">
/**
 * 结构化数据叙事报告页（P1）：列表态 / 渲染态 / 编辑态 三合一（路由 /reportdoc/:id?）。
 *
 * 数据模型 ReportDoc = { theme, sections:[{ title, subtitle, conclusions, blocks }] }；
 * 块级数据全部走 dashboard:runQuery（确定性取数），AI 只产出结论叙述
 * （reportdoc:generateNarration，主进程做数字白名单校验）。PDF 导出 = printToPDF
 * 打印「用户此刻看到的窗口」，与看板导出同款。
 */
import { computed, onActivated, onMounted, onBeforeUnmount, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import type {
  ChartKind,
  ChartPalette,
  ReportBlock,
  ReportDoc,
  ReportDocSummary,
  ReportPushTarget,
  ReportStylePack,
  SectionDoc,
  WidgetBind,
  WidgetQuery
} from '@shared/types'
import type { BoardResultSet } from '@shared/board-data'
import { kpiValueOf } from '@shared/board-data'
import { formatMetric } from '@shared/board-format'
import { api } from '@/lib/api'
import { renderMarkdown } from '@/lib/simple-md'
import { buildReportHtml } from '@/lib/report-export'
import { EXPORT_LIGHT_THEME } from '@shared/report/chart-option'
import {
  REPORT_BLOCK_ICONS as BLOCK_ICON,
  REPORT_BLOCK_KINDS,
  createReportBlock,
  isReportBlockEmpty,
  reportBlockLabelKey,
  type KpiItemView
} from '@/lib/report-blocks'
import {
  REPORT_STYLE_LIMITS,
  reportBackgroundCss,
  reportCssVars,
  reportTitleVisible,
  resolveReportStyle,
  type ReportBackgroundFit
} from '@/lib/report-style'
import { formatRelative } from '@/lib/format'
import { cleanPushTargets } from '@/lib/push-targets'
import {
  BUILTIN_PACKS,
  builtinPack,
  packTokenVars,
  resolveBlockShell,
  resolveNavTabs,
  resolveReportPack
} from '@/lib/report-pack'
import { useUiStore } from '@/stores/ui'
import { useWorkflowStore } from '@/stores/workflow'
import { useSettingsStore } from '@/stores/settings'
import ContextBar from '@/components/shell/ContextBar.vue'
import UiButton from '@/ui/UiButton.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiInput from '@/ui/UiInput.vue'
import UiSelect from '@/ui/UiSelect.vue'
import UiSegmented from '@/ui/UiSegmented.vue'
import UiEmpty from '@/ui/UiEmpty.vue'
import UiLoading from '@/ui/UiLoading.vue'
import UiField from '@/ui/UiField.vue'
import UiBadge from '@/ui/UiBadge.vue'
import UiIcon from '@/ui/UiIcon.vue'
import UiToggle from '@/ui/UiToggle.vue'
import UiColorPicker from '@/ui/UiColorPicker.vue'
import UiSlider from '@/ui/UiSlider.vue'
import UiCronBuilder from '@/ui/UiCronBuilder.vue'
import FeishuTargetList from '@/components/common/FeishuTargetList.vue'
import ConfirmDialog from '@/components/common/ConfirmDialog.vue'
import ReportDocChart from '@/components/board/ReportDocChart.vue'

const props = defineProps<{ id?: string }>()

const { t } = useI18n()
const router = useRouter()
/** 飞书应用机器人是否已启用（未启用时接收人列表给引导，不做硬阻断） */
const settings = useSettingsStore()
const feishuAppReady = computed(() => Boolean(settings.settings?.feishuApp?.enabled))
/** 当前报告是否有任一可达接收人（群 webhook 或启用的私聊）——生成前提示用 */
const hasPushChannel = computed(() => {
  const ch = current.value?.channels
  if (ch?.webhookUrl?.trim()) return true
  return Boolean(cleanPushTargets(ch?.targets)?.some((t) => t.enabled !== false))
})

/** 私聊推送形式选项（报告级统一选择；群 webhook 不受影响） */
const pushFormatOptions = computed(() => [
  { label: t('reportdoc.pushFormatCard'), value: 'card' },
  { label: t('reportdoc.pushFormatImage'), value: 'image' },
  { label: t('reportdoc.pushFormatPdf'), value: 'pdf' },
  { label: t('reportdoc.pushFormatHtml'), value: 'html' }
])

const ui = useUiStore()
const workflowStore = useWorkflowStore()

/* ---------------- 数据态 ---------------- */

const docs = ref<ReportDocSummary[]>([])
const loading = ref(false)
const current = ref<ReportDocSummary | null>(null)
const editing = ref(false)
const saving = ref(false)
const dirty = ref(false)

async function refresh(): Promise<void> {
  loading.value = true
  try {
    docs.value = await api.reportdoc.list()
  } catch (error) {
    ui.toast(t('reportdoc.title'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    loading.value = false
  }
}

function openDoc(id: string): void {
  const found = docs.value.find((d) => d.id === id)
  if (!found) return
  current.value = JSON.parse(JSON.stringify(found)) as ReportDocSummary
  dirty.value = false
  editing.value = false
  void loadRuns()
  void router.replace(`/reportdoc/${id}`)
}

function exitDoc(): void {
  closeDrawers()
  current.value = null
  editing.value = false
  void router.replace('/reportdoc')
}

/* ---------------- 列表态：新建 / 删除 ---------------- */

const creating = ref(false)
const newName = ref('')

/* —— 列表卡片元信息：数据源映射 + 块统计（失败静默降级） —— */

/** id → 数据源名称/类型（块取数「来自 xx」提示） */
const dataSourceNames = ref<Record<string, string>>({})
const dataSourceTypes = ref<Record<string, string>>({})

/** 数据源类型 → 图标名（webdav 走 globe 兜底） */
const DS_TYPE_ICON: Record<string, string> = {
  xlsx: 'file',
  api: 'globe',
  sqlite: 'database',
  mysql: 'database',
  postgres: 'database',
  webdav: 'globe'
}

/** 数据源类型 → 词条键后缀（title 提示用） */
const DS_TYPE_LABEL: Record<string, string> = {
  xlsx: 'typeXlsx',
  api: 'typeApi',
  sqlite: 'typeSqlite',
  mysql: 'typeMysql',
  postgres: 'typePostgres',
  webdav: 'typeWebdav'
}

/** 汇总一份报告的元信息：章节数 / 各类块计数 / 关联数据源（≤3）/ 推送渠道与排期状态 */
function docMeta(item: ReportDocSummary) {
  const blocks: ReportBlock[] = item.doc.sections.flatMap((s) => s.blocks ?? [])
  const blockCount: Partial<Record<ReportBlock['kind'], number>> = {}
  const dsIds = new Set<string>()
  for (const b of blocks) {
    blockCount[b.kind] = (blockCount[b.kind] ?? 0) + 1
    const q = b.kind === 'heroKpis' || b.kind === 'miniMetrics' ? null : (b as { query?: WidgetQuery }).query ?? null
    if (q?.kind === 'datasource' && q.dataSourceId) dsIds.add(q.dataSourceId)
    if (b.kind === 'heroKpis' || b.kind === 'miniMetrics') {
      for (const it of b.items) {
        if (it.query.kind === 'datasource' && it.query.dataSourceId) dsIds.add(it.query.dataSourceId)
      }
    }
  }
  const sources = [...dsIds]
    .map((id) => ({ id, name: dataSourceNames.value[id], type: dataSourceTypes.value[id] ?? '' }))
    .filter((s) => Boolean(s.name))
    .slice(0, 3)
  return {
    sections: item.doc.sections.length,
    blocks,
    blockCount,
    sources,
    hasChannel: Boolean(item.channels?.webhookUrl) || Boolean(cleanPushTargets(item.channels?.targets)?.length)
  }
}

async function createDoc(): Promise<void> {
  const name = newName.value.trim()
  if (!name) {
    ui.toast(t('reportdoc.nameRequired'), 'neutral')
    return
  }
  creating.value = true
  try {
    const created = await api.reportdoc.create({
      name,
      doc: { theme: {}, sections: [] }
    })
    newName.value = ''
    await refresh()
    openDoc(created.id)
    editing.value = true
  } catch (error) {
    ui.toast(t('reportdoc.create'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    creating.value = false
  }
}

const removeTarget = ref<{ id: string; name: string } | null>(null)

async function confirmRemove(): Promise<void> {
  if (!removeTarget.value) return
  try {
    await api.reportdoc.remove(removeTarget.value.id)
    if (current.value?.id === removeTarget.value.id) current.value = null
    await refresh()
  } catch (error) {
    ui.toast(t('reportdoc.delete'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    removeTarget.value = null
  }
}

/* ---------------- 取数（块级渲染共用） ---------------- */

type ResultSet = BoardResultSet
const resultCache = ref<Record<string, ResultSet>>({})

/** 缓存键：query+bind 序列化（同一章节内重复绑定只取一次数） */
function cacheKey(query: WidgetQuery, bind: WidgetBind): string {
  return JSON.stringify(query) + '::' + JSON.stringify(bind)
}

async function fetchOne(query: WidgetQuery, bind: WidgetBind): Promise<ResultSet | null> {
  const key = cacheKey(query, bind)
  if (resultCache.value[key]) return resultCache.value[key]
  try {
    const rs = await api.dashboard.runQuery({ widgetId: 'reportdoc', query, bind })
    resultCache.value[key] = rs
    return rs
  } catch {
    return null
  }
}

function clearCache(): void {
  resultCache.value = {}
}

const kpiViews = ref<Record<string, KpiItemView[]>>({})

/** 迷你指标行渲染值（键 = sIdx:bIdx；heroKpis 同款单值语义，无 delta） */
const miniViews = ref<Record<string, Array<{ label: string; text: string }>>>({})

/** 按块渲染 KPI 项（键 = sIdx:bIdx；一章多个 heroKpis/miniMetrics 块互不串） */
async function renderSectionKpis(section: SectionDoc, sIdx: number): Promise<void> {
  for (let bIdx = 0; bIdx < section.blocks.length; bIdx++) {
    const block = section.blocks[bIdx]
    if (block.kind === 'heroKpis') {
      const out: KpiItemView[] = []
      for (const item of block.items) {
        const rs = await fetchOne(item.query, item.bind)
        const raw = rs ? kpiValueOf(rs) : null
        let delta: string | null = null
        let deltaUp: boolean | null = null
        if (item.deltaBind) {
          const base = await fetchOne(item.deltaBind.query, item.deltaBind.bind)
          const baseVal = base ? kpiValueOf(base) : null
          if (raw !== null && baseVal !== null && baseVal !== 0) {
            const ratio = (raw - baseVal) / baseVal
            deltaUp = ratio > 0
            delta = `${ratio > 0 ? '+' : ''}${Math.round(Math.abs(ratio) * 100)}%`
          }
        }
        out.push({
          label: item.label,
          text: raw === null ? '—' : formatMetric(raw, { unit: item.unit, decimals: 2 }),
          delta,
          deltaUp
        })
      }
      kpiViews.value[`${sIdx}:${bIdx}`] = out
    } else if (block.kind === 'miniMetrics') {
      const out: Array<{ label: string; text: string }> = []
      for (const item of block.items) {
        const rs = await fetchOne(item.query, item.bind)
        const raw = rs ? kpiValueOf(rs) : null
        out.push({
          label: item.label,
          text: raw === null ? '—' : formatMetric(raw, { unit: item.unit, decimals: 2 })
        })
      }
      miniViews.value[`${sIdx}:${bIdx}`] = out
    }
  }
}

/* ---------------- AI 结论叙述 ---------------- */

const narratingIdx = ref(-1)
const narrationLevel = ref<Record<number, 'ai' | 'template'>>({})

async function genNarration(sIdx: number): Promise<void> {
  if (!current.value) return
  narratingIdx.value = sIdx
  try {
    const res = await api.reportdoc.generateNarration(current.value.id, sIdx)
    current.value.doc.sections[sIdx]?.conclusions.splice(0, current.value.doc.sections[sIdx]!.conclusions.length, ...res.conclusions)
    narrationLevel.value[sIdx] = res.level
    dirty.value = true
    ui.toast(t('reportdoc.narrationOk', { level: res.level === 'ai' ? t('reportdoc.narrationAi') : t('reportdoc.narrationTemplate') }), 'success')
  } catch (error) {
    ui.toast(t('reportdoc.narrationFail'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    narratingIdx.value = -1
  }
}

/* ---------------- 保存 / 导出 ---------------- */

/**
 * 落库当前编辑态（不关抽屉、不弹成功 toast）。
 *
 * 生成推送会先调它：主进程读的是数据库里的 channels，
 * 用户「在抽屉里加了接收人但没点保存就直接点生成」会静默不发任何消息——
 * 这是最容易踩的坑，所以生成前自动补一次保存。
 * 返回 false = 校验/请求失败（失败原因已 toast）。
 */
async function persist(): Promise<boolean> {
  if (!current.value) return false
  if (!current.value.doc.sections.length) {
    ui.toast(t('reportdoc.noSections'), 'neutral')
    return false
  }
  const name = current.value.name.trim()
  if (!name) {
    ui.toast(t('reportdoc.titleRequired'), 'neutral')
    return false
  }
  saving.value = true
  try {
    // 落库前清洗私聊接收人：空 open_id 行丢弃、名称兜底（schema 要求 name 非空）
    const channels = {
      webhookUrl: current.value.channels?.webhookUrl,
      targets: cleanPushTargets(current.value.channels?.targets),
      format: current.value.channels?.format ?? 'card'
    }
    const updated = await api.reportdoc.update({
      id: current.value.id,
      name,
      doc: current.value.doc,
      channels,
      cronExpr: current.value.cronExpr,
      scheduleArmed: current.value.scheduleArmed
    })
    current.value = updated
    dirty.value = false
    clearCache()
    return true
  } catch (error) {
    ui.toast(t('reportdoc.saveFail'), 'danger', error instanceof Error ? error.message : String(error))
    return false
  } finally {
    saving.value = false
  }
}

async function save(): Promise<void> {
  if (!(await persist())) return
  closeDrawers()
  ui.toast(t('reportdoc.saved'), 'success')
}

const exporting = ref(false)
const exportingHtml = ref(false)

/** 当前文档的导出上下文（渲染态数据直接序列化；未取数的块按空数据呈现） */
function exportContext() {
  return {
    chartData: chartData.value,
    kpiViews: kpiViews.value,
    miniViews: miniViews.value,
    // 导出页永远是白底纸张：图表文字/描边固定走浅色常量，
    // 用应用主题（暗黑下是浅色字）会在白底上直接看不见
    theme: EXPORT_LIGHT_THEME
  }
}

async function exportPdf(): Promise<void> {
  if (!current.value) return
  exporting.value = true
  try {
    const html = buildReportHtml(current.value, exportContext())
    const path = await api.reportdoc.exportPdf(current.value.name, html)
    if (path) ui.toast(t('reportdoc.exportOk', { path }), 'success')
  } catch (error) {
    ui.toast(t('reportdoc.exportFail'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    exporting.value = false
  }
}

/** 导出交互 HTML：自包含单文件（内嵌 echarts，浏览器打开图表可悬停/缩放） */
async function exportHtml(): Promise<void> {
  if (!current.value) return
  exportingHtml.value = true
  try {
    const html = buildReportHtml(current.value, exportContext())
    const path = await api.reportdoc.exportHtml(current.value.name, html)
    if (path) ui.toast(t('reportdoc.exportOk', { path }), 'success')
  } catch (error) {
    ui.toast(t('reportdoc.exportFail'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    exportingHtml.value = false
  }
}

/* ---------------- 生成推送（与定时调度同一管道） ---------------- */

const generating = ref(false)

async function generatePush(): Promise<void> {
  if (!current.value) return
  // 主进程按数据库里的 channels/targets 投递：编辑态未保存就先落库，
  // 否则「加了接收人直接点生成」会静默一条都不发。
  if (dirty.value && !(await persist())) return
  generating.value = true
  try {
    const run = await api.reportdoc.generate(current.value.id)
    // 报告生成成功 ≠ 送达成功：只要有一条投递失败（含「未配置接收人」）就按失败色提示原因
    const allOk = run.status === 'success' && run.pushes.every((p) => p.ok)
    ui.toast(
      run.status === 'success' ? t('reportdoc.genOk') : t('reportdoc.genFail'),
      allOk ? 'success' : 'danger',
      run.pushes.at(-1)?.message
    )
    void loadRuns()
  } catch (error) {
    ui.toast(t('reportdoc.genFail'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    generating.value = false
  }
}

/* ---------------- 推送历史 ---------------- */

interface DocRunView {
  id: string
  trigger: 'manual' | 'cron'
  startedAt: string
  status: 'success' | 'failed'
  narrationLevel: 'ai' | 'template'
  markdown: string
  error?: string
  pushes: Array<{ channel?: string; ok: boolean; message: string }>
}

/** 推送渠道标签：群 webhook / 飞书私聊（逐人一条） */
function channelLabel(channel?: string): string {
  if (channel === 'feishu') return t('feishu.pushLabel')
  if (channel === 'email') return 'Email'
  return 'Webhook'
}

const runs = ref<DocRunView[]>([])
const runsLoading = ref(false)
const expandedRunId = ref<string | null>(null)
const repushingId = ref<string | null>(null)

async function loadRuns(): Promise<void> {
  if (!current.value) return
  runsLoading.value = true
  try {
    runs.value = await api.reportdoc.runs(current.value.id, 20)
  } catch {
    runs.value = []
  } finally {
    runsLoading.value = false
  }
}

async function repush(run: DocRunView): Promise<void> {
  repushingId.value = run.id
  try {
    const updated = await api.reportdoc.push(run.id)
    ui.toast(t('reportdoc.pushOk'), 'success', updated.pushes.at(-1)?.message)
    void loadRuns()
  } catch (error) {
    ui.toast(t('reportdoc.pushFail'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    repushingId.value = null
  }
}

function timeStr(iso: string): string {
  const d = new Date(iso)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/* ---------------- 渠道与排期（编辑态配置区） ---------------- */

const testingWebhook = ref(false)

async function testWebhook(): Promise<void> {
  const url = current.value?.channels.webhookUrl?.trim()
  if (!url) return
  testingWebhook.value = true
  try {
    const result = await api.reportdoc.testWebhook(url)
    ui.toast(result.ok ? t('reportdoc.webhookOk') : t('reportdoc.webhookFail'), result.ok ? 'success' : 'danger', result.message)
  } catch (error) {
    ui.toast(t('reportdoc.webhookFail'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    testingWebhook.value = false
  }
}

const scheduleOn = computed({
  get: () => Boolean(current.value?.scheduleArmed),
  set: (v: boolean) => {
    if (current.value) {
      current.value.scheduleArmed = v
      markDirty()
    }
  }
})

function patchCron(expr: string): void {
  if (!current.value) return
  current.value.cronExpr = expr
  markDirty()
}

/* ---------------- 编辑态：章节与块操作 ---------------- */

function markDirty(): void {
  dirty.value = true
}

function addSection(): void {
  if (!current.value) return
  if (current.value.doc.sections.length >= 12) return
  current.value.doc.sections.push({
    title: t('reportdoc.sectionTitle'),
    conclusions: [],
    blocks: []
  })
  markDirty()
}

function removeSection(sIdx: number): void {
  if (!current.value) return
  current.value.doc.sections.splice(sIdx, 1)
  markDirty()
}

const blockTypeOptions = computed(() =>
  REPORT_BLOCK_KINDS.map((kind) => ({ label: t(reportBlockLabelKey(kind)), value: kind }))
)

/** 块类型词条（章节卡块头徽标 / 右侧面板块头共用，避免两处长三元漂移） */
function blockKindLabel(kind: ReportBlock['kind']): string {
  return t(reportBlockLabelKey(kind))
}

/** 条目被删光的块（结构还在但预览区什么都不显示）→ 画占位条，避免「块不见了」的错觉 */
function blockIsEmpty(block: ReportBlock): boolean {
  return isReportBlockEmpty(block)
}

function addBlock(sIdx: number, kind: string): void {
  const section = current.value?.doc.sections[sIdx]
  if (!section) return
  if (section.blocks.length >= 30) {
    ui.toast(t('reportdoc.blockLimit'), 'neutral')
    return
  }
  section.blocks.push(createReportBlock(kind, t))
  markDirty()
}

function removeBlock(sIdx: number, bIdx: number): void {
  const section = current.value?.doc.sections[sIdx]
  if (!section) return
  section.blocks.splice(bIdx, 1)
  markDirty()
}

/** 块上移/下移（越界静默忽略）；深拷贝保证复制块与原块不共享引用 */
function moveBlock(sIdx: number, bIdx: number, dir: -1 | 1): void {
  const section = current.value?.doc.sections[sIdx]
  if (!section) return
  const to = bIdx + dir
  if (to < 0 || to >= section.blocks.length) return
  const [b] = section.blocks.splice(bIdx, 1)
  section.blocks.splice(to, 0, b)
  markDirty()
}

function duplicateBlock(sIdx: number, bIdx: number): void {
  const section = current.value?.doc.sections[sIdx]
  if (!section || section.blocks.length >= 30) return
  const copy = JSON.parse(JSON.stringify(section.blocks[bIdx])) as ReportBlock
  section.blocks.splice(bIdx + 1, 0, copy)
  markDirty()
}

function duplicateSection(sIdx: number): void {
  if (!current.value || current.value.doc.sections.length >= 12) return
  const copy = JSON.parse(JSON.stringify(current.value.doc.sections[sIdx])) as SectionDoc
  current.value.doc.sections.splice(sIdx + 1, 0, copy)
  markDirty()
}

function moveSection(sIdx: number, dir: -1 | 1): void {
  if (!current.value) return
  const to = sIdx + dir
  if (to < 0 || to >= current.value.doc.sections.length) return
  const [s] = current.value.doc.sections.splice(sIdx, 1)
  current.value.doc.sections.splice(to, 0, s)
  markDirty()
}

const chartKindOptions = computed(() =>
  (['line', 'bar', 'pie', 'area', 'scatter', 'funnel', 'gauge', 'radar', 'heatmap', 'waterfall', 'treemap', 'combo'] as const).map((k) => ({
    label: k,
    value: k
  }))
)

const aggOptions = computed(() => [
  { label: t('board.aggSum'), value: 'sum' },
  { label: t('board.aggAvg'), value: 'avg' },
  { label: t('board.aggMax'), value: 'max' },
  { label: t('board.aggMin'), value: 'min' },
  { label: t('board.aggCount'), value: 'count' },
  { label: t('board.aggNone'), value: 'none' }
])

/* ---------------- 数据源列名（编辑态维度/指标下拉） ---------------- */

const dataSources = ref<Array<{ id: string; name: string }>>([])
const columnsCache = ref<Record<string, string[]>>({})

async function ensureDataSourceList(): Promise<void> {
  if (dataSources.value.length) return
  try {
    const list = await api.datasource.list()
    dataSources.value = list.map((d) => ({ id: d.id, name: d.name }))
    dataSourceNames.value = Object.fromEntries(list.map((d) => [d.id, d.name]))
    dataSourceTypes.value = Object.fromEntries(list.map((d) => [d.id, d.type as string]))
  } catch {
    dataSources.value = []
  }
}

async function loadColumns(dsId: string): Promise<string[]> {
  if (!dsId) return []
  if (columnsCache.value[dsId]) return columnsCache.value[dsId]!
  try {
    const preview = await api.datasource.preview(dsId, 3)
    const cols = preview.rows.length ? Object.keys(preview.rows[0] ?? {}) : []
    columnsCache.value[dsId] = cols
    return cols
  } catch {
    return []
  }
}

/** 当前正在编辑绑定配置的目标（section 顶层块 / heroKpis 内单项 / heroKpis 项的对比绑定） */
interface BindTarget {
  kind: 'block' | 'kpiItem' | 'kpiDelta'
  sIdx: number
  bIdx: number
  itemIdx?: number
}
const bindTarget = ref<BindTarget | null>(null)
const bindColumns = ref<string[]>([])
const bindLoading = ref(false)

const bindTargetQuery = computed<WidgetQuery | null>(() => {
  if (!bindTarget.value || !current.value) return null
  const section = current.value.doc.sections[bindTarget.value.sIdx]
  const block = section?.blocks[bindTarget.value.bIdx]
  if (!block) return null
  if (block.kind === 'heroKpis') {
    if (bindTarget.value.kind === 'block') return null
    const item = block.items[bindTarget.value.itemIdx ?? 0]
    if (!item) return null
    return bindTarget.value.kind === 'kpiDelta' ? (item.deltaBind?.query ?? null) : item.query
  }
  if (block.kind === 'miniMetrics') {
    if (bindTarget.value.kind === 'block') return null
    const item = block.items[bindTarget.value.itemIdx ?? 0]
    return item?.query ?? null
  }
  return block.kind === 'chart' || block.kind === 'table' ? block.query : null
})

const bindTargetBind = computed<WidgetBind | null>(() => {
  if (!bindTarget.value || !current.value) return null
  const section = current.value.doc.sections[bindTarget.value.sIdx]
  const block = section?.blocks[bindTarget.value.bIdx]
  if (!block) return null
  if (block.kind === 'heroKpis') {
    if (bindTarget.value.kind === 'block') return null
    const item = block.items[bindTarget.value.itemIdx ?? 0]
    if (!item) return null
    return bindTarget.value.kind === 'kpiDelta' ? (item.deltaBind?.bind ?? null) : item.bind
  }
  if (block.kind === 'miniMetrics') {
    if (bindTarget.value.kind === 'block') return null
    const item = block.items[bindTarget.value.itemIdx ?? 0]
    return item?.bind ?? null
  }
  return block.kind === 'chart' || block.kind === 'table' ? block.bind : null
})

function patchTarget(queryPart: Partial<WidgetQuery>, bindPart: Partial<WidgetBind>): void {
  const target = bindTarget.value
  if (!target || !current.value) return
  const section = current.value.doc.sections[target.sIdx]
  const block = section?.blocks[target.bIdx]
  if (!block) return
  if (block.kind === 'heroKpis') {
    if (target.kind === 'block') return
    const item = block.items[target.itemIdx ?? 0]
    if (!item) return
    if (target.kind === 'kpiDelta') {
      const base = item.deltaBind ?? { query: { kind: 'inline', rows: [] } as WidgetQuery, bind: {} as WidgetBind }
      item.deltaBind = {
        query: { ...base.query, ...queryPart },
        bind: { ...base.bind, ...bindPart }
      }
    } else {
      item.query = { ...item.query, ...queryPart }
      item.bind = { ...item.bind, ...bindPart }
    }
  } else if (block.kind === 'miniMetrics') {
    if (target.kind === 'block') return
    const item = block.items[target.itemIdx ?? 0]
    if (!item) return
    item.query = { ...item.query, ...queryPart }
    item.bind = { ...item.bind, ...bindPart }
  } else if (block.kind === 'chart' || block.kind === 'table') {
    block.query = { ...block.query, ...queryPart }
    block.bind = { ...block.bind, ...bindPart }
  } else {
    return
  }
  markDirty()
}

function clearDeltaBind(sIdx: number, bIdx: number, itemIdx: number): void {
  const section = current.value?.doc.sections[sIdx]
  const block = section?.blocks[bIdx]
  if (!block || block.kind !== 'heroKpis') return
  const item = block.items[itemIdx]
  if (!item) return
  delete item.deltaBind
  markDirty()
}

watch(
  () => bindTarget.value
    ? `${bindTarget.value.kind}:${bindTarget.value.sIdx}:${bindTarget.value.bIdx}:${bindTarget.value.itemIdx ?? -1}:${JSON.stringify(bindTargetQuery.value)}`
    : '',
  async () => {
    const q = bindTargetQuery.value
    if (!bindTarget.value || !q) {
      bindColumns.value = []
      return
    }
    bindLoading.value = true
    // 列名候选：datasource 预览 3 行取列名；workflow 取最近成功运行节点输出的第一层键
    if (q.kind === 'workflow' && q.workflowId) {
      try {
        const out = await api.dashboard.workflowOutput(q.workflowId)
        const node = out?.nodes.find((n) => n.key === q.nodeKey) ?? out?.nodes[0]
        bindColumns.value = node ? firstLevelKeys(node.preview) : []
      } catch {
        bindColumns.value = []
      }
    } else if (q.kind === 'datasource' && q.dataSourceId) {
      bindColumns.value = await loadColumns(q.dataSourceId)
    } else {
      bindColumns.value = []
    }
    bindLoading.value = false
  }
)

/** 节点输出预览（JSON 字符串）的第一层对象键（workflow 来源的维度/指标候选） */
function firstLevelKeys(preview: string): string[] {
  try {
    const parsed = JSON.parse(preview) as unknown
    if (Array.isArray(parsed) && parsed.length && typeof parsed[0] === 'object' && parsed[0] !== null) {
      return Object.keys(parsed[0] as Record<string, unknown>)
    }
    if (typeof parsed === 'object' && parsed !== null) return Object.keys(parsed as Record<string, unknown>)
    return []
  } catch {
    return []
  }
}

const columnOptions = computed(() => bindColumns.value.map((c) => ({ label: c, value: c })))

function toggleValueField(col: string): void {
  const bind = bindTargetBind.value
  if (!bind) return
  const current2 = bind.value ?? []
  const next = current2.includes(col) ? current2.filter((c) => c !== col) : [...current2, col]
  patchTarget({}, { value: next })
}

/* ---------------- 渲染态数据装配 ---------------- */

const chartData = ref<Record<string, ResultSet | null>>({})

/** 刷新中标记（渲染页头部按钮转圈） */
const refreshingData = ref(false)

async function loadSectionData(): Promise<void> {
  if (!current.value) return
  refreshingData.value = true
  try {
    clearCache()
    const tasks: Promise<void>[] = []
    current.value.doc.sections.forEach((section, sIdx) => {
      tasks.push(renderSectionKpis(section, sIdx))
      section.blocks.forEach((block, bIdx) => {
        if (block.kind === 'chart' || block.kind === 'table') {
          const key = `${sIdx}:${bIdx}`
          tasks.push(
            fetchOne(block.query, block.bind).then((rs) => {
              chartData.value[key] = rs
            })
          )
        }
      })
    })
    await Promise.all(tasks)
  } finally {
    refreshingData.value = false
  }
}

const dsOptions = computed(() => dataSources.value.map((d) => ({ label: d.name, value: d.id })))

/* ---------------- 绑定抽屉：数据来源三选（数据源 / 工作流 / 内联） ---------------- */

/** 抽屉当前选中的来源类型（从目标 query 现值派生；切来源时回写 query.kind） */
const bindSourceKind = computed<'datasource' | 'workflow' | 'inline'>(() => bindTargetQuery.value?.kind ?? 'inline')

const workflowOptions = computed(() =>
  workflowStore.summaries.filter((s) => !s.archived).map((s) => ({ label: s.name, value: s.id }))
)

/** 选中工作流的最近成功运行节点清单（nodeKey 下拉候选）与最近运行时间 */
const bindWfNodes = ref<Array<{ key: string; preview: string }>>([])
const bindWfLastEndedAt = ref('')

watch(
  () => {
    const q = bindTargetQuery.value
    return q?.kind === 'workflow' ? q.workflowId ?? '' : ''
  },
  async (wfId) => {
    bindWfNodes.value = []
    bindWfLastEndedAt.value = ''
    if (!wfId) return
    if (!workflowStore.summaries.length) {
      try {
        await workflowStore.refresh()
      } catch {
        // 列表拉不到按空处理（下拉为空，用户可稍后重开抽屉）
      }
    }
    try {
      const out = await api.dashboard.workflowOutput(wfId)
      if (out) {
        bindWfNodes.value = out.nodes
        bindWfLastEndedAt.value = out.endedAt
      }
    } catch {
      // 无成功运行记录：节点下拉为空 + 提示先运行一次
    }
  },
  { immediate: true }
)

/** 切换绑定目标的数据来源类型（kpiDelta 目标同样生效） */
function setBindSource(kind: 'datasource' | 'workflow' | 'inline'): void {
  if (kind === 'datasource') {
    patchTarget({ kind: 'datasource', workflowId: undefined, nodeKey: undefined, rows: undefined, dataSourceId: undefined }, {})
  } else if (kind === 'workflow') {
    patchTarget({ kind: 'workflow', workflowId: undefined, nodeKey: undefined, rows: undefined, dataSourceId: undefined }, {})
  } else {
    patchTarget({ kind: 'inline', workflowId: undefined, nodeKey: undefined, dataSourceId: undefined, rows: undefined }, {})
  }
}

async function startEdit(): Promise<void> {
  editing.value = true
  await ensureDataSourceList()
  // 拼接流编辑：进入编辑态即装配预览数据（复用渲染态的取数链）
  void loadSectionData()
}

/* ---------------- 右侧停靠编辑面板：章节设置（点章节卡）/ 全局设置（设置按钮） ---------------- */

/** 当前编辑章节的章节下标（null = 面板关闭） */
const drawerSectionIdx = ref<number | null>(null)
/** 面板指向的章节对象（模板收敛空值检查用） */
const drawerSection = computed<SectionDoc | null>(() => {
  if (drawerSectionIdx.value === null || !current.value) return null
  return current.value.doc.sections[drawerSectionIdx.value] ?? null
})
/** 全局设置面板（主题/推送渠道/定时排期/推送历史） */
const settingsDrawer = ref(false)

function openSectionDrawer(sIdx: number): void {
  drawerSectionIdx.value = sIdx
  settingsDrawer.value = false
}
function closeDrawers(): void {
  drawerSectionIdx.value = null
  settingsDrawer.value = false
}
function openSettingsDrawer(): void {
  drawerSectionIdx.value = null
  settingsDrawer.value = true
  // 设置面板含推送历史：打开时拉一次最新留档
  void loadRuns()
}

/** ESC 关闭右侧面板（面板未打开时不拦截默认行为） */
function onDocKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape' && (drawerSectionIdx.value !== null || settingsDrawer.value)) {
    closeDrawers()
  }
}
onMounted(() => window.addEventListener('keydown', onDocKeydown))
onBeforeUnmount(() => window.removeEventListener('keydown', onDocKeydown))

/** 编辑态下结构/绑定变化 → 防抖刷新左侧预览（文本输入不触发，避免打字被打断） */
let previewRefreshTimer: ReturnType<typeof setTimeout> | null = null
watch(
  () => (current.value ? JSON.stringify(current.value.doc) : ''),
  () => {
    if (!editing.value || !current.value) return
    if (previewRefreshTimer) clearTimeout(previewRefreshTimer)
    previewRefreshTimer = setTimeout(() => {
      previewRefreshTimer = null
      void loadSectionData()
    }, 600)
  }
)

/** 换报告时丢弃挂起的预览刷新（旧报告的防抖回调不该打在新报告上） */
watch(
  () => current.value?.id,
  () => {
    if (previewRefreshTimer) {
      clearTimeout(previewRefreshTimer)
      previewRefreshTimer = null
    }
    closeDrawers()
  }
)

onBeforeUnmount(() => {
  if (previewRefreshTimer) clearTimeout(previewRefreshTimer)
  if (scrollTick) cancelAnimationFrame(scrollTick)
})



/** 报告块类型 → 列表 chip 的词条键（复用编辑态 addBlock 系列词条） */
function blockLabelKey(kind: ReportBlock['kind']): string {
  return reportBlockLabelKey(kind)
}

/** 下次推送时间（armed + cron 才有；列表卡与渲染头部共用） */
function nextRunText(nextRunAt?: string | null): string {
  if (!nextRunAt) return ''
  const d = new Date(nextRunAt)
  if (Number.isNaN(d.getTime())) return ''
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/* ---------------- AI 一键生成报告草稿 ---------------- */

const drafting = ref(false)

/** 选数据源 → 主进程出初稿（AI 大纲 / 启发式回退）→ 落库成新报告并打开编辑态 */
async function createDraft(): Promise<void> {
  if (!dsOptions.value.length) {
    ui.toast(t('reportdoc.noDataSource'), 'neutral')
    return
  }
  drafting.value = true
  try {
    // 默认取第一个数据源；列表有多个时交给用户在下拉里现选
    const sourceId = draftSourceId.value || dsOptions.value[0]!.value
    const draft = await api.reportdoc.draft(sourceId)
    const created = await api.reportdoc.create({
      name: draft.name,
      doc: draft.doc
    })
    await refresh()
    openDoc(created.id)
    editing.value = true
    await ensureDataSourceList()
    ui.toast(t('reportdoc.draftOk'), 'success')
  } catch (error) {
    ui.toast(t('reportdoc.draftFail'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    drafting.value = false
  }
}

/** 草稿数据源选择（空 = 用第一个） */
const draftSourceId = ref('')

/* ---------------- 报告主题（palette / heroGradient / font） ---------------- */

const paletteItems = computed(() =>
  (['theme', 'tableau10', 'tableau20', 'monochrome', 'warm', 'cool'] as ChartPalette[]).map((p) => ({
    label: t(`board.palette_${p}`),
    value: p
  }))
)

function patchTheme(part: Partial<ReportDoc['theme']>): void {
  if (!current.value) return
  current.value.doc.theme = { ...current.value.doc.theme, ...part }
  markDirty()
}

/* ---------------- 报告风格包（整体观感：封面 / 章节头 / 导航 / 页脚 / 色板） ----------------
 * 解析链：应用主题 ← 风格包 ← 文档 theme（本报告微调优先）。取值全在 lib/report-pack.ts，
 * 模板只消费解析结果 —— 换风格 = 换一份数据，不在模板里写「某某风格」的分支。 */

const pack = computed(() => resolveReportPack(current.value?.doc.style))

const reportStyle = computed(() => resolveReportStyle(current.value?.doc.theme, current.value?.doc.style))

/** 报告域语义变量（只作用于报告容器，不影响应用外壳） */
const packVars = computed<Record<string, string>>(() => packTokenVars(pack.value))

/** 封面：theme.heroGradient（本报告微调）优先于风格包 */
const heroGradient = computed(() => current.value?.doc.theme.heroGradient ?? pack.value.hero.gradient)
/**
 * 是否显示标题区：与导出共用一个判定（reportTitleVisible，仅显式 false 隐藏），
 * 保证「预览里关掉、导出还在」不会发生。
 */
const titleVisible = computed(() => reportTitleVisible(current.value?.doc.theme))
const heroMode = computed<'plain' | 'gradient' | 'none'>(() =>
  !titleVisible.value ? 'none' : heroGradient.value ? 'gradient' : pack.value.hero.mode
)
const heroStyle = computed<Record<string, string>>(() => {
  const style: Record<string, string> = { borderColor: 'var(--border-default)' }
  const g = heroGradient.value
  style.background =
    heroMode.value === 'gradient' && g ? `linear-gradient(135deg, ${g[0]}, ${g[1]})` : 'var(--surface-panel)'
  if (pack.value.hero.align === 'center') style.textAlign = 'center'
  return style
})
const heroTitleStyle = computed<Record<string, string>>(() => {
  if (pack.value.hero.titleColor) return { color: pack.value.hero.titleColor }
  return { color: heroMode.value === 'gradient' ? 'rgba(255, 255, 255, 0.95)' : 'var(--text-primary)' }
})

/** 章节导航：吸顶标签页（auto 的降级策略在 resolveNavTabs 里） */
const navTabs = computed(() => resolveNavTabs(pack.value, current.value?.doc.sections.length ?? 0))
const previewPane = ref<HTMLElement | null>(null)
const activeSection = ref(0)
let scrollTick = 0

/** 吸顶导航占用的高度：滚动定位与高亮阈值都要让开它 */
function navOffset(pane: HTMLElement): number {
  const nav = pane.querySelector<HTMLElement>('.rd-nav')
  return nav ? nav.offsetHeight + 4 : 0
}

function scrollToSection(idx: number): void {
  const pane = previewPane.value
  if (!pane) return
  const el = pane.querySelector<HTMLElement>(`[data-rd-section="${idx}"]`)
  if (!el) return
  const top =
    el.getBoundingClientRect().top - pane.getBoundingClientRect().top + pane.scrollTop - navOffset(pane)
  pane.scrollTo({ top: Math.max(0, top), behavior: 'smooth' })
  activeSection.value = idx
}

/** 滚动时高亮当前章节（rAF 合帧，避免滚动事件里同步排版） */
function onPreviewScroll(): void {
  if (!navTabs.value || scrollTick) return
  scrollTick = requestAnimationFrame(() => {
    scrollTick = 0
    const pane = previewPane.value
    if (!pane) return
    const threshold = pane.getBoundingClientRect().top + navOffset(pane) + 8
    let next = 0
    pane.querySelectorAll<HTMLElement>('[data-rd-section]').forEach((el, idx) => {
      if (el.getBoundingClientRect().top <= threshold) next = idx
    })
    activeSection.value = next
  })
}

/** 章节头：编号 / 头卡 / 强调条都是风格包取值，未配置即原来的普通标题 */
const sectionHeadStyle = computed<Record<string, string>>(() => {
  const h = pack.value.headings
  if (!h.card && !h.accentBar) return {}
  const style: Record<string, string> = {}
  if (h.card) {
    style.background = 'var(--surface-chip)'
    style.border = '1px solid var(--border-default)'
    style.borderRadius = `${Math.min(reportStyle.value.radius, 10)}px`
    style.padding = '10px 14px'
  } else {
    style.paddingLeft = '10px'
  }
  if (h.accentBar) style.borderLeft = '3px solid var(--accent, var(--surface-inverse))'
  return style
})

/** 当前风格包 id（未落 style 时视为 default） */
const packId = computed(() => current.value?.doc.style?.id ?? 'default')

const navModeItems = computed(() => [
  { label: t('reportdoc.packNavNone'), value: 'none' },
  { label: t('reportdoc.packNavAuto'), value: 'auto' },
  { label: t('reportdoc.packNavTabs'), value: 'tabs' }
])

/** 页脚文案：留空 = 不出页脚（mode 跟随文案，避免「有页脚没字」） */
function patchFooterText(v: string): void {
  patchPack({ footer: { mode: v.trim() ? 'band' : 'none', text: v.trim() || undefined } })
}

/* ---------------- 块级外观（与看板卡片同一套字段） ----------------
 * 报告块默认不套壳：appearance 为空 = 完全跟随章节卡；显式配置后才产生
 * 背景/描边/圆角/内距/阴影（预览与导出都走 resolveBlockShell）。 */

const blockBgModeItems = computed(() => [
  { label: t('reportdoc.blockBgNone'), value: 'transparent' },
  { label: t('reportdoc.blockBgTheme'), value: 'theme' },
  { label: t('board.bgSolid'), value: 'solid' },
  { label: t('board.bgGradient'), value: 'gradient' }
])
const blockShadowItems = computed(() => [
  { label: t('board.shadowNone'), value: 'none' },
  { label: t('board.shadowSm'), value: 'sm' },
  { label: t('board.shadowMd'), value: 'md' },
  { label: t('board.shadowLg'), value: 'lg' }
])

/** 当前展开外观面板的块（章节抽屉内同一时刻只展开一个） */
const blockAppearanceOpen = ref<number | null>(null)
function toggleBlockAppearance(bIdx: number): void {
  blockAppearanceOpen.value = blockAppearanceOpen.value === bIdx ? null : bIdx
}

function blockAppearance(block: ReportBlock): NonNullable<ReportBlock['appearance']> {
  return (block.appearance ?? {}) as NonNullable<ReportBlock['appearance']>
}

function setBlockAppearance(block: ReportBlock, part: NonNullable<ReportBlock['appearance']>): void {
  block.appearance = { ...(block.appearance ?? {}), ...part }
  markDirty()
}

function resetBlockAppearance(block: ReportBlock): void {
  block.appearance = undefined
  markDirty()
}

const packOptions = computed(() => {
  // 名称走 i18n（包本身也带 name，用于复制/导出后仍可读）
  const options = BUILTIN_PACKS.map((p) => ({
    label: t(`reportdoc.packName_${p.id || 'default'}`),
    value: p.id ?? ''
  }))
  // 微调过的包 id=custom：列进选择器，避免当前值无处可寻
  if (current.value?.doc.style?.id === 'custom') {
    options.push({ label: t('reportdoc.packName_custom'), value: 'custom' })
  }
  return options
})

/** 选择内置风格：default = 清空（回到跟随应用主题）；custom = 保持现状（不是真包） */
function applyPack(id: string): void {
  if (!current.value || id === 'custom') return
  const found = builtinPack(id)
  current.value.doc.style = found && id !== 'default' ? (JSON.parse(JSON.stringify(found)) as ReportStylePack) : undefined
  markDirty()
}

/** 微调后的包不再等于预设：id 改成 custom，选择器如实显示「自定义」 */
function promoteCustom(style: ReportStylePack): ReportStylePack {
  if (style.id === 'custom') return style
  return { ...style, id: 'custom', name: style.name ? `自定义 · ${style.name}` : '自定义' }
}

/** 局部微调风格包（开关 / 字段），不动其他取值 */
function patchPack(part: Partial<ReportStylePack>): void {
  if (!current.value) return
  current.value.doc.style = promoteCustom({ ...(current.value.doc.style ?? {}), ...part, version: 1 })
  markDirty()
}

function patchPackTokens(part: NonNullable<ReportStylePack['tokens']>): void {
  if (!current.value) return
  const style = current.value.doc.style ?? { version: 1 }
  const tokens = { ...(style.tokens ?? {}), ...part }
  // 清空色值 = 删除该键（否则空串会被当成「显式配置」写进 CSS）
  for (const key of Object.keys(tokens) as Array<keyof typeof tokens>) {
    if (!tokens[key]) delete tokens[key]
  }
  current.value.doc.style = promoteCustom({ ...style, tokens })
  markDirty()
}

function resetPack(): void {
  if (!current.value) return
  current.value.doc.style = undefined
  markDirty()
}

/** 复制当前风格包 JSON（存档/分享；导入走 importPack） */
async function copyPack(): Promise<void> {
  try {
    await navigator.clipboard.writeText(JSON.stringify(pack.value, null, 2))
    ui.toast(t('reportdoc.packCopied'), 'success')
  } catch {
    ui.toast(t('reportdoc.packClipboardFail'), 'danger')
  }
}

/** 从剪贴板导入风格包：只取已知字段，未知键不落库（避免脏数据卡住保存校验） */
async function importPack(): Promise<void> {
  if (!current.value) return
  try {
    const parsed = JSON.parse(await navigator.clipboard.readText()) as Partial<ReportStylePack>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('bad pack')
    const { tokens, hero, headings, nav, footer, blocks } = parsed
    current.value.doc.style = {
      version: 1,
      id: 'custom',
      name: typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : '自定义',
      ...(tokens ? { tokens } : {}),
      ...(hero ? { hero } : {}),
      ...(headings ? { headings } : {}),
      ...(nav ? { nav } : {}),
      ...(footer ? { footer } : {}),
      ...(blocks ? { blocks } : {})
    }
    markDirty()
    ui.toast(t('reportdoc.packImported'), 'success')
  } catch {
    ui.toast(t('reportdoc.packImportFail'), 'danger')
  }
}


/** 预览容器背景：色 + 图（图不透明区域外看到底色） */
const previewBgStyle = computed<Record<string, string>>(() =>
  reportBackgroundCss(reportStyle.value, 'var(--surface-sunken)')
)

/** 背景透明度读数（0–100；缺省 100 = 不透明） */
const bgOpacityPct = computed(() => Math.round(reportStyle.value.backgroundOpacity * 100))

/** 没有背景色也没有背景图时透明度无意义 —— 滑杆置灰，避免用户调了却看不到变化 */
const bgOpacityDisabled = computed(
  () => !reportStyle.value.background && !reportStyle.value.backgroundImage
)

/** 拖到 100 就删键：主题里不残留「等于默认」的字段，导出输出与未配置时逐字一致 */
function patchBgOpacity(value: number): void {
  const pct = Math.min(
    REPORT_STYLE_LIMITS.backgroundOpacity.max,
    Math.max(REPORT_STYLE_LIMITS.backgroundOpacity.min, Math.round(value))
  )
  patchTheme({ backgroundOpacity: pct >= 100 ? undefined : pct })
}

/** 章节卡样式：圆角 / 边框宽度与颜色由整体样式决定；内容块外观走同一套 --rd-* 变量 */
const sectionCardStyle = computed<Record<string, string>>(() => {
  const style = reportStyle.value
  return {
    borderRadius: `${style.radius}px`,
    borderWidth: `${style.borderWidth}px`,
    borderColor: style.borderColor ?? 'var(--border-default)',
    ...reportCssVars(style)
  }
})

const bgFitItems = computed(() => [
  { label: t('reportdoc.styleBgFitCover'), value: 'cover' },
  { label: t('reportdoc.styleBgFitContain'), value: 'contain' },
  { label: t('reportdoc.styleBgFitRepeat'), value: 'repeat' }
])

/** 数值输入：空 = 恢复默认；越界就近收敛（与 schema 上下限同源） */
function patchStyleNumber(key: 'blockGap' | 'blockRadius', raw: string): void {
  if (!raw.trim()) {
    patchTheme({ [key]: undefined })
    return
  }
  const value = Number(raw)
  if (!Number.isFinite(value)) return
  const limit = key === 'blockGap' ? REPORT_STYLE_LIMITS.gap : REPORT_STYLE_LIMITS.radius
  patchTheme({ [key]: Math.min(limit.max, Math.max(limit.min, Math.round(value))) })
}

/* 背景图：本地图片读成 data URL 存进主题，导出与推送单文件自带图，不依赖原文件路径 */
const bgImageInput = ref<HTMLInputElement | null>(null)
/** 上限 1.5MB：data URL 后约 2MB，与主进程 schema 的字符串上限对应 */
const BG_IMAGE_MAX_BYTES = 1.5 * 1024 * 1024

function pickBackgroundImage(): void {
  bgImageInput.value?.click()
}

function onBackgroundImageChange(event: Event): void {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  // 清空 value：同一张图再次选择也能触发 change
  input.value = ''
  if (!file) return
  if (file.size > BG_IMAGE_MAX_BYTES) {
    ui.toast(t('reportdoc.styleBgTooLarge'), 'warning')
    return
  }
  const reader = new FileReader()
  reader.onload = () => {
    const url = typeof reader.result === 'string' ? reader.result : ''
    if (url) patchTheme({ backgroundImage: url })
  }
  reader.onerror = () => ui.toast(t('reportdoc.styleBgReadFail'), 'danger')
  reader.readAsDataURL(file)
}

/** 一键恢复整体样式默认（背景/间距/圆角/边框全清，字体与调色板保留） */
function resetReportStyle(): void {
  patchTheme({
    background: undefined,
    backgroundImage: undefined,
    backgroundFit: undefined,
    backgroundOpacity: undefined,
    blockGap: undefined,
    blockRadius: undefined,
    blockBorder: undefined,
    blockBorderColor: undefined
  })
}

/* ---------------- 生命周期 ---------------- */

onMounted(async () => {
  // 列表卡元信息（数据源名/类型）先行拉取，失败不阻塞报告列表
  await ensureDataSourceList()
  await refresh()
  if (props.id) {
    const found = docs.value.find((d) => d.id === props.id)
    if (found) {
      openDoc(found.id)
      void loadSectionData()
      await ensureDataSourceList()
    }
  }
})

watch(
  () => props.id,
  async (id) => {
    if (!id) {
      current.value = null
      return
    }
    if (current.value?.id !== id) {
      await refresh()
      const found = docs.value.find((d) => d.id === id)
      if (found) {
        openDoc(found.id)
        void loadSectionData()
      }
    }
  }
)

/**
 * KeepAlive 重激活重同步：路由 key=fullPath，同一详情 hash 的实例会被 KeepAlive 缓存复用。
 * 若实例被缓存时处于列表态（exitDoc 后 current=null），再次进入同 hash 时恢复的也是
 * 列表态残留 —— 必须在 onActivated 里按当前 props.id 补一次 openDoc，否则详情页空白。
 */
onActivated(async () => {
  if (!props.id || current.value?.id === props.id) return
  await refresh()
  const found = docs.value.find((d) => d.id === props.id)
  if (found) {
    openDoc(found.id)
    void loadSectionData()
  }
})
</script>

<template>
  <div class="flex h-full flex-col overflow-hidden">
    <ContextBar />

    <!-- 列表态 -->
    <div v-if="!current" class="flex min-h-0 flex-1 flex-col overflow-y-auto p-4">
      <div class="mb-3 flex flex-wrap items-center gap-2">
        <UiInput v-model="newName" class="max-w-64" :placeholder="t('reportdoc.namePlaceholder')" @keyup.enter="createDoc" />
        <UiButton variant="primary" :loading="creating" @click="createDoc">{{ t('reportdoc.create') }}</UiButton>
        <UiSelect
          v-model="draftSourceId"
          class="w-44"
          :options="[{ label: t('reportdoc.draftSourceAuto'), value: '' }, ...dsOptions]"
        />
        <UiButton variant="secondary" :loading="drafting" @click="createDraft">
          <div class="flex items-center gap-1">
            <UiIcon name="sparkles" :size="13" /> {{ t('reportdoc.aiDraft') }}
          </div> 
        </UiButton>
      </div>
      <UiLoading v-if="loading && !docs.length" class="mt-8" />
      <UiEmpty v-else-if="!docs.length" :title="t('reportdoc.empty')" :description="t('reportdoc.emptyHint')" />
      <div v-else class="grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] gap-3">
        <div
          v-for="item in docs"
          :key="item.id"
          class="cursor-pointer panel-surface p-3 transition-colors hover:border-[var(--border-strong)]"
          @click="openDoc(item.id); void loadSectionData()"
        >
          <!-- 标题行：报告图标徽章 + 名称 + 删除 -->
          <div class="flex items-start gap-2">
            <div class="rd-card-icon flex-none" :title="t('reportdoc.title')">
              <UiIcon name="file-edit" :size="15" />
            </div>
            <div class="min-w-0 flex-1 pt-0.5">
              <div class="truncate text-sm font-semibold leading-5" style="color: var(--text-primary)">{{ item.name }}</div>
            </div>
            <UiIconButton icon="trash" size="sm" :title="t('reportdoc.delete')" @click.stop="removeTarget = { id: item.id, name: item.name }" />
          </div>

          <!-- 内容统计 chips：章节 + 各类块（最多 4 类，剩余合并） -->
          <div class="mt-2 flex flex-wrap items-center gap-1">
            <span class="rd-chip" :title="t('reportdoc.sectionCount', { n: docMeta(item).sections })">
              <UiIcon name="list-tree" :size="11" /> {{ t('reportdoc.sectionShort', { n: docMeta(item).sections }) }}
            </span>
            <span
              v-for="(n, kind) in docMeta(item).blockCount"
              :key="kind"
              class="rd-chip"
              :title="t(blockLabelKey(kind))"
            >
              <UiIcon :name="(BLOCK_ICON[kind] ?? 'th-large') as never" :size="11" /> {{ n }}
            </span>
            <span v-if="docMeta(item).hasChannel" class="rd-chip" :title="t('reportdoc.channels')">
              <UiIcon name="send" :size="11" />
            </span>
          </div>

          <!-- 元信息行：数据源（图标+名，最多 3 个）+ 更新时间 -->
          <div class="rd-meta mt-2">
            <template v-if="docMeta(item).sources.length">
              <span
                v-for="(s, i) in docMeta(item).sources"
                :key="s.id"
                class="rd-meta-item"
                :title="`${t('reportdoc.datasource')}：${s.name}${s.type && DS_TYPE_LABEL[s.type] ? `（${t(`reportdoc.${DS_TYPE_LABEL[s.type]}`)}）` : ''}`"
              >
                <UiIcon :name="(DS_TYPE_ICON[s.type] ?? 'database') as never" :size="12" />
                <span class="rd-meta-text">{{ s.name }}</span>
                <span v-if="i < docMeta(item).sources.length - 1" class="rd-meta-sep">·</span>
              </span>
            </template>
            <span class="rd-meta-item rd-meta-right" :title="t('reportdoc.updatedAtTitle', { time: new Date(item.updatedAt).toLocaleString() })">
              <UiIcon name="clock" :size="12" />
              <span>{{ formatRelative(item.updatedAt) }}</span>
            </span>
          </div>

          <!-- 调度/推送状态行：armed 徽标 + 下次推送时间 -->
          <div v-if="item.scheduleArmed" class="rd-schedule mt-1.5">
            <span class="rd-schedule-tag">
              <UiIcon name="calendar-clock" :size="11" /> {{ t('reportdoc.armedTag') }}
            </span>
            <span v-if="nextRunText(item.nextRunAt)" class="rd-schedule-next">{{ t('reportdoc.nextRun') }} {{ nextRunText(item.nextRunAt) }}</span>
            <span v-if="item.lastRunAt" class="rd-schedule-next" :title="t('reportdoc.lastRunTitle', { time: new Date(item.lastRunAt).toLocaleString() })">
              · {{ t('reportdoc.lastRun') }} {{ formatRelative(item.lastRunAt) }}
            </span>
          </div>
        </div>
      </div>
    </div>

    <!-- 详情态：章节拼接流 + 右侧停靠编辑面板。渲染态 = 成品阅读；编辑态 = 同一棵 DOM 开启交互：
         点章节卡在右侧面板编辑该章节；主题/渠道/排期/推送记录收进「设置」面板（面板参与布局，非弹层）。 -->
    <template v-else>
      <div class="flex min-h-0 flex-1 flex-col overflow-hidden">
      <!-- 顶栏：渲染态 = 阅读工具；编辑态 = 名称输入 + 保存。
           横贯全宽 —— 右侧停靠面板从顶栏下方的边线开始，不与顶栏并排。 -->
      <div class="flex flex-none items-center gap-2 px-3 py-2">
          <UiIconButton icon="chevron-left" :title="t('reportdoc.back')" @click="exitDoc" />
          <div v-if="!editing" class="truncate text-sm font-semibold" style="color: var(--text-primary)">
            {{ current.name }}
          </div>
          <UiInput
            v-else
            :model-value="current.name"
            class="max-w-96 min-w-0 flex-none"
            @update:model-value="(v: string) => { if (current) { current.name = v; markDirty() } }"
          />
          <span v-if="editing && dirty" class="text-xs" style="color: var(--state-warning)">● {{ t('board.unsavedTip') }}</span>
          <UiBadge v-if="current.scheduleArmed && !editing" tone="success">
            {{ t('reportdoc.armedTag') }}<template v-if="nextRunText(current.nextRunAt)"> · {{ t('reportdoc.nextRun') }} {{ nextRunText(current.nextRunAt) }}</template>
          </UiBadge>
          <UiBadge
            v-if="!editing && !hasPushChannel"
            tone="warning"
            icon="send"
            data-testid="rd-no-channel"
            :title="t('reportdoc.noChannelHint')"
          >
            {{ t('reportdoc.noChannel') }}
          </UiBadge>
          <div class="flex-1"></div>
          <UiIconButton icon="sync" size="sm" :title="t('reportdoc.refreshData')" :disabled="refreshingData" @click="loadSectionData" />
          <UiIconButton icon="cog" size="sm" :title="t('reportdoc.settings')" data-testid="rd-open-settings" @click="openSettingsDrawer" />
          <template v-if="!editing">
            <UiButton size="sm" variant="primary" :loading="generating" @click="generatePush">
              <div class="flex items-center gap-1">
                <UiIcon name="send" :size="13" />
                {{ t('reportdoc.generatePush') }}
              </div>
            </UiButton>
            <UiButton size="sm" :loading="exporting" @click="exportPdf">
              <div class="flex items-center gap-1">
                <UiIcon name="file-pdf" :size="13" /> {{ t('reportdoc.exportPdf') }}
              </div>
            </UiButton>
            <UiButton size="sm" :loading="exportingHtml" @click="exportHtml">
              <div class="flex items-center gap-1">
                <UiIcon name="code" :size="13" /> {{ t('reportdoc.exportHtml') }}
              </div>
            </UiButton>
            <UiButton size="sm" @click="startEdit">{{ t('reportdoc.edit') }}</UiButton>
          </template>
          <template v-else>
            <UiButton size="sm" :loading="saving" @click="save">{{ t('reportdoc.save') }}</UiButton>
          </template>
        </div>

        <!-- 下方双列壳：左列 = 章节拼接流（面板打开时本列收窄）；右列 = 停靠编辑面板 -->
        <div class="flex min-h-0 flex-1 overflow-hidden">
        <div class="flex min-w-0 flex-1 flex-col overflow-hidden">
        <!-- 主体：章节拼接流（渲染态阅读 / 编辑态点卡片在右侧面板编辑） -->
        <div
          ref="previewPane"
          class="min-h-0 flex-1 overflow-y-auto p-4"
          :style="{
            ...previewBgStyle,
            ...packVars,
            ...(current.doc.theme.font ? { fontFamily: current.doc.theme.font } : {})
          }"
          data-testid="report-preview-pane"
          @scroll.passive="onPreviewScroll"
        >
          <!-- Hero 封面：形态来自风格包（gradient 色带 / plain 中性底 / none 不出封面）；
               theme.heroGradient 是本报告微调，优先于包。标题空 = 回落报告名称。 -->
          <div
            v-if="heroMode !== 'none'"
            class="mx-auto mb-4 max-w-4xl rounded-lg p-6"
            :class="heroMode === 'gradient' ? '' : 'border'"
            :style="heroStyle"
            data-testid="rd-hero"
          >
            <input
              v-if="editing"
              class="rd-hero-title w-full"
              :class="heroMode === 'gradient' ? '' : 'rd-hero-title-plain'"
              :style="pack.hero.titleColor ? { color: pack.hero.titleColor } : undefined"
              :value="current.doc.theme.heroTitle ?? ''"
              :placeholder="current.name || t('reportdoc.heroTitlePlaceholder')"
              data-testid="rd-hero-title"
              @click.stop
              @input="((e: Event) => { const v = (e.target as HTMLInputElement).value; patchTheme({ heroTitle: v || undefined }) })"
            />
            <div v-else class="text-2xl font-bold" :style="heroTitleStyle">{{ current.doc.theme.heroTitle || current.name }}</div>
          </div>

          <!-- 章节导航：风格包 nav=auto 时按章节数出吸顶标签页（策略在 resolveNavTabs） -->
          <nav v-if="navTabs && current.doc.sections.length" class="rd-nav" data-testid="rd-nav">
            <button
              v-for="(s, i) in current.doc.sections"
              :key="i"
              type="button"
              class="rd-nav-tab"
              :class="{ 'is-active': activeSection === i }"
              @click="scrollToSection(i)"
            >
              <span v-if="pack.headings.numbered" class="rd-nav-num">{{ String(i + 1).padStart(2, '0') }}</span>
              {{ s.title || t('reportdoc.untitledSection') }}
            </button>
          </nav>
          <div class="mx-auto flex max-w-4xl flex-col" :style="{ gap: `${reportStyle.gap}px` }">
          <div v-for="(section, sIdx) in current.doc.sections" :key="sIdx" class="flex flex-col" :style="{ gap: `${reportStyle.gap}px` }">
            <!-- ============ 章节卡：编辑态可点击在右侧面板编辑 ============ -->
            <div
              class="sec-card panel-surface p-5"
              :class="editing ? 'sec-card-edit' : ''"
              :style="sectionCardStyle"
              :data-testid="`rd-section-card-${sIdx}`"
              :data-rd-section="sIdx"
              @click="editing && openSectionDrawer(sIdx)"
            >
              <!-- 编辑态悬浮工具条：上移/下移/复制/删除（阻止冒泡，不触发卡片点击） -->
              <div v-if="editing" class="sec-tools" @click.stop>
                <UiIconButton icon="chevron-up" size="sm" :title="t('reportdoc.moveUp')" :disabled="sIdx === 0" @click="moveSection(sIdx, -1)" />
                <UiIconButton icon="chevron-down" size="sm" :title="t('reportdoc.moveDown')" :disabled="sIdx === current.doc.sections.length - 1" @click="moveSection(sIdx, 1)" />
                <UiIconButton icon="copy" size="sm" :title="t('reportdoc.dupSection')" @click="duplicateSection(sIdx)" />
                <UiIconButton icon="trash" size="sm" :title="t('reportdoc.removeSection')" @click="removeSection(sIdx)" />
              </div>
              <div class="rd-sec-head mb-1 flex items-center gap-2" :style="sectionHeadStyle">
                <span v-if="pack.headings.numbered" class="rd-sec-num">{{ String(sIdx + 1).padStart(2, '0') }}</span>
                <div class="text-lg font-bold" style="color: var(--text-primary)">{{ section.title || t('reportdoc.untitledSection') }}</div>
                <UiBadge v-if="editing" tone="neutral">{{ section.blocks.length }} {{ t('reportdoc.blocks') }}</UiBadge>
              </div>
              <div v-if="section.subtitle" class="mb-3 text-xs" style="color: var(--text-secondary)">{{ section.subtitle }}</div>

              <!-- 结论叙述 -->
              <div v-if="section.conclusions.length" class="rd-gap-bottom rd-subcard p-3" style="background: var(--surface-chip)">
                <div class="mb-1 text-[11px] font-600" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('reportdoc.conclusions') }}</div>
                <div v-for="(c, ci) in section.conclusions" :key="ci" class="mb-1 text-[13px] leading-relaxed" style="color: var(--text-primary)">
                  · {{ c }}
                </div>
              </div>

              <!-- 块渲染：编辑态每块顶部常显「类型 + 排序/复制/删除」，正文可就地编辑 -->
              <div
                v-for="(block, bIdx) in section.blocks"
                :key="bIdx"
                class="rd-block"
                :style="resolveBlockShell(block) ?? undefined"
              >
                <div v-if="editing" class="rd-blk-bar" @click.stop>
                  <UiBadge tone="neutral">{{ blockKindLabel(block.kind) }}</UiBadge>
                  <div class="flex-1"></div>
                  <UiIconButton icon="chevron-up" size="sm" :title="t('reportdoc.moveUp')" :disabled="bIdx === 0" @click="moveBlock(sIdx, bIdx, -1)" />
                  <UiIconButton icon="chevron-down" size="sm" :title="t('reportdoc.moveDown')" :disabled="bIdx === section.blocks.length - 1" @click="moveBlock(sIdx, bIdx, 1)" />
                  <UiIconButton icon="copy" size="sm" :title="t('reportdoc.dupBlock')" @click="duplicateBlock(sIdx, bIdx)" />
                  <UiIconButton icon="cog" size="sm" :title="t('reportdoc.configureBlock')" :data-testid="`rd-block-cfg-${sIdx}-${bIdx}`" @click="openSectionDrawer(sIdx)" />
                  <UiButton variant="danger" size="x-sm" icon="trash" :data-testid="`rd-block-del-${sIdx}-${bIdx}`" @click="removeBlock(sIdx, bIdx)">
                    {{ t('reportdoc.removeBlock') }}
                  </UiButton>
                </div>

                <!-- note：Markdown（编辑态就地编辑，避免「加了块看不到内容」） -->
                <template v-if="block.kind === 'note'">
                  <textarea
                    v-if="editing"
                    class="rd-gap-bottom w-full rounded-md border p-2 text-xs"
                    :rows="3"
                    :placeholder="t('reportdoc.noteText')"
                    :value="block.text"
                    :data-testid="`rd-block-note-${sIdx}-${bIdx}`"
                    @click.stop
                    @change="((e: Event) => { block.text = (e.target as HTMLTextAreaElement).value; markDirty() })"
                  />
                  <div v-else class="ask-prose rd-gap-bottom text-[13px]" style="color: var(--text-secondary)" v-html="renderMarkdown(block.text)"></div>
                </template>

                <!-- heroKpis：大数带 -->
                <div v-else-if="block.kind === 'heroKpis'" class="rd-gap-bottom grid grid-cols-[repeat(auto-fit,minmax(160px,1fr))] gap-3">
                  <div v-for="(item, itemIdx) in kpiViews[`${sIdx}:${bIdx}`] ?? []" :key="itemIdx" class="rd-subcard p-3">
                    <div class="text-xs" style="color: var(--text-secondary)">{{ item.label }}</div>
                    <div class="mt-1 text-2xl font-bold tabular-nums" style="color: var(--text-primary)">{{ item.text }}</div>
                    <div v-if="item.delta" class="mt-0.5 text-[11px] font-semibold" :style="{ color: item.deltaUp ? 'var(--state-success)' : 'var(--state-danger)' }">
                      {{ item.delta }}
                    </div>
                  </div>
                </div>

                <!-- chart：ECharts（palette 走报告主题） -->
                <div v-else-if="block.kind === 'chart'" class="rd-gap-bottom">
                  <div style="height: 260px">
                    <ReportDocChart :block="block" :data="chartData[`${sIdx}:${bIdx}`] ?? null" :palette="current.doc.theme.palette" />
                  </div>
                  <div v-if="block.caption" class="mt-1 text-center text-[11px]" style="color: var(--text-tertiary, var(--text-secondary))">{{ block.caption }}</div>
                </div>

                <!-- insights：洞察卡组（强调色左侧条） -->
                <div v-else-if="block.kind === 'insights'" class="rd-gap-bottom grid grid-cols-[repeat(auto-fit,minmax(220px,1fr))] gap-3">
                  <div
                    v-for="(item, itemIdx) in block.items"
                    :key="itemIdx"
                    class="rd-subcard p-3"
                  >
                    <div class="mb-1 flex items-center gap-2">
                      <span class="inline-block h-4 w-1 rounded-full" :style="{ background: item.accent ?? 'var(--accent, var(--text-primary))' }"></span>
                      <div class="text-[13px] font-600" style="color: var(--text-primary)">{{ item.title }}</div>
                    </div>
                    <div class="text-xs leading-relaxed" style="color: var(--text-secondary)">{{ item.body }}</div>
                  </div>
                </div>

                <!-- miniMetrics：迷你指标行 -->
                <div v-else-if="block.kind === 'miniMetrics'" class="rd-gap-bottom flex flex-wrap gap-2">
                  <div v-for="(m, mi) in miniViews[`${sIdx}:${bIdx}`] ?? []" :key="mi" class="rd-subcard px-3 py-2" style="background: var(--surface-chip)">
                    <div class="text-[11px]" style="color: var(--text-secondary)">{{ m.label }}</div>
                    <div class="text-base font-semibold tabular-nums" style="color: var(--text-primary)">{{ m.text }}</div>
                  </div>
                </div>

                <!-- table：明细表 -->
                <div v-else-if="block.kind === 'table'" class="rd-gap-bottom">
                  <table v-if="chartData[`${sIdx}:${bIdx}`]?.rows?.length" class="w-full text-[12px]">
                    <thead>
                      <tr>
                        <th
                          v-for="(col, ci) in chartData[`${sIdx}:${bIdx}`]?.columns ?? []"
                          :key="ci"
                          class="border-b px-2 py-1 text-left font-semibold"
                          style="color: var(--text-secondary); border-color: var(--border-default)"
                        >
                          {{ col }}
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr v-for="(row, ri) in chartData[`${sIdx}:${bIdx}`]?.rows ?? []" :key="ri">
                        <td
                          v-for="(col, ci) in chartData[`${sIdx}:${bIdx}`]?.columns ?? []"
                          :key="ci"
                          class="border-b px-2 py-1"
                          style="color: var(--text-primary); border-color: var(--border-default)"
                        >
                          {{ row[col] }}
                        </td>
                      </tr>
                    </tbody>
                  </table>
                  <div v-else class="py-6 text-center text-xs" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('reportdoc.noData') }}</div>
                  <div v-if="block.caption" class="mt-1 text-center text-[11px]" style="color: var(--text-tertiary, var(--text-secondary))">{{ block.caption }}</div>
                </div>

                <!-- 空块占位（items 被删光时结构仍在，避免用户以为块丢了） -->
                <div v-if="editing && blockIsEmpty(block)" class="rd-blk-empty">{{ t('reportdoc.blockEmpty') }}</div>
              </div>

              <!-- 加块：编辑态直接在章节卡上按类型新增，不必先开右侧面板 -->
              <div v-if="editing" class="mt-3 flex flex-wrap items-center gap-1" @click.stop>
                <span class="mr-1 text-[11px]" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('reportdoc.addBlock') }}</span>
                <UiButton
                  v-for="opt in blockTypeOptions"
                  :key="opt.value"
                  size="x-sm"
                  variant="secondary"
                  :data-testid="`rd-add-block-${sIdx}-${opt.value}`"
                  @click="addBlock(sIdx, opt.value)"
                >+ {{ opt.label }}</UiButton>
              </div>

            </div>
          </div>

          <!-- 编辑态：拼接流尾部追加章节 + 提示文案 -->
          <template v-if="editing">
            <UiButton variant="secondary" class="mt-1" @click="addSection">+ {{ t('reportdoc.addSection') }}</UiButton>
            <div class="mt-1 text-center text-[11px]" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('reportdoc.streamHint') }}</div>
          </template>

          <!-- 页脚色带：风格包 footer.mode=band 时出（文案空 = 默认署名，与导出口径一致） -->
          <div v-if="pack.footer.mode === 'band'" class="rd-footer" data-testid="rd-footer">
            {{ pack.footer.text || t('reportdoc.packFooterDefault') }}
          </div>
        </div>
        </div>
        </div>

        <!-- ============ 章节编辑面板：点章节卡停靠右缘（常驻参与布局，无遮罩/无滑入动画） ============ -->
        <aside v-if="editing && drawerSection" class="doc-dock" data-testid="rd-section-drawer">
            <div class="flex flex-none items-center gap-2 border-b px-4 py-3" style="border-color: var(--border-default)">
              <UiIcon name="pencil" :size="14" />
              <div class="min-w-0 flex-1 truncate text-sm font-600" style="color: var(--text-primary)">
                {{ drawerSection.title || t('reportdoc.untitledSection') }}
              </div>
              <UiIconButton icon="times" size="sm" :title="t('reportdoc.close')" data-testid="rd-drawer-close" @click="closeDrawers" />
            </div>
            <div class="min-h-0 flex-1 overflow-y-auto px-4 py-3" data-testid="rd-drawer-body">
                <UiField :label="t('reportdoc.sectionTitle')">
                  <UiInput :model-value="drawerSection.title" class="w-full" @update:model-value="(v: string) => { if (drawerSection) { drawerSection.title = v; markDirty() } }" />
                </UiField>
                <UiField :label="t('reportdoc.sectionSubtitle')">
                  <UiInput :model-value="drawerSection.subtitle ?? ''" class="w-full" :placeholder="t('reportdoc.sectionSubtitle')" @update:model-value="(v: string) => { if (drawerSection) { drawerSection.subtitle = v || undefined; markDirty() } }" />
                </UiField>

                <!-- 结论叙述 -->
                <div class="mb-2 mt-1 flex items-center gap-2">
                  <span class="text-[11px] font-600" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('reportdoc.conclusions') }}</span>
                  <div class="flex-1"></div>
                  <UiButton size="sm" variant="secondary" :loading="narratingIdx === drawerSectionIdx" @click="genNarration(drawerSectionIdx ?? 0)">
                    <div class="flex items-center gap-1">
                      <UiIcon name="sparkles" :size="12" /> {{ t('reportdoc.genNarration') }}
                    </div>
                  </UiButton>
                </div>
                <textarea
                  class="mb-3 w-full rounded-md border p-2 text-xs"
                  :rows="3"
                  :placeholder="t('reportdoc.conclusionPlaceholder')"
                  :value="drawerSection.conclusions.join('\n')"
                  @change="((e: Event) => { if (drawerSection) { drawerSection.conclusions = (e.target as HTMLTextAreaElement).value.split('\n').filter((x) => x.trim()); markDirty() } })"
                />

                <!-- 块列表（从旧配置栏原样平移，编辑行为与响应式完全一致） -->
                <div class="mb-2 text-[11px] font-600" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('reportdoc.blocks') }}</div>
                <div class="flex flex-col gap-1.5">
                  <div v-for="(block, bIdx) in drawerSection.blocks" :key="bIdx" class="cfg-block">
                    <div class="mb-1 flex items-center gap-2">
                      <UiBadge tone="neutral">{{ blockKindLabel(block.kind) }}</UiBadge>
                      <div class="flex-1"></div>
                      <UiIconButton
                        icon="palette"
                        size="sm"
                        :title="t('reportdoc.blockAppearance')"
                        :data-testid="`rd-block-appearance-${drawerSectionIdx}-${bIdx}`"
                        @click="toggleBlockAppearance(bIdx)"
                      />
                      <UiIconButton icon="chevron-up" size="sm" :title="t('reportdoc.moveUp')" :disabled="bIdx === 0" @click="moveBlock(drawerSectionIdx ?? 0, bIdx, -1)" />
                      <UiIconButton icon="chevron-down" size="sm" :title="t('reportdoc.moveDown')" :disabled="bIdx === drawerSection.blocks.length - 1" @click="moveBlock(drawerSectionIdx ?? 0, bIdx, 1)" />
                      <UiIconButton icon="copy" size="sm" :title="t('reportdoc.dupBlock')" @click="duplicateBlock(drawerSectionIdx ?? 0, bIdx)" />
                      <UiButton variant="danger" size="x-sm" icon="trash" :title="t('reportdoc.removeBlock')" @click="removeBlock(drawerSectionIdx ?? 0, bIdx)">
                        {{ t('reportdoc.removeBlock') }}
                      </UiButton>
                    </div>

                    <!-- 块外观（可选）：背景 / 描边 / 圆角 / 内距 / 阴影，预览与导出同源 -->
                    <div v-if="blockAppearanceOpen === bIdx" class="cfg-extra" :data-testid="`rd-block-appearance-panel-${drawerSectionIdx}-${bIdx}`">
                      <div class="mb-2 flex items-center gap-2">
                        <span class="text-[11px] font-600" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('reportdoc.blockAppearance') }}</span>
                        <div class="flex-1"></div>
                        <UiButton size="x-sm" variant="ghost" @click="resetBlockAppearance(block)">{{ t('reportdoc.blockAppearanceReset') }}</UiButton>
                      </div>
                      <UiField :label="t('board.cfgBgMode')">
                        <UiSegmented
                          block
                          :model-value="blockAppearance(block).bgMode ?? 'transparent'"
                          :items="blockBgModeItems"
                          size="sm"
                          @update:model-value="(v: string) => setBlockAppearance(block, { bgMode: v as NonNullable<ReportBlock['appearance']>['bgMode'] })"
                        />
                      </UiField>
                      <UiField v-if="blockAppearance(block).bgMode === 'solid'" :label="t('board.cfgBgColor')">
                        <UiColorPicker
                          :model-value="blockAppearance(block).bgColor ?? ''"
                          :theme-fallback="false"
                          @update:model-value="(v: string) => setBlockAppearance(block, { bgColor: v })"
                        />
                      </UiField>
                      <template v-if="blockAppearance(block).bgMode === 'gradient'">
                        <UiField :label="t('board.cfgGradientFrom')">
                          <UiColorPicker
                            :model-value="blockAppearance(block).bgGradient?.[0] ?? ''"
                            :theme-fallback="false"
                            @update:model-value="(v: string) => setBlockAppearance(block, { bgGradient: [v, blockAppearance(block).bgGradient?.[1] ?? '#ffffff'] })"
                          />
                        </UiField>
                        <UiField :label="t('board.cfgGradientTo')">
                          <UiColorPicker
                            :model-value="blockAppearance(block).bgGradient?.[1] ?? ''"
                            :theme-fallback="false"
                            @update:model-value="(v: string) => setBlockAppearance(block, { bgGradient: [blockAppearance(block).bgGradient?.[0] ?? '#6366f1', v] })"
                          />
                        </UiField>
                      </template>
                      <div class="grid grid-cols-2 gap-2">
                        <UiField :label="t('board.cfgBorderWidth')">
                          <UiInput
                            block
                            type="number"
                            :model-value="String(blockAppearance(block).borderWidth ?? 0)"
                            @update:model-value="(v: string) => setBlockAppearance(block, { borderWidth: Math.max(0, Number(v) || 0) })"
                          />
                        </UiField>
                        <UiField :label="t('board.cfgRadius')">
                          <UiInput
                            block
                            type="number"
                            :model-value="String(blockAppearance(block).radius ?? 0)"
                            @update:model-value="(v: string) => setBlockAppearance(block, { radius: Math.max(0, Number(v) || 0) })"
                          />
                        </UiField>
                        <UiField :label="t('board.cfgPadding')">
                          <UiInput
                            block
                            type="number"
                            :model-value="String(blockAppearance(block).padding ?? 0)"
                            @update:model-value="(v: string) => setBlockAppearance(block, { padding: Math.max(0, Number(v) || 0) })"
                          />
                        </UiField>
                        <UiField :label="t('board.cfgShadow')">
                          <UiSelect
                            block
                            :model-value="blockAppearance(block).shadow ?? 'none'"
                            :options="blockShadowItems"
                            @update:model-value="(v: string | number) => setBlockAppearance(block, { shadow: String(v) as NonNullable<ReportBlock['appearance']>['shadow'] })"
                          />
                        </UiField>
                      </div>
                      <UiField :label="t('board.cfgBorderColor')">
                        <UiColorPicker
                          :model-value="blockAppearance(block).borderColor ?? ''"
                          @update:model-value="(v: string) => setBlockAppearance(block, { borderColor: v })"
                        />
                      </UiField>
                    </div>

                    <!-- heroKpis 块：每项 label + 单位 + 取数 -->
                    <template v-if="block.kind === 'heroKpis'">
                      <div v-for="(item, itemIdx) in block.items" :key="itemIdx" class="cfg-item">
                        <div class="mb-1 flex items-center gap-2">
                          <UiInput :model-value="item.label" class="min-w-0 flex-1" @update:model-value="(v: string) => { item.label = v; markDirty() }" />
                          <UiInput :model-value="item.unit ?? ''" class="w-20" :placeholder="t('reportdoc.unit')" @update:model-value="(v: string) => { item.unit = v || undefined; markDirty() }" />
                          <UiButton size="sm" variant="secondary" @click="bindTarget = { kind: 'kpiItem', sIdx: drawerSectionIdx ?? 0, bIdx, itemIdx }">
                            {{ t('reportdoc.bindData') }}
                          </UiButton>
                          <UiButton v-if="!item.deltaBind" size="sm" variant="secondary" @click="bindTarget = { kind: 'kpiDelta', sIdx: drawerSectionIdx ?? 0, bIdx, itemIdx }">
                            {{ t('reportdoc.bindDelta') }}
                          </UiButton>
                          <UiIconButton
                            v-else
                            icon="trash"
                            size="sm"
                            :title="t('reportdoc.clearDelta')"
                            @click="clearDeltaBind(drawerSectionIdx ?? 0, bIdx, itemIdx)"
                          />
                        </div>
                        <div class="text-[11px]" style="color: var(--text-tertiary, var(--text-secondary))">
                          {{ item.query.kind === 'datasource' ? (dataSources.find((d) => d.id === item.query.dataSourceId)?.name ?? '—') : item.query.kind === 'inline' ? 'inline' : 'workflow' }}
                        </div>
                      </div>
                      <UiButton v-if="block.items.length < 8" size="sm" @click="block.items.push({ label: t('reportdoc.kpi'), query: { kind: 'inline', rows: [] }, bind: {} }); markDirty()">
                        + {{ t('reportdoc.kpi') }}
                      </UiButton>
                    </template>

                    <!-- insights 块：强调色 + 标题 + 正文（静态文本） -->
                    <template v-else-if="block.kind === 'insights'">
                      <div v-for="(item, itemIdx) in block.items" :key="itemIdx" class="cfg-item">
                        <div class="mb-1 flex items-center gap-2">
                          <UiColorPicker :model-value="item.accent ?? ''" @update:model-value="(v: string) => { item.accent = v || undefined; markDirty() }" />
                          <UiInput :model-value="item.title" class="min-w-0 flex-1" :placeholder="t('reportdoc.insightTitle')" @update:model-value="(v: string) => { item.title = v; markDirty() }" />
                          <UiIconButton icon="trash" size="sm" :title="t('reportdoc.removeInsight')" @click="block.items.splice(itemIdx, 1); markDirty()" />
                        </div>
                        <textarea
                          class="w-full rounded-md border p-2 text-xs"
                          :rows="2"
                          :placeholder="t('reportdoc.insightBody')"
                          :value="item.body"
                          @change="((e: Event) => { item.body = (e.target as HTMLTextAreaElement).value; markDirty() })"
                        />
                      </div>
                      <UiButton v-if="block.items.length < 8" size="sm" @click="block.items.push({ title: t('reportdoc.insightTitle'), body: '' }); markDirty()">
                        + {{ t('reportdoc.addInsight') }}
                      </UiButton>
                    </template>

                    <!-- miniMetrics 块：一排小型 label + 取数 -->
                    <template v-else-if="block.kind === 'miniMetrics'">
                      <div v-for="(item, itemIdx) in block.items" :key="itemIdx" class="cfg-item">
                        <div class="mb-1 flex items-center gap-2">
                          <UiInput :model-value="item.label" class="min-w-0 flex-1" @update:model-value="(v: string) => { item.label = v; markDirty() }" />
                          <UiInput :model-value="item.unit ?? ''" class="w-20" :placeholder="t('reportdoc.unit')" @update:model-value="(v: string) => { item.unit = v || undefined; markDirty() }" />
                          <UiButton size="sm" variant="secondary" @click="bindTarget = { kind: 'kpiItem', sIdx: drawerSectionIdx ?? 0, bIdx, itemIdx }">
                            {{ t('reportdoc.bindData') }}
                          </UiButton>
                          <UiIconButton icon="trash" size="sm" :title="t('reportdoc.removeMetric')" @click="block.items.splice(itemIdx, 1); markDirty()" />
                        </div>
                        <div class="text-[11px]" style="color: var(--text-tertiary, var(--text-secondary))">
                          {{ item.query.kind === 'datasource' ? (dataSources.find((d) => d.id === item.query.dataSourceId)?.name ?? '—') : item.query.kind === 'inline' ? 'inline' : 'workflow' }}
                        </div>
                      </div>
                      <UiButton v-if="block.items.length < 8" size="sm" @click="block.items.push({ label: t('reportdoc.kpi'), query: { kind: 'inline', rows: [] }, bind: {} }); markDirty()">
                        + {{ t('reportdoc.kpi') }}
                      </UiButton>
                    </template>

                    <!-- chart/table 块：形态 + 取数绑定入口 -->
                    <template v-else-if="block.kind === 'chart' || block.kind === 'table'">
                      <div v-if="block.kind === 'chart'" class="mb-1 flex items-center gap-2">
                        <span class="text-[11px]" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('reportdoc.chartKind') }}</span>
                        <UiSelect :model-value="block.chartKind" class="w-32" :options="chartKindOptions" @update:model-value="(v: string | number) => { block.chartKind = v as ChartKind; markDirty() }" />
                      </div>
                      <div class="mb-1 flex items-center gap-2">
                        <UiInput :model-value="block.caption ?? ''" class="min-w-0 flex-1" :placeholder="t('reportdoc.caption')" @update:model-value="(v: string) => { block.caption = v || undefined; markDirty() }" />
                        <UiButton size="sm" variant="secondary" @click="bindTarget = { kind: 'block', sIdx: drawerSectionIdx ?? 0, bIdx }">
                          {{ t('reportdoc.bindData') }}
                        </UiButton>
                      </div>
                    </template>

                    <!-- note 块：Markdown 文本 -->
                    <template v-else>
                      <textarea
                        class="w-full rounded-md border p-2 text-xs"
                        :rows="3"
                        :placeholder="t('reportdoc.noteText')"
                        :value="block.text"
                        @change="((e: Event) => { block.text = (e.target as HTMLTextAreaElement).value; markDirty() })"
                      />
                    </template>
                  </div>
                </div>

                <!-- 加块：按类型平铺按钮（下拉常空、选中后无反馈，改为一键新增） -->
                <div class="mt-3 flex flex-wrap items-center gap-1">
                  <span class="mr-1 text-[11px]" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('reportdoc.addBlock') }}</span>
                  <UiButton
                    v-for="opt in blockTypeOptions"
                    :key="opt.value"
                    size="x-sm"
                    variant="secondary"
                    @click="addBlock(drawerSectionIdx ?? 0, opt.value)"
                  >+ {{ opt.label }}</UiButton>
                </div>
            </div>
          </aside>

        <!-- ============ 全局设置面板：设置按钮停靠右缘（主题/渠道/排期/推送记录） ============ -->
        <aside v-if="settingsDrawer" class="doc-dock" data-testid="rd-settings-drawer">
            <div class="flex flex-none items-center gap-2 border-b px-4 py-3" style="border-color: var(--border-default)">
              <UiIcon name="cog" :size="14" />
              <div class="min-w-0 flex-1 truncate text-sm font-600" style="color: var(--text-primary)">{{ t('reportdoc.settings') }}</div>
              <UiIconButton icon="times" size="sm" :title="t('reportdoc.close')" @click="closeDrawers" />
            </div>
            <div class="min-h-0 flex-1 overflow-y-auto px-4 py-3" data-testid="rd-settings-drawer-body">
              <div class="flex flex-col">
                <!-- 整体风格包：观感是数据（选预设 = 整份换装，微调只改取值） -->
                <div class="cfg-extra" data-testid="rd-pack-section">
                  <div class="mb-3 flex items-center gap-2">
                    <div class="text-sm font-semibold" style="color: var(--text-primary)">{{ t('reportdoc.pack') }}</div>
                    <div class="flex-1"></div>
                    <UiButton size="x-sm" variant="ghost" data-testid="rd-pack-copy" @click="copyPack">{{ t('reportdoc.packCopy') }}</UiButton>
                    <UiButton size="x-sm" variant="ghost" data-testid="rd-pack-import" @click="importPack">{{ t('reportdoc.packImport') }}</UiButton>
                    <UiButton size="x-sm" variant="ghost" :disabled="!current.doc.style" @click="resetPack">{{ t('reportdoc.packReset') }}</UiButton>
                  </div>
                  <div class="flex flex-col gap-3">
                    <UiField :label="t('reportdoc.packPreset')" :hint="t('reportdoc.packPresetHint')">
                      <UiSelect
                        :model-value="packId"
                        class="w-full"
                        :options="packOptions"
                        data-testid="rd-pack-select"
                        @update:model-value="(v: string | number) => applyPack(String(v))"
                      />
                    </UiField>
                    <div class="grid grid-cols-2 gap-2">
                      <UiToggle
                        :model-value="pack.headings.numbered"
                        :label="t('reportdoc.packNumbered')"
                        show-label
                        @update:model-value="(v: boolean) => patchPack({ headings: { ...pack.headings, numbered: v } })"
                      />
                      <UiToggle
                        :model-value="pack.headings.card"
                        :label="t('reportdoc.packHeadCard')"
                        show-label
                        @update:model-value="(v: boolean) => patchPack({ headings: { ...pack.headings, card: v } })"
                      />
                      <UiToggle
                        :model-value="pack.headings.accentBar"
                        :label="t('reportdoc.packAccentBar')"
                        show-label
                        @update:model-value="(v: boolean) => patchPack({ headings: { ...pack.headings, accentBar: v } })"
                      />
                    </div>
                    <UiField :label="t('reportdoc.packNav')">
                      <UiSelect
                        :model-value="pack.nav.mode"
                        class="w-full"
                        :options="navModeItems"
                        @update:model-value="(v: string | number) => patchPack({ nav: { mode: String(v) as 'none' | 'tabs' | 'auto' } })"
                      />
                    </UiField>
                    <UiField :label="t('reportdoc.packFooterText')" :hint="t('reportdoc.packFooterTextHint')">
                      <UiInput
                        :model-value="pack.footer.text ?? ''"
                        class="w-full"
                        data-testid="rd-pack-footer-text"
                        @update:model-value="patchFooterText"
                      />
                    </UiField>
                  </div>
                </div>

                <!-- 报告主题 -->
                <div class="cfg-extra">
                  <div class="mb-3 text-sm font-semibold" style="color: var(--text-primary)">{{ t('reportdoc.theme') }}</div>
                  <div class="flex flex-col gap-3">
                    <UiToggle
                      :model-value="titleVisible"
                      :label="t('reportdoc.showTitle')"
                      show-label
                      data-testid="rd-show-title"
                      @update:model-value="(v: boolean) => patchTheme({ showTitle: v ? undefined : false })"
                    />
                    <UiField :label="t('reportdoc.heroTitle')" :hint="t('reportdoc.heroTitleHint')">
                      <UiInput
                        :model-value="current.doc.theme.heroTitle ?? ''"
                        class="w-full"
                        :placeholder="current.name || t('reportdoc.heroTitlePlaceholder')"
                        data-testid="rd-settings-title"
                        @update:model-value="(v: string) => patchTheme({ heroTitle: v || undefined })"
                      />
                    </UiField>
                    <UiField :label="t('board.cfgPalette')">
                      <UiSelect
                        :model-value="current.doc.theme.palette ?? 'theme'"
                        class="w-full"
                        :options="paletteItems"
                        @update:model-value="(v: string | number) => patchTheme({ palette: v as ChartPalette })"
                      />
                    </UiField>
                    <UiField :label="t('reportdoc.themeHero')">
                      <div class="flex items-center gap-2">
                        <UiColorPicker
                          :model-value="current.doc.theme.heroGradient?.[0] ?? ''"
                          :theme-fallback="false"
                          @update:model-value="(v: string) => patchTheme({ heroGradient: [v, current?.doc.theme.heroGradient?.[1] ?? '#6366f1'] })"
                        />
                        <UiColorPicker
                          :model-value="current.doc.theme.heroGradient?.[1] ?? ''"
                          :theme-fallback="false"
                          @update:model-value="(v: string) => patchTheme({ heroGradient: [current?.doc.theme.heroGradient?.[0] ?? '#f59e0b', v] })"
                        />
                        <UiIconButton v-if="current.doc.theme.heroGradient" icon="times" size="sm" :title="t('reportdoc.themeReset')" @click="patchTheme({ heroGradient: undefined })" />
                      </div>
                    </UiField>
                    <UiField :label="t('reportdoc.themeFont')">
                      <div class="flex items-center gap-2">
                        <UiInput
                          :model-value="current.doc.theme.font ?? ''"
                          class="min-w-0 flex-1"
                          :placeholder="t('reportdoc.themeFontHint')"
                          @update:model-value="(v: string) => patchTheme({ font: v || undefined })"
                        />
                      </div>
                    </UiField>
                  </div>
                </div>

                <!-- 报告样式：背景色 / 背景图片 / 子块间距 / 圆角 / 边框（预览与导出同源） -->
                <div class="cfg-extra" data-testid="rd-style-section">
                  <div class="mb-3 flex items-center gap-2">
                    <div class="text-sm font-semibold" style="color: var(--text-primary)">{{ t('reportdoc.style') }}</div>
                    <div class="flex-1"></div>
                    <UiButton size="x-sm" variant="ghost" @click="resetReportStyle">{{ t('reportdoc.styleReset') }}</UiButton>
                  </div>
                  <div class="flex flex-col gap-3">
                    <UiField :label="t('reportdoc.styleBgColor')" :hint="t('reportdoc.styleBgColorHint')">
                      <UiColorPicker
                        :model-value="current.doc.theme.background ?? ''"
                        @update:model-value="(v: string) => patchTheme({ background: v || undefined })"
                      />
                    </UiField>
                    <UiField :label="t('reportdoc.styleBgImage')" :hint="t('reportdoc.styleBgImageHint')">
                      <div class="flex items-center gap-2">
                        <UiInput
                          :model-value="current.doc.theme.backgroundImage ?? ''"
                          class="min-w-0 flex-1"
                          placeholder="https://…"
                          data-testid="rd-style-bg-image"
                          @update:model-value="(v: string) => patchTheme({ backgroundImage: v || undefined })"
                        />
                        <UiButton size="sm" variant="secondary" @click="pickBackgroundImage">{{ t('reportdoc.styleBgPick') }}</UiButton>
                        <UiIconButton v-if="current.doc.theme.backgroundImage" icon="times" size="sm" :title="t('reportdoc.styleBgClear')" @click="patchTheme({ backgroundImage: undefined })" />
                      </div>
                    </UiField>
                    <UiField :label="t('reportdoc.styleBgFit')">
                      <UiSelect
                        :model-value="current.doc.theme.backgroundFit ?? 'cover'"
                        class="w-full"
                        :options="bgFitItems"
                        @update:model-value="(v: string | number) => patchTheme({ backgroundFit: v as ReportBackgroundFit })"
                      />
                    </UiField>
                    <UiField :label="t('reportdoc.styleBgOpacity')" :hint="t('reportdoc.styleBgOpacityHint')">
                      <UiSlider
                        :model-value="bgOpacityPct"
                        :disabled="bgOpacityDisabled"
                        data-testid="rd-style-bg-opacity"
                        @update:model-value="patchBgOpacity"
                      />
                    </UiField>
                    <div class="grid grid-cols-2 gap-3">
                      <UiField :label="t('reportdoc.styleGap')">
                        <UiInput
                          type="number"
                          :model-value="reportStyle.gap"
                          data-testid="rd-style-gap"
                          @update:model-value="(v: string) => patchStyleNumber('blockGap', v)"
                        />
                      </UiField>
                      <UiField :label="t('reportdoc.styleRadius')">
                        <UiInput
                          type="number"
                          :model-value="reportStyle.radius"
                          data-testid="rd-style-radius"
                          @update:model-value="(v: string) => patchStyleNumber('blockRadius', v)"
                        />
                      </UiField>
                    </div>
                    <UiField :label="t('reportdoc.styleBorder')">
                      <UiToggle
                        :model-value="current.doc.theme.blockBorder !== false"
                        :label="t('reportdoc.styleBorder')"
                        show-label
                        @update:model-value="(v: boolean) => patchTheme({ blockBorder: v })"
                      />
                    </UiField>
                    <UiField :label="t('reportdoc.styleBorderColor')" :hint="t('reportdoc.styleBorderColorHint')">
                      <UiColorPicker
                        :model-value="current.doc.theme.blockBorderColor ?? ''"
                        @update:model-value="(v: string) => patchTheme({ blockBorderColor: v || undefined })"
                      />
                    </UiField>
                  </div>
                  <input
                    ref="bgImageInput"
                    type="file"
                    accept="image/*"
                    class="hidden"
                    data-testid="rd-style-bg-file"
                    @change="onBackgroundImageChange"
                  />
                </div>

                <!-- 推送渠道 -->
                <div class="cfg-extra">
                  <div class="mb-3 text-sm font-semibold" style="color: var(--text-primary)">{{ t('reportdoc.channels') }}</div>
                  <UiField :label="t('reportdoc.webhookUrl')" :hint="t('reportdoc.webhookHint')">
                    <div class="flex items-center gap-2">
                      <UiInput
                        :model-value="current.channels?.webhookUrl ?? ''"
                        class="min-w-0 flex-1"
                        placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/…"
                        @update:model-value="(v: string) => { if (current) { if (!current.channels) current.channels = {}; current.channels.webhookUrl = v; markDirty() } }"
                      />
                      <UiButton
                        size="sm"
                        :loading="testingWebhook"
                        :disabled="!current.channels?.webhookUrl?.trim()"
                        @click="testWebhook"
                      >
                        {{ t('reportdoc.testWebhook') }}
                      </UiButton>
                    </div>
                  </UiField>
                  <UiField
                    class="mt-3"
                    :label="t('reportdoc.dmTitle')"
                    :hint="t('reportdoc.dmHint')"
                  >
                    <FeishuTargetList
                      :model-value="current.channels?.targets ?? []"
                      :app-ready="feishuAppReady"
                      @update:model-value="(v: ReportPushTarget[]) => { if (current) { if (!current.channels) current.channels = {}; current.channels.targets = v; markDirty() } }"
                    />
                  </UiField>
                  <UiField
                    class="mt-3"
                    :label="t('reportdoc.pushFormat')"
                    :hint="t('reportdoc.pushFormatHint')"
                  >
                    <UiSelect
                      :model-value="current.channels?.format ?? 'card'"
                      class="w-full"
                      :options="pushFormatOptions"
                      @update:model-value="(v: string | number) => { if (current) { if (!current.channels) current.channels = {}; current.channels.format = String(v) as 'card' | 'image' | 'pdf' | 'html'; markDirty() } }"
                    />
                  </UiField>
                  <div
                    v-if="!hasPushChannel"
                    class="mt-2 text-xs leading-relaxed"
                    style="color: var(--state-warning)"
                  >
                    {{ t('reportdoc.noChannelHint') }}
                  </div>
                </div>

                <!-- 定时排期 -->
                <div class="cfg-extra">
                  <div class="mb-3 flex items-center gap-2">
                    <div class="text-sm font-semibold" style="color: var(--text-primary)">{{ t('reportdoc.schedule') }}</div>
                    <UiToggle v-model="scheduleOn" :label="t('reportdoc.armed')" show-label />
                  </div>
                  <UiCronBuilder
                    v-if="scheduleOn"
                    :model-value="current.cronExpr ?? '0 9 * * *'"
                    @update:model-value="patchCron"
                  />
                  <div v-else class="text-xs" style="color: var(--text-secondary)">{{ t('reportdoc.scheduleOffHint') }}</div>
                </div>

                <!-- 推送历史（从主体平移进来） -->
                <div class="cfg-extra">
                  <div class="mb-3 flex items-center gap-2">
                    <div class="text-sm font-semibold" style="color: var(--text-primary)">{{ t('reportdoc.pushHistory') }}</div>
                    <div class="flex-1"></div>
                    <UiIconButton icon="sync" size="sm" :title="t('reportdoc.pushHistory')" @click="loadRuns" />
                  </div>
                  <UiLoading v-if="runsLoading && !runs.length" class="my-4" />
                  <UiEmpty v-else-if="!runs.length" :title="t('reportdoc.noRuns')" :description="t('reportdoc.noRunsHint')" />
                  <div v-else class="flex flex-col gap-1">
                    <div
                      v-for="run in runs"
                      :key="run.id"
                      class="cursor-pointer rounded-md px-2 py-1.5 transition-colors hover:bg-[var(--surface-subtle,transparent)]"
                      @click="expandedRunId = expandedRunId === run.id ? null : run.id"
                    >
                      <div class="flex items-center gap-2">
                        <span :style="{ color: run.status === 'success' ? 'var(--state-success)' : 'var(--state-danger)' }">●</span>
                        <span class="text-xs" style="color: var(--text-primary)">{{ timeStr(run.startedAt) }}</span>
                        <UiBadge :tone="run.narrationLevel === 'ai' ? 'success' : 'neutral'">
                          {{ run.narrationLevel === 'ai' ? t('reportdoc.levelAi') : t('reportdoc.levelTemplate') }}
                        </UiBadge>
                        <span class="text-xs" style="color: var(--text-secondary)">
                          {{ run.trigger === 'cron' ? t('reportdoc.byCron') : t('reportdoc.byManual') }}
                        </span>
                        <span v-if="run.error" class="truncate text-xs" style="color: var(--state-danger)">{{ run.error }}</span>
                        <div class="flex-1"></div>
                        <UiIconButton
                          icon="send"
                          size="sm"
                          :title="t('reportdoc.repush')"
                          :disabled="repushingId === run.id"
                          @click.stop="repush(run)"
                        />
                      </div>
                      <div v-if="expandedRunId === run.id" class="mt-2 border-t pt-2" style="border-color: var(--border-default)">
                        <!-- 推送结果逐条：群 webhook / 飞书私聊逐人 -->
                        <div v-if="run.pushes?.length" class="mb-2 flex flex-col gap-1">
                          <div
                            v-for="(p, i) in run.pushes"
                            :key="i"
                            class="flex items-center gap-1.5 text-[11px]"
                            :title="p.message"
                          >
                            <span :style="{ color: p.ok ? 'var(--state-success)' : 'var(--state-danger)' }">●</span>
                            <span class="flex-none" style="color: var(--text-tertiary)">{{ channelLabel(p.channel) }}</span>
                            <span class="truncate" style="color: var(--text-secondary)">{{ p.message }}</span>
                          </div>
                        </div>
                        <pre class="m-0 max-h-64 overflow-auto whitespace-pre-wrap text-[12px]" style="color: var(--text-secondary)">{{ run.markdown }}</pre>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </aside>

        <!-- 取数绑定浮层（chart/table 块与 heroKpis 项共用）：左下浮层 -->
        <div
          v-if="bindTarget"
          class="fixed bottom-4 left-4 z-40 w-88 rounded-lg border p-3 shadow-lg"
          style="border-color: var(--border-default); background: var(--surface-panel)"
        >
          <div class="mb-2 flex items-center gap-2">
            <span class="text-sm font-600" style="color: var(--text-primary)">{{ t('reportdoc.bindData') }}</span>
            <div class="flex-1"></div>
            <UiIconButton icon="times" size="sm" @click="bindTarget = null" />
          </div>
          <template v-if="bindTargetQuery">
            <UiField :label="t('reportdoc.sourceKind')">
              <div class="flex gap-1">
                <button
                  v-for="sk in (['datasource', 'workflow', 'inline'] as const)"
                  :key="sk"
                  type="button"
                  class="flex-1 rounded border px-2 py-1 text-[11px] transition-colors"
                  :class="bindSourceKind === sk ? 'is-selected' : ''"
                  style="border-color: var(--border-default); color: var(--text-secondary)"
                  @click="setBindSource(sk)"
                >
                  {{ sk === 'datasource' ? t('reportdoc.srcDatasource') : sk === 'workflow' ? t('reportdoc.srcWorkflow') : t('reportdoc.srcInline') }}
                </button>
              </div>
            </UiField>
            <template v-if="bindSourceKind === 'datasource'">
              <UiField :label="t('reportdoc.datasource')">
                <UiSelect
                  :model-value="bindTargetQuery.dataSourceId ?? ''"
                  class="w-full"
                  :options="[{ label: '—', value: '' }, ...dsOptions]"
                  @update:model-value="(v: string | number) => patchTarget({ kind: 'datasource', dataSourceId: v ? String(v) : undefined, workflowId: undefined, nodeKey: undefined, rows: undefined }, {})"
                />
              </UiField>
            </template>
            <template v-else-if="bindSourceKind === 'workflow'">
              <UiField :label="t('board.cfgWorkflow')">
                <UiSelect
                  :model-value="bindTargetQuery.workflowId ?? ''"
                  class="w-full"
                  :options="[{ label: '—', value: '' }, ...workflowOptions]"
                  @update:model-value="(v: string | number) => patchTarget({ kind: 'workflow', workflowId: String(v) || undefined, nodeKey: undefined, dataSourceId: undefined, rows: undefined }, {})"
                />
              </UiField>
              <UiField v-if="bindTargetQuery.workflowId" :label="t('board.cfgWorkflowNode')">
                <UiSelect
                  :model-value="bindTargetQuery.nodeKey ?? ''"
                  class="w-full"
                  :options="[{ label: '—', value: '' }, ...bindWfNodes.map((n) => ({ label: n.key, value: n.key }))]"
                  :placeholder="t('board.cfgWorkflowNodeHint')"
                  @update:model-value="(v: string | number) => patchTarget({ nodeKey: v ? String(v) : undefined }, {})"
                />
              </UiField>
              <div v-if="bindWfLastEndedAt" class="text-xs" style="color: var(--text-tertiary, var(--text-secondary))">
                {{ t('board.cfgWorkflowLastRun', { time: new Date(bindWfLastEndedAt).toLocaleString() }) }}
              </div>
              <div v-else-if="bindTargetQuery.workflowId" class="text-xs" style="color: var(--state-warning)">
                {{ t('board.cfgWorkflowNoRun') }}
              </div>
            </template>
            <UiField :label="t('reportdoc.dimField')">
              <UiSelect
                :model-value="bindTargetBind?.category ?? ''"
                class="w-full"
                :options="[{ label: '—', value: '' }, ...columnOptions]"
                @update:model-value="(v: string | number) => patchTarget({}, { category: v ? String(v) : undefined })"
              />
            </UiField>
            <UiField :label="t('reportdoc.valueFields')">
              <div class="flex flex-wrap gap-1">
                <button
                  v-for="col in bindColumns"
                  :key="col"
                  type="button"
                  class="rounded border px-2 py-0.5 text-[11px] transition-colors"
                  :class="bindTargetBind?.value?.includes(col) ? 'is-selected' : ''"
                  style="border-color: var(--border-default); color: var(--text-secondary)"
                  @click="toggleValueField(col)"
                >
                  {{ col }}
                </button>
                <span v-if="bindLoading" class="text-[11px]" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('reportdoc.loadingColumns') }}</span>
              </div>
            </UiField>
            <UiField :label="t('reportdoc.aggWay')">
              <UiSelect
                :model-value="bindTargetBind?.agg ?? 'sum'"
                class="w-full"
                :options="aggOptions"
                @update:model-value="(v: string | number) => patchTarget({}, { agg: v as WidgetBind['agg'] })"
              />
            </UiField>
            <UiField :label="t('reportdoc.topN')">
              <UiInput
                :model-value="String(bindTargetBind?.topN ?? 0)"
                class="w-full"
                @update:model-value="(v: string) => patchTarget({}, { topN: Number(v) || 0 })"
              />
            </UiField>
          </template>
        </div>
        </div>
      </div>
    </template>

    <ConfirmDialog
      :open="Boolean(removeTarget)"
      :title="t('reportdoc.delete')"
      :description="t('reportdoc.deleteConfirm', { name: removeTarget?.name ?? '' })"
      :danger="true"
      @confirm="confirmRemove"
      @cancel="removeTarget = null"
    />
  </div>
</template>

<style scoped>
.is-selected {
  background: var(--surface-selected, var(--surface-chip));
  color: var(--text-primary);
}

/* ---------------- 编辑态：章节拼接卡（点击在右侧面板编辑） ---------------- */

/* 章节卡：渲染态纯阅读；编辑态 hover 浮起 + 右上角工具条常显（低透明度，hover 提亮） */
/* 卡片必须是 .sec-tools 的定位祖先：否则 absolute 工具条会逃到 .ig-wrap 的右上角，
   在右侧停靠面板打开时压在面板标题栏上（截图报障）。 */
.sec-card {
  position: relative;
}
.sec-card-edit {
  cursor: pointer;
  transition: box-shadow 0.15s ease, border-color 0.15s ease;
}
.sec-card-edit:hover {
  border-color: var(--border-strong, var(--border-default));
  box-shadow: var(--shadow-1, var(--shadow-sm));
}
.sec-tools {
  position: absolute;
  top: 10px;
  right: 12px;
  z-index: 2;
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: var(--r-sm, 8px);
  background: var(--surface-panel);
  border: 1px solid var(--border-default);
  opacity: 0.55;
  transition: opacity 0.15s ease;
}
.sec-card-edit:hover .sec-tools,
.sec-tools:focus-within {
  opacity: 1;
}
/* 工具条常驻右上角：章节标题让出工具条宽度，长标题不会从按钮底下穿过 */
.sec-card-edit .rd-sec-head {
  padding-right: 108px;
}

/* 编辑态：内容块顶部操作栏（类型徽标 + 排序/复制/删除，常显 —— 不再靠 hover 才出现） */
.rd-block {
  position: relative;
}
/* 报告整体样式：内容块外观统一从 --rd-* 变量取值（由 sectionCardStyle 下发，
   变量名与导出 HTML 共用；默认值与 lib/report-style.ts / 导出 CSS 兜底同源） */
.rd-gap-bottom {
  margin-bottom: var(--rd-block-gap, 16px);
}
.rd-subcard {
  border-radius: var(--rd-block-radius, 8px);
  border: var(--rd-border-width, 1px) solid var(--rd-border-color, var(--border-default));
}
.rd-blk-bar {
  display: flex;
  align-items: center;
  gap: 2px;
  margin-bottom: 4px;
  padding: 2px 4px;
  border-radius: var(--r-sm, 8px);
  background: color-mix(in srgb, var(--surface-inverse) 4%, transparent);
}
/* 空块占位：条目被删光但块结构仍在，给一条虚线提示，避免用户以为块丢了 */
.rd-blk-empty {
  margin-bottom: 16px;
  padding: 10px 12px;
  border: 1px dashed var(--border-default);
  border-radius: var(--r-sm, 8px);
  font-size: 12px;
  color: var(--text-tertiary, var(--text-secondary));
}

/* 封面横幅标题：编辑态就地输入（透明底 + 白字 + 虚线提示可编辑） */
.rd-hero-title {
  margin-left: -6px;
  padding: 2px 6px;
  border: 1px dashed transparent;
  border-radius: 6px;
  background: transparent;
  font-size: 24px;
  line-height: 1.33;
  font-weight: 700;
  color: rgba(255, 255, 255, 0.95);
  outline: none;
  transition: border-color 0.15s ease, background 0.15s ease;
}
.rd-hero-title::placeholder {
  color: rgba(255, 255, 255, 0.55);
}
.rd-hero-title:hover,
.rd-hero-title:focus {
  border-color: rgba(255, 255, 255, 0.45);
  background: rgba(255, 255, 255, 0.08);
}
/* 无渐变封面（中性底）：文字与虚线框改走主题色，避免白字白底 */
.rd-hero-title-plain {
  color: var(--text-primary);
}
.rd-hero-title-plain::placeholder {
  color: var(--text-tertiary, var(--text-secondary));
}
.rd-hero-title-plain:hover,
.rd-hero-title-plain:focus {
  border-color: var(--border-strong, var(--border-default));
  background: color-mix(in srgb, var(--surface-inverse) 4%, transparent);
}

/* ---------------- 风格包：吸顶章节导航 / 编号章节头 / 页脚色带 ----------------
   导航是预览滚动容器内的 sticky 条：左右拉满（抵消容器 p-4）让内容从它下面穿过，
   标签页自动换行不横向滚动。 */

.rd-nav {
  position: sticky;
  top: 0;
  z-index: 2;
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  max-width: 896px;
  margin: -16px auto 16px;
  padding: 10px 16px;
  border-bottom: 1px solid var(--border-default);
  background: var(--surface-panel);
  /* 半透明 + 模糊：自定义底色/底图下也不出现一条实心色块 */
  background: color-mix(in srgb, var(--surface-panel) 86%, transparent);
  backdrop-filter: blur(8px);
}
.rd-nav-tab {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 10px;
  border: 1px solid transparent;
  border-radius: 999px;
  background: var(--surface-chip);
  color: var(--text-secondary);
  font-size: 12px;
  line-height: 1.5;
  cursor: pointer;
  transition: color 0.15s ease, border-color 0.15s ease, background 0.15s ease;
}
.rd-nav-tab:hover {
  color: var(--text-primary);
  border-color: var(--border-default);
}
.rd-nav-tab.is-active {
  color: var(--surface-panel);
  background: var(--accent, var(--surface-inverse));
  border-color: transparent;
  font-weight: 600;
}
.rd-nav-tab.is-active .rd-nav-num {
  color: inherit;
  opacity: 0.75;
}
.rd-nav-num {
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.1em;
  color: var(--accent, var(--surface-inverse));
}

/* 编号章节头：编号为小号等宽强调字，与导出 .rdoc-head-num 同口径 */
.rd-sec-num {
  flex: none;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.12em;
  color: var(--accent, var(--surface-inverse));
}

/* 页脚色带：与导出 .rdoc-footer 对齐（accent 底 + 白字 + 居中） */
.rd-footer {
  max-width: 896px;
  margin: 16px auto 0;
  padding: 16px 24px;
  border-radius: 10px;
  background: var(--accent, var(--surface-inverse));
  color: #ffffff;
  text-align: center;
  font-size: 12px;
}

/* ---------------- 右侧停靠编辑面板（章节编辑 / 全局设置共用壳） ----------------
   参与布局的常驻侧栏（非弹层）：占据详情态双列壳的右列，左侧内容列随之收窄；
   无遮罩、无滑入动画，与内容同高滚动互不遮挡。 */
.doc-dock {
  flex: none;
  display: flex;
  flex-direction: column;
  width: 480px;
  max-width: 46vw;
  min-width: 0;
  height: 100%;
  overflow: hidden;
  background: var(--surface-panel);
  border-left: 1px solid var(--border-default);
}

/* ---------------- 停靠面板内表单：块/条目分区（原配置栏样式沿用） ---------------- */

/* 块：深一档底色圆角条（悬浮分区），hover 提亮 */
.cfg-block {
  padding: 8px 10px;
  border-radius: var(--r-sm, 8px);
  background: color-mix(in srgb, var(--surface-inverse) 4%, transparent);
  transition: background 0.15s ease;
}
.cfg-block:hover {
  background: color-mix(in srgb, var(--surface-inverse) 7%, transparent);
}

/* 条目：无底无边框，左侧 2px 强调线标识归属 */
.cfg-item {
  padding: 6px 8px;
  border-left: 2px solid var(--border-strong, var(--border-default));
}

/* 停靠面板附加设置区（主题/渠道/排期/推送记录）：分隔线分节 */
.cfg-extra {
  padding: 14px 2px 16px;
}
.cfg-extra + .cfg-extra {
  border-top: 1px solid var(--border-subtle, var(--border-default));
}
/* 停靠面板首个 cfg-extra 不画上分隔线（面板头部已有 border-b） */
.cfg-extra:first-child {
  padding-top: 4px;
}

/* 列表态列表卡（rd-card）：图标徽章 / 块统计 chip / 元信息行 / 排期状态行 */
.rd-card-icon {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border-radius: var(--r-sm, 8px);
  background: color-mix(in srgb, var(--surface-inverse) 10%, transparent);
  color: var(--text-secondary);
}
.rd-chip {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 1px 6px;
  border-radius: 999px;
  border: 1px solid var(--border-subtle);
  background: color-mix(in srgb, var(--surface-inverse) 6%, transparent);
  font-size: 11px;
  line-height: 16px;
  color: var(--text-secondary);
}
.rd-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px 8px;
  min-width: 0;
  padding-top: 6px;
  border-top: 1px solid var(--border-subtle);
  font-size: 11px;
  line-height: 16px;
  color: var(--text-tertiary, var(--text-secondary));
}
.rd-meta-item {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  max-width: 100%;
}
.rd-meta-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.rd-meta-sep {
  margin-left: 8px;
  opacity: 0.6;
}
.rd-meta-right {
  margin-left: auto;
}
.rd-meta-right span:last-child {
  white-space: nowrap;
}
.rd-schedule {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  line-height: 16px;
}
.rd-schedule-tag {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 1px 6px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--state-success, #16a34a) 12%, transparent);
  color: var(--state-success, #16a34a);
}
.rd-schedule-next {
  color: var(--text-tertiary, var(--text-secondary));
}
</style>
