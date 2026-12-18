<script setup lang="ts">
/**
 * M8 数据看板页：列表态 / 展示态 / 编辑态 三合一（路由 /board/:id?）。
 *
 * 编辑态用 grid-layout-plus 提供拖拽换位与八向缩放；展示态零 chrome 纯内容。
 * 拖拽产生的坐标改动落在 store 的 draft 上，点保存才落库。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { GridLayout, GridItem } from 'grid-layout-plus'
import type { BoardAiChange, BoardAiPlanResult, BoardAlert, BoardBookmark, BoardSnapshot, BoardWidget, Dashboard, DataSource, ReportPushTarget, WidgetAppearance } from '@shared/types'
import { useBoardStore } from '@/stores/board'
import { useUiStore } from '@/stores/ui'
import { useSettingsStore } from '@/stores/settings'
import { formatRelative } from '@/lib/format'
import { cleanPushTargets } from '@/lib/push-targets'
import { boardBackground } from '@/lib/board-style'
import { resolveBackgroundAlpha } from '@shared/report/report-style'
import ContextBar from '@/components/shell/ContextBar.vue'
import UiButton from '@/ui/UiButton.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiInput from '@/ui/UiInput.vue'
import UiSelect from '@/ui/UiSelect.vue'
import UiEmpty from '@/ui/UiEmpty.vue'
import UiLoading from '@/ui/UiLoading.vue'
import UiDialog from '@/ui/UiDialog.vue'
import UiField from '@/ui/UiField.vue'
import UiColorPicker from '@/ui/UiColorPicker.vue'
import UiSegmented from '@/ui/UiSegmented.vue'
import UiSlider from '@/ui/UiSlider.vue'
import UiIcon from '@/ui/UiIcon.vue'
import UiToggle from '@/ui/UiToggle.vue'
import ConfirmDialog from '@/components/common/ConfirmDialog.vue'
import FeishuTargetList from '@/components/common/FeishuTargetList.vue'
import WidgetCard from '@/components/board/WidgetCard.vue'
import WidgetConfigDrawer from '@/components/board/WidgetConfigDrawer.vue'
import WidgetAppearanceForm from '@/components/board/WidgetAppearanceForm.vue'
import { api } from '@/lib/api'
import { renderMarkdown } from '@/lib/simple-md'

const props = defineProps<{ id?: string }>()

const { t } = useI18n()
const router = useRouter()
const board = useBoardStore()
const ui = useUiStore()
const settings = useSettingsStore()
/** 飞书应用机器人是否启用（未启用时接收人列表给引导，不做硬阻断） */
const feishuAppReady = computed(() => Boolean(settings.settings?.feishuApp?.enabled))

/* ---------------- 列表态 ---------------- */

const creating = ref(false)
const newName = ref('')
const nameInput = ref<InstanceType<typeof UiInput> | null>(null)

/* —— 列表卡片元信息：数据源名称映射 + 类型统计（不阻塞列表渲染） —— */

/** id → 数据源名称（卡片元信息行显示「来自 xx」）；加载失败静默降级为空映射 */
const dataSourceNames = ref<Record<string, string>>({})

/** 数据源类型 → 图标名（键必须是真实的 DataSourceType：file / view，不是 xlsx） */
const DS_TYPE_ICON: Record<string, string> = {
  file: 'file',
  api: 'globe',
  sqlite: 'database',
  mysql: 'database',
  postgres: 'database',
  webdav: 'globe',
  view: 'database'
}

/** 数据源类型 → datasource.types.* 词条后缀（与数据源页共用同一份文案） */
const DS_TYPE_LABEL: Record<string, string> = {
  file: 'file',
  api: 'api',
  sqlite: 'sqlite',
  mysql: 'mysql',
  postgres: 'postgres',
  webdav: 'webdav',
  view: 'view'
}

/** 数据源类型文案：未知类型返回空串，绝不拼出 `board.` 这类空键（intlify 会刷告警） */
function dsTypeText(id: string): string {
  const type = dsList.value.find((s) => s.id === id)?.type
  const key = type ? DS_TYPE_LABEL[type] : undefined
  return key ? t(`datasource.types.${key}`) : ''
}

/** 数据源类型图标名（未知类型/未加载到列表时用 database 兜底） */
function dsTypeIcon(id: string): string {
  const type = dsList.value.find((s) => s.id === id)?.type
  return (type ? DS_TYPE_ICON[type] : undefined) ?? 'database'
}

/** 汇总一张看板的元信息：卡片数 / 数据卡类型计数 / 关联数据源（id+名+类型去重）/ 工作流卡计数 */
function boardMeta(board: Dashboard) {
  const widgets = board.layout.widgets ?? []
  const typeCount: Partial<Record<BoardWidget['type'], number>> = {}
  const dsIds = new Set<string>()
  let workflowCount = 0
  for (const w of widgets) {
    typeCount[w.type] = (typeCount[w.type] ?? 0) + 1
    if (w.query.kind === 'datasource' && w.query.dataSourceId) dsIds.add(w.query.dataSourceId)
    if (w.query.kind === 'workflow') workflowCount += 1
  }
  const sources = [...dsIds]
    .map((id) => ({ id, name: dataSourceNames.value[id] }))
    .filter((s): s is { id: string; name: string } => Boolean(s.name))
    .slice(0, 3)
  return { widgets, typeCount, sources, workflowCount }
}

/** 数据源列表（只取 id/name/type 三元组，供类型图标判断） */
const dsList = ref<Array<Pick<DataSource, 'id' | 'name' | 'type'>>>([])

/** 相对时间兜底（formatRelative 对空值返回 '—'，列表卡里空值不渲染该段） */
function updatedText(iso: string): string {
  return formatRelative(iso)
}

async function createBoard(): Promise<void> {
  const name = newName.value.trim()
  // 空名称不再静默禁用按钮（disabled 吞掉点击、无任何反馈，用户感知为「点了没反应」）：
  // 提示 + 聚焦输入框，让「为什么没创建」有明确答案
  if (!name) {
    ui.toast(t('board.nameRequired'), 'neutral')
    nameInput.value?.$el?.querySelector('input')?.focus()
    return
  }
  creating.value = true
  try {
    const created = await board.create(name)
    newName.value = ''
    await openBoard(created.id, true)
  } catch (error) {
    ui.toast(t('board.create'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    creating.value = false
  }
}

const removeTarget = ref<{ id: string; name: string } | null>(null)

async function confirmRemove(): Promise<void> {
  if (!removeTarget.value) return
  await board.remove(removeTarget.value.id)
  removeTarget.value = null
}

function openBoard(id: string, edit = false): void {
  const found = board.boards.find((b) => b.id === id)
  if (!found) return
  board.openInDraft(found)
  editing.value = edit
  void router.replace(edit ? `/board/${id}?edit=1` : `/board/${id}`)
}

/* ---------------- 展示 / 编辑态 ---------------- */

const editing = ref(false)
const refreshKey = ref(0)
const configWidget = ref<BoardWidget | null>(null)
const saving = ref(false)
/** 板级样式弹窗（P4：板底色/默认卡片外观/默认调色板） */
const boardStyleOpen = ref(false)

const draftWidgets = computed(() => board.draft?.layout.widgets ?? [])

/**
 * 保存后 board.save() 会用服务端返回的新对象整体替换 draft，
 * 侧栏里的 configWidget 若还指着旧对象，后续编辑（系列色增删等）都会落在被丢弃的引用上。
 * 这里按 id 把侧栏重新绑到新 draft 的同一张卡（卡片被删则关闭侧栏）。
 */
watch(
  () => board.draft,
  (draft) => {
    const id = configWidget.value?.id
    if (!id) return
    configWidget.value = draft?.layout.widgets.find((w) => w.id === id) ?? null
  }
)

/* ---------------- 全局筛选器栏 ----------------
 * 板级筛选（维度值选择，作用全部数据卡）+ 图表交叉筛选的运行时状态在 board store；
 * 这里维护「可选维度列清单」：从各数据卡的 category（+热力图借用 filters[0]）收口去重，
 * 候选值在选列后经 datasource.preview 拉（最多 50 个，字符串去重）。 */

interface FilterColumn {
  key: string
  /** 该列出现在哪些卡片上（展示用，空 = 卡片已删） */
  from: string[]
}
const filterColumns = computed<FilterColumn[]>(() => {
  const map = new Map<string, string[]>()
  for (const w of draftWidgets.value) {
    if (!['kpi', 'chart', 'table', 'progress', 'kpiGrid'].includes(w.type)) continue
    const col = w.bind.category
    if (!col) continue
    const from = map.get(col) ?? []
    from.push(w.title || w.type)
    map.set(col, from)
  }
  return [...map.entries()].map(([key, from]) => ({ key, from }))
})

const filterValues = ref<Record<string, string[]>>({})
const filterValuesLoading = ref<string | null>(null)

/** 选定维度列后拉候选值（预览 50 行去重；失败置空数组不阻塞） */
async function loadFilterValues(key: string): Promise<void> {
  if (filterValues.value[key]) return
  filterValuesLoading.value = key
  try {
    const sourceId = draftWidgets.value.find((w) => w.bind.category === key && w.query.kind === 'datasource')
      ?.query.dataSourceId
    if (!sourceId) {
      filterValues.value[key] = []
      return
    }
    const preview = await api.datasource.preview(sourceId, 50)
    const seen = new Set<string>()
    const values: string[] = []
    for (const row of preview.rows) {
      const v = String(row[key] ?? '')
      if (v && !seen.has(v)) {
        seen.add(v)
        values.push(v)
      }
      if (values.length >= 50) break
    }
    filterValues.value[key] = values
  } catch {
    filterValues.value[key] = []
  } finally {
    filterValuesLoading.value = null
  }
}

/** grid-layout-plus 的布局模型（v-model:layout 全量回写） */
const gridLayout = computed({
  get: () =>
    draftWidgets.value.map((w) => ({
      i: w.id,
      x: w.grid.x,
      y: w.grid.y,
      w: w.grid.w,
      h: w.grid.h
    })),
  set: (layouts) => {
    board.applyLayout(layouts)
  }
})

function onLayoutChange(payload: unknown): void {
  // grid-layout-plus 拖拽/缩放过程中只改内部 currentLayout（就是传入的 layout 数组元素），
  // 非 responsive 模式从不发射 update:layout（v-model setter 不触发）——layout-updated
  // 是 dragend/resizeend 后唯一的回写途径。坐标真变化才回写，避免「回写→watch→layoutUpdate→
  // 再发射」死循环（挂载与内部同步触发的 layout-updated 值不变，会被这里拦下）。
  const layouts = payload as Array<{ i: string; x: number; y: number; w: number; h: number }>
  if (!Array.isArray(layouts) || !layouts.length || !board.draft) return
  const changed = layouts.some((l) => {
    const widget = board.draft!.layout.widgets.find((w) => w.id === l.i)
    return (
      widget &&
      (widget.grid.x !== l.x || widget.grid.y !== l.y || widget.grid.w !== l.w || widget.grid.h !== l.h)
    )
  })
  if (changed) board.applyLayout(layouts)
}

function onItemResize(i: unknown, h: number, w: number): void {
  if (!board.draft) return
  const widget = board.draft.layout.widgets.find((d) => d.id === i)
  if (!widget || (widget.grid.w === w && widget.grid.h === h)) return
  board.applyLayout([{ i: String(i), x: widget.grid.x, y: widget.grid.y, w, h }])
}

function addWidget(type: BoardWidget['type']): void {
  const widget = board.makeWidget(type, draftWidgets.value.length)
  // 摆到当前最底部，避免和已有卡片重叠（grid-layout-plus 会自动压实）
  const maxY = draftWidgets.value.reduce((acc, w) => Math.max(acc, w.grid.y + w.grid.h), 0)
  widget.grid.y = maxY
  if (type === 'kpi') widget.grid.x = 0
  board.addWidget(widget)
  configWidget.value = widget
}

/* —— 复制/粘贴卡片配置（JSON 剪贴板）：跨看板复用卡片配置的逃生门 —— */

async function copyWidgetConfig(w: BoardWidget): Promise<void> {
  try {
    await navigator.clipboard.writeText(JSON.stringify(w))
    ui.toast(t('board.copyConfigOk'), 'success')
  } catch (error) {
    ui.toast(t('board.copyConfigFail'), 'danger', error instanceof Error ? error.message : String(error))
  }
}

/** 从剪贴板读卡片 JSON，换新 id 挂到画布底部；解析失败/非卡片结构报错不落地 */
async function pasteWidgetConfig(): Promise<void> {
  try {
    const raw = await navigator.clipboard.readText()
    const parsed = JSON.parse(raw) as Partial<BoardWidget>
    if (!parsed || parsed.type !== 'chart' && !['kpi', 'chart', 'table', 'text', 'image', 'progress', 'kpiGrid', 'iframe'].includes(String(parsed.type))) {
      ui.toast(t('board.pasteConfigBad'), 'danger')
      return
    }
    const maxY = draftWidgets.value.reduce((acc, w) => Math.max(acc, w.grid.y + w.grid.h), 0)
    const widget: BoardWidget = {
      ...parsed,
      id: `w-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      grid: parsed.grid ?? { x: 0, y: maxY, w: 4, h: 4 }
    } as BoardWidget
    if (!parsed.grid) widget.grid.y = maxY
    board.addWidget(widget)
    ui.toast(t('board.pasteConfigOk'), 'success')
  } catch {
    ui.toast(t('board.pasteConfigBad'), 'danger')
  }
}

async function saveBoard(): Promise<void> {
  if (!board.draft) return
  // 告警名称必填（schema 要求非空）：被清空时整板保存会被拦截，这里提前给出可读提示
  if ((board.draft.layout.alerts ?? []).some((alert) => !alert.name.trim())) {
    ui.toast(t('board.alertTitle'), 'neutral', t('board.alertNameRequired'))
    return
  }
  // 落库前清洗私聊接收人（空 open_id 行丢弃、名称兜底），避免空行触发 schema 校验失败
  for (const alert of board.draft.layout.alerts ?? []) {
    alert.targets = cleanPushTargets(alert.targets)
  }
  if (board.draft.layout.snapshot) {
    board.draft.layout.snapshot.targets = cleanPushTargets(board.draft.layout.snapshot.targets)
  }
  saving.value = true
  try {
    await board.save()
    ui.toast(t('board.saved'), 'success')
  } catch (error) {
    ui.toast(t('board.save'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    saving.value = false
  }
}

function exitBoard(): void {
  board.closeDraft()
  configWidget.value = null
  void router.replace('/board')
}

/* ---------------- 单卡 PNG 导出 ---------------- */

/** 正在导出图片的卡片 id：导出期间收起卡片工具条/虚线框/缩放柄，避免被截进图 */
const exportingWidgetId = ref<string | null>(null)

/** 等 n 帧再继续：DOM 改动（收工具条）到底层绘制完成需要一两帧 */
function nextFrames(count = 2): Promise<void> {
  return new Promise((resolve) => {
    let left = count
    const step = (): void => {
      left -= 1
      if (left <= 0) resolve()
      else requestAnimationFrame(step)
    }
    requestAnimationFrame(step)
  })
}

/** 向上找最近的裁剪祖先（overflow 非 visible 且有确定高度的滚动容器），返回其可视矩形 */
function scrollClipOf(el: HTMLElement): { left: number; top: number; right: number; bottom: number } {
  let node: HTMLElement | null = el.parentElement
  while (node) {
    const style = window.getComputedStyle(node)
    if (style.overflowY !== 'visible' && node.clientHeight > 0) {
      const r = node.getBoundingClientRect()
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }
    }
    node = node.parentElement
  }
  return { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight }
}

/**
 * 单卡导出 PNG：主进程按卡片矩形 capturePage 裁剪（截真实渲染像素，不重建 DOM）。
 * 顺序有讲究：先滚进可视区 → 收起编辑态装饰 → 等两帧确认重绘 → 再量矩形调 IPC。
 * 量早了会把工具条/虚线框带进图；滚晚了矩形会被视口裁掉一部分。
 */
async function exportWidgetImage(w: BoardWidget): Promise<void> {
  if (!board.draft || exportingWidgetId.value) return
  // 不用属性选择器拼 id（卡片 id 可能含引号）：直接遍历比对 dataset
  const host =
    [...document.querySelectorAll<HTMLElement>('[data-widget-id]')].find((el) => el.dataset.widgetId === w.id) ??
    null
  const card = host?.querySelector<HTMLElement>('.board-card') ?? null
  if (!card) return
  exportingWidgetId.value = w.id
  try {
    card.scrollIntoView({ block: 'center', inline: 'nearest' })
    await nextFrames(2)
    // 卡片可能比画布容器还高（长图/大表）：矩形与最近滚动容器的可视区求交，
    // 否则 capturePage 会把容器外的工具栏、相邻卡片一并截进图
    const box = card.getBoundingClientRect()
    const clip = scrollClipOf(host ?? card)
    const left = Math.max(box.left, clip.left)
    const top = Math.max(box.top, clip.top)
    const right = Math.min(box.right, clip.right)
    const bottom = Math.min(box.bottom, clip.bottom)
    const x = Math.max(0, Math.floor(left))
    const y = Math.max(0, Math.floor(top))
    const width = Math.min(Math.ceil(right - left), Math.round(window.innerWidth) - x)
    const height = Math.min(Math.ceil(bottom - top), Math.round(window.innerHeight) - y)
    if (width < 2 || height < 2) return
    const path = await api.dashboard.exportWidgetPng({
      name: w.title || board.draft.name,
      rect: { x, y, width, height }
    })
    if (path) ui.toast(t('board.exportedWidgetPng'), 'success', path)
  } catch (error) {
    ui.toast(t('board.exportWidgetPng'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    exportingWidgetId.value = null
  }
}

/* ---------------- 自动刷新 ---------------- */

let timer: number | null = null
function restartTimer(): void {
  if (timer) {
    window.clearInterval(timer)
    timer = null
  }
  const sec = board.draft?.refreshSec ?? 0
  if (sec > 0) {
    timer = window.setInterval(() => {
      // 页面不可见时暂停轮询（后台窗口不产生无谓取数流量）
      if (document.visibilityState === 'visible') refreshKey.value += 1
    }, sec * 1000)
  }
}
watch(
  () => board.draft?.refreshSec,
  () => restartTimer()
)
onBeforeUnmount(() => {
  if (timer) window.clearInterval(timer)
})

/* ---------------- 路由联动 ---------------- */

onMounted(async () => {
  // 列表卡元信息（数据源名/类型）先行拉取，失败不阻塞看板列表
  try {
    const list = await api.datasource.list()
    dsList.value = list.map((d) => ({ id: d.id, name: d.name, type: d.type }))
    dataSourceNames.value = Object.fromEntries(list.map((d) => [d.id, d.name]))
  } catch {
    /* 静默降级：元信息行缺数据源段 */
  }
  await board.refresh()
  if (props.id) {
    const found = board.boards.find((b) => b.id === props.id)
    if (found) {
      board.openInDraft(found)
      editing.value = new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('edit') === '1'
    }
  }
})

watch(
  () => props.id,
  async (id) => {
    if (!id) {
      board.closeDraft()
      return
    }
    if (board.draft?.id !== id) {
      await board.refresh()
      const found = board.boards.find((b) => b.id === id)
      if (found) board.openInDraft(found)
    }
  }
)

const addOptions = computed(() => [
  { label: t('board.typeKpi'), value: 'kpi' },
  { label: t('board.typeChart'), value: 'chart' },
  { label: t('board.typeTable'), value: 'table' },
  { label: t('board.typeProgress'), value: 'progress' },
  { label: t('board.typeKpiGrid'), value: 'kpiGrid' },
  { label: t('board.typeText'), value: 'text' },
  { label: t('board.typeImage'), value: 'image' },
  { label: t('board.typeIframe'), value: 'iframe' }
])

/* ---------------- 板级默认（P4） ---------------- */

const boardDefaults = computed(() => board.draft?.layout.defaults ?? {})

/** 板底色应用到画布容器（未配置走主题凹陷画布色；配了透明度则与沉底色混合） */
const boardBgStyle = computed(() => ({
  background: boardBackground(boardDefaults.value.background, boardDefaults.value.backgroundOpacity)
}))

/** 板底色透明度读数（0–100；缺省 100 = 不透明） */
const boardBgOpacityPct = computed(() => Math.round(resolveBackgroundAlpha(boardDefaults.value.backgroundOpacity) * 100))

/** 没配板底色时透明度无意义（画布走主题沉底）—— 滑杆置灰 */
const boardBgOpacityDisabled = computed(() => !boardDefaults.value.background)

/** 拖到 100 即删键：不残留「等于默认」的字段 */
function patchBoardBgOpacity(value: number): void {
  const pct = Math.min(100, Math.max(0, Math.round(value)))
  patchDefaults({ backgroundOpacity: pct >= 100 ? undefined : pct })
}

function patchDefaults(part: Partial<NonNullable<Dashboard['layout']['defaults']>>): void {
  if (!board.draft) return
  if (!board.draft.layout.defaults) board.draft.layout.defaults = {}
  Object.assign(board.draft.layout.defaults, part)
  board.markDirty()
}

/** 板级默认外观 patch（与卡片 setAppearance 同语义：空值删键 = 回落主题） */
function patchDefaultAppearance(part: Partial<WidgetAppearance>): void {
  if (!board.draft) return
  const next = { ...(board.draft.layout.defaults?.appearance ?? {}) } as Record<string, unknown>
  for (const [k, v] of Object.entries(part)) {
    if (v === '' || v === null || v === undefined) delete next[k]
    else next[k] = v
  }
  patchDefaults({ appearance: next as WidgetAppearance })
}

/** 板级密度 → 网格间距（grid-layout-plus 的 [横, 纵] 外边距；缺省 normal = 12px） */
const gridMargin = computed<[number, number]>(() => {
  const density = boardDefaults.value.density ?? 'normal'
  if (density === 'compact') return [6, 6]
  if (density === 'relaxed') return [20, 20]
  return [12, 12]
})

/**
 * 样式预设（对齐 Tableau 工作簿主题）：一次写入外观 + 调色板 + 板底色 + 密度。
 * 落在 defaults 上，只有未单独配外观的卡片跟随 —— 已配过的卡片不受影响。
 */
const STYLE_PRESETS: Array<{ id: string; appearance: WidgetAppearance; palette: NonNullable<Dashboard['layout']['defaults']>['palette']; background?: string; density: 'compact' | 'normal' | 'relaxed' }> = [
  {
    id: 'aura',
    appearance: { bgMode: 'theme', borderWidth: 1, radius: 8, shadow: 'none', titleShow: true, titleSize: 12, titleWeight: 'medium' },
    palette: 'theme',
    density: 'normal'
  },
  {
    id: 'soft',
    appearance: { bgMode: 'theme', borderWidth: 0, radius: 14, shadow: 'md', titleShow: true, titleSize: 13, titleWeight: 'semibold' },
    palette: 'theme',
    density: 'normal'
  },
  {
    id: 'dark',
    appearance: { bgMode: 'solid', bgColor: '#0b1220', borderWidth: 1, borderColor: '#1e293b', radius: 10, shadow: 'none', titleShow: true, titleSize: 13, titleColor: '#e2e8f0' },
    palette: 'cool',
    background: '#020617',
    density: 'compact'
  },
  {
    id: 'print',
    appearance: { bgMode: 'transparent', borderWidth: 1, borderColor: '#94a3b8', radius: 2, shadow: 'none', titleShow: true, titleSize: 12, titleColor: '#0f172a', titleWeight: 'semibold' },
    palette: 'tableau10',
    background: '#ffffff',
    density: 'relaxed'
  },
  {
    id: 'compact',
    appearance: { bgMode: 'theme', borderWidth: 1, radius: 6, shadow: 'none', titleShow: true, titleSize: 11, padding: 6 },
    palette: 'theme',
    density: 'compact'
  }
]

function applyStylePreset(preset: (typeof STYLE_PRESETS)[number]): void {
  patchDefaults({
    appearance: { ...preset.appearance },
    palette: preset.palette,
    background: preset.background,
    density: preset.density
  })
  ui.toast(t('board.presetApplied'), 'success')
}

const paletteOptions = computed(() =>
  (['theme', 'tableau10', 'tableau20', 'monochrome', 'warm', 'cool'] as const).map((p) => ({ label: t(`board.palette_${p}`), value: p }))
)

/* ---------------- 数据告警（规则随 layout.alerts 落库，主进程周期评估） ---------------- */

const alertsOpen = ref(false)
const alerts = computed(() => board.draft?.layout.alerts ?? [])
/** 数据卡清单（告警只能绑 KPI/图表/表格/进度/KPI 网格这类有指标聚合的卡） */
const alertableWidgets = computed(() =>
  draftWidgets.value.filter((w) => ['kpi', 'chart', 'table', 'progress', 'kpiGrid'].includes(w.type))
)

function addAlert(): void {
  if (!board.draft) return
  if (!board.draft.layout.alerts) board.draft.layout.alerts = []
  const widget = alertableWidgets.value[0]
  board.draft.layout.alerts.push({
    id: `a${Date.now().toString(36)}`,
    // 预置可读默认名：schema 要求 name 非空，留空会让整块看板保存失败
    name: t('board.alertNewName', { n: board.draft.layout.alerts.length + 1 }),
    widgetId: widget?.id ?? '',
    intervalSec: 300,
    enabled: true
  })
  board.markDirty()
}

function removeAlert(id: string): void {
  if (!board.draft?.layout.alerts) return
  board.draft.layout.alerts = board.draft.layout.alerts.filter((a) => a.id !== id)
  board.markDirty()
}

function patchAlert(id: string, part: Partial<BoardAlert>): void {
  const alert = board.draft?.layout.alerts?.find((a) => a.id === id)
  if (!alert) return
  Object.assign(alert, part)
  board.markDirty()
}

const testingAlertId = ref<string | null>(null)

/** 立即取数评估并推送一次（验证阈值与飞书连通性），结果 toast 展示 */
async function testAlert(alert: BoardAlert): Promise<void> {
  testingAlertId.value = alert.id
  try {
    const r = await api.dashboard.alertTest({ alert })
    ui.toast(r.message, r.ok ? 'success' : 'danger')
  } catch (error) {
    ui.toast(t('board.alertTest'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    testingAlertId.value = null
  }
}

const intervalOptions = [
  { label: '1 min', value: 60 },
  { label: '5 min', value: 300 },
  { label: '15 min', value: 900 },
  { label: '1 h', value: 3600 },
  { label: '6 h', value: 21600 }
]

function widgetTitleOf(widgetId: string): string {
  return draftWidgets.value.find((w) => w.id === widgetId)?.title || t('board.untitledWidget')
}

/* ---------------- 筛选书签（保存/一键切换筛选组合，随看板落库） ---------------- */

const bookmarks = computed(() => board.draft?.layout.bookmarks ?? [])
const bookmarkMenuOpen = ref(false)
const bookmarkName = ref('')

function saveBookmark(): void {
  if (!board.draft) return
  const name = bookmarkName.value.trim()
  if (!name) {
    ui.toast(t('board.bookmarkNameRequired'), 'neutral')
    return
  }
  if (!board.draft.layout.bookmarks) board.draft.layout.bookmarks = []
  const filters = [...board.globalFilters, ...board.crossFilters].map((f) => ({ ...f }))
  board.draft.layout.bookmarks.push({
    id: `b${Date.now().toString(36)}`,
    name,
    filters
  })
  bookmarkName.value = ''
  bookmarkMenuOpen.value = false
  board.markDirty()
  ui.toast(t('board.bookmarkSaved'), 'success', name)
}

function applyBookmark(item: BoardBookmark): void {
  board.applyBookmark(item.filters)
  bookmarkMenuOpen.value = false
}

function removeBookmark(id: string): void {
  if (!board.draft?.layout.bookmarks) return
  board.draft.layout.bookmarks = board.draft.layout.bookmarks.filter((b) => b.id !== id)
  board.markDirty()
}

/* ---------------- 一键生成看板（列表态入口：选数据源自动建板） ---------------- */

const generateOpen = ref(false)
const generating = ref(false)
const generateSourceId = ref('')
const generateName = ref('')
const generateSources = ref<Array<{ id: string; name: string; type: string }>>([])

async function openGenerate(): Promise<void> {
  generateSourceId.value = ''
  generateName.value = ''
  generateOpen.value = true
  if (!generateSources.value.length) {
    try {
      generateSources.value = await api.datasource.list()
    } catch {
      generateSources.value = []
    }
  }
}

async function runGenerate(): Promise<void> {
  const name = generateName.value.trim() || t('board.generateDefaultName')
  if (!generateSourceId.value) {
    ui.toast(t('board.generatePickSource'), 'neutral')
    return
  }
  generating.value = true
  try {
    const layout = await api.dashboard.generate(generateSourceId.value)
    const created = await api.dashboard.create({ name, layout, refreshSec: 0 })
    generateOpen.value = false
    await board.refresh()
    openBoard(created.id)
    ui.toast(t('board.generateDone'), 'success', name)
  } catch (error) {
    ui.toast(t('board.generateTitle'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    generating.value = false
  }
}

/* ---------------- 看板问数（AI 依据数据卡当前结果回答） ---------------- */

const askOpen = ref(false)
const askQuestion = ref('')
const asking = ref(false)
const askAnswer = ref('')
const askCards = ref(0)

function openAsk(): void {
  askQuestion.value = ''
  askAnswer.value = ''
  askCards.value = 0
  askOpen.value = true
}

async function runAsk(): Promise<void> {
  if (!board.draft) return
  const q = askQuestion.value.trim()
  if (!q) {
    ui.toast(t('board.askEmpty'), 'neutral')
    return
  }
  asking.value = true
  askAnswer.value = ''
  try {
    const r = await api.dashboard.ask(board.draft.id, q)
    askAnswer.value = r.answer
    askCards.value = r.usedCards
  } catch (error) {
    ui.toast(t('board.askTitle'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    asking.value = false
  }
}

/* ---------------- AI 搭板（对话式搭建：AI 出变更方案，预览后应用到 draft） ---------------- */

const aiOpen = ref(false)
const aiBusy = ref(false)
const aiInput = ref('')
/** 对话历史（渲染层维护，随请求带给主进程让 AI 有上下文） */
const aiHistory = ref<Array<{ role: 'user' | 'assistant'; content: string }>>([])
/** 最近一轮的变更方案（应用前可预览；应用成功后清空） */
const aiPlan = ref<BoardAiPlanResult | null>(null)

function openBoardAi(): void {
  aiInput.value = ''
  aiPlan.value = null
  aiHistory.value = []
  aiOpen.value = true
}

/** 变更对象卡片的定位标题（update 改名时 matchTitle 优先） */
function changeTargetTitle(c: BoardAiChange): string {
  return c.matchTitle ?? c.title
}

/** 变更的一行式摘要（预览列表展示） */
function changeSummary(c: BoardAiChange): string {
  const typeLabel: Record<string, string> = {
    kpi: t('board.aiTypeKpi'),
    chart: t('board.aiTypeChart'),
    table: t('board.aiTypeTable'),
    progress: t('board.aiTypeProgress'),
    kpiGrid: t('board.aiTypeKpiGrid')
  }
  if (c.op === 'remove') return t('board.aiChangeRemove', { title: changeTargetTitle(c) })
  const w = c.widget
  const kind = w ? (typeLabel[w.type] ?? w.type) : ''
  if (c.op === 'update') return t('board.aiChangeUpdate', { title: changeTargetTitle(c), kind })
  return t('board.aiChangeAdd', { kind, title: c.title })
}

/** 组装请求：draft + 数据源候选（已绑源优先，补齐其余） */
function buildAiReq(message: string) {
  const draft = board.draft!
  const sources: Array<{ id: string; name: string }> = []
  // 已绑数据源优先入列（列型分析对得上现有卡的绑定）
  for (const w of draft.layout.widgets) {
    if (w.query.kind === 'datasource' && w.query.dataSourceId && !sources.some((s) => s.id === w.query.dataSourceId)) {
      const meta = generateSources.value.find((s) => s.id === w.query.dataSourceId)
      sources.push({ id: w.query.dataSourceId, name: meta?.name ?? w.query.dataSourceId })
    }
  }
  for (const s of generateSources.value) {
    if (!sources.some((x) => x.id === s.id)) sources.push({ id: s.id, name: s.name })
  }
  return {
    boardId: draft.id,
    layout: JSON.parse(JSON.stringify(draft.layout)) as unknown,
    sources: sources.slice(0, 10),
    message,
    history: aiHistory.value.slice(-8)
  }
}

async function runBoardAi(): Promise<void> {
  if (!board.draft) return
  const message = aiInput.value.trim()
  if (!message) {
    ui.toast(t('board.aiEmptyInput'), 'neutral')
    return
  }
  // 数据源清单还没拉过就先拉（列表态入口拉过则复用）
  if (!generateSources.value.length) {
    try {
      generateSources.value = await api.datasource.list()
    } catch {
      generateSources.value = []
    }
  }
  aiBusy.value = true
  try {
    const r = await api.dashboard.aiPlan(buildAiReq(message))
    aiPlan.value = r
    aiHistory.value.push({ role: 'user', content: message }, { role: 'assistant', content: r.reply })
    aiInput.value = ''
  } catch (error) {
    ui.toast(t('board.aiTitle'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    aiBusy.value = false
  }
}

/** 应用变更方案到 draft：add push / update 按 id 替换（保 grid）/ remove 按 id 过滤 */
function applyAiPlan(): void {
  const plan = aiPlan.value
  if (!board.draft || !plan) return
  let applied = 0
  for (const c of plan.changes) {
    if (c.op === 'remove') {
      const target = board.draft.layout.widgets.find((w) => w.title === c.title)
      if (target) {
        board.removeWidget(target.id)
        applied += 1
      }
      continue
    }
    if (!c.widget) continue
    if (c.op === 'add') {
      // grid 沿用主进程排好的（现有内容下方新行），push 即可
      board.addWidget(JSON.parse(JSON.stringify(c.widget)))
      applied += 1
    } else {
      const idx = board.draft.layout.widgets.findIndex((w) => w.title === changeTargetTitle(c))
      if (idx >= 0) {
        const prev = board.draft.layout.widgets[idx]
        board.draft.layout.widgets[idx] = {
          ...JSON.parse(JSON.stringify(c.widget)),
          id: prev.id,
          grid: prev.grid
        }
        board.markDirty()
        applied += 1
      }
    }
  }
  aiPlan.value = null
  ui.toast(t('board.aiApplied', { n: applied }), applied ? 'success' : 'neutral')
}

/** 跳过本轮方案（继续对话） */
function dismissAiPlan(): void {
  aiPlan.value = null
}


const snapshotOpen = ref(false)
const snapshotTesting = ref(false)

const snapshotDraft = computed(() => board.draft?.layout.snapshot ?? {})

function patchSnapshot(part: Partial<BoardSnapshot>): void {
  if (!board.draft) return
  if (!board.draft.layout.snapshot) board.draft.layout.snapshot = {}
  Object.assign(board.draft.layout.snapshot, part)
  board.markDirty()
}

/** 立即按落库配置推一次飞书（先测通再启用；测试前需保存看板） */
async function testSnapshot(): Promise<void> {
  if (!board.draft) return
  snapshotTesting.value = true
  try {
    const r = await api.dashboard.snapshotTest(board.draft.id)
    ui.toast(r.message, r.ok ? 'success' : 'danger')
  } catch (error) {
    ui.toast(t('board.snapshotTitle'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    snapshotTesting.value = false
  }
}
</script>

<template>
  <div class="flex h-full flex-col overflow-hidden">
    <ContextBar />

    <!-- 列表态 -->
    <div v-if="!board.draft" class="flex min-h-0 flex-1 flex-col overflow-y-auto p-4">
      <div class="mb-3 flex items-center gap-2">
        <UiInput
          ref="nameInput"
          v-model="newName"
          class="max-w-64"
          :placeholder="t('board.namePlaceholder')"
          @keyup.enter="createBoard"
        />
        <UiButton variant="primary" :loading="creating" @click="createBoard">
          {{ t('board.create') }}
        </UiButton>
        <UiButton variant="secondary" @click="openGenerate">
          <div class="flex items-center gap-1">
            <UiIcon name="sparkles" :size="13" /> <span>{{ t('board.generateTitle') }}</span> 
          </div> 
        </UiButton>
      </div>
      <UiLoading v-if="board.loading && !board.boards.length" class="mt-8" />
      <UiEmpty v-else-if="!board.boards.length" :title="t('board.empty')" :description="t('board.emptyHint')" />
      <div v-else class="grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] gap-3">
        <div v-for="item in board.boards" :key="item.id"
          class="board-card cursor-pointer panel-surface p-3 transition-colors hover:border-[var(--border-strong)]"
          @click="openBoard(item.id)">
          <!-- 标题行：看板图标徽章 + 名称 + 删除 -->
          <div class="flex items-start gap-2">
            <div class="board-card-icon flex-none" :title="t('board.title')">
              <UiIcon name="th-large" :size="15" />
            </div>
            <div class="min-w-0 flex-1 pt-0.5">
              <div class="truncate text-sm font-semibold leading-5" style="color: var(--text-primary)">{{ item.name }}</div>
            </div>
            <UiIconButton icon="trash" size="sm" :title="t('board.delete')" @click.stop="removeTarget = { id: item.id, name: item.name }" />
          </div>

          <!-- 类型统计 chips：只列数据卡类型（kpi/chart/table/progress/kpiGrid），有工作流卡再补一枚 -->
          <div class="mt-2 flex flex-wrap items-center gap-1">
            <template v-if="boardMeta(item).widgets.length">
              <span
                v-for="(n, wt) in boardMeta(item).typeCount"
                :key="wt"
                class="board-chip"
                :title="t(`board.${wt === 'kpiGrid' ? 'typeKpiGrid' : `type${String(wt)[0].toUpperCase()}${String(wt).slice(1)}`}`)"
              >
                <UiIcon
                  :name="(wt === 'chart' ? 'chart-line' : wt === 'table' ? 'list' : wt === 'kpi' ? 'gauge' : wt === 'progress' ? 'wave-pulse' : wt === 'kpiGrid' ? 'grid-2' : 'th-large') as never"
                  :size="11"
                />
                {{ n }}
              </span>
              <span v-if="boardMeta(item).workflowCount" class="board-chip" :title="t('board.queryWorkflow')">
                <UiIcon name="sitemap" :size="11" /> {{ t('board.queryWorkflow') }} {{ boardMeta(item).workflowCount }}
              </span>
            </template>
            <span v-else class="text-[11px]" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.emptyCardHint') }}</span>
          </div>

          <!-- 元信息行：数据源（图标+名，最多 3 个）+ 更新时间 -->
          <div class="board-meta mt-2">
            <template v-if="boardMeta(item).sources.length">
              <span
                v-for="(s, i) in boardMeta(item).sources"
                :key="s.id"
                class="board-meta-item"
                :title="`${t('board.queryDatasource')}：${s.name}${dsTypeText(s.id) ? `（${dsTypeText(s.id)}）` : ''}`"
              >
                <UiIcon :name="dsTypeIcon(s.id) as never" :size="12" />
                <span class="board-meta-text">{{ s.name }}</span>
                <span v-if="i < boardMeta(item).sources.length - 1" class="board-meta-sep">·</span>
              </span>
            </template>
            <span class="board-meta-item board-meta-right">
              <UiIcon name="clock" :size="12" />
              <span :title="`${t('board.refreshedAt', { time: new Date(item.updatedAt).toLocaleString() })}`">{{ updatedText(item.updatedAt) }}</span>
            </span>
          </div>
        </div>
      </div>
    </div>

    <!-- 展示 / 编辑态 -->
    <template v-else>
      <div class="flex flex-none items-center gap-2 px-3 py-2">
        <UiIconButton icon="chevron-left" :title="t('board.back')" @click="exitBoard" />
        <UiInput
          :model-value="board.draft.name"
          class="max-w-56"
          @update:model-value="(v: string) => { if (board.draft) { board.draft.name = v; board.markDirty() } }"
        />
        <span v-if="board.dirty" class="text-xs" style="color: var(--state-warning)">● {{ t('board.unsavedTip') }}</span>
        <div class="flex-1"></div>
        <div class="flex items-center gap-1">
          <UiSelect
            :model-value="String(board.draft.refreshSec)"
            class="w-28"
            :options="[
              { label: '0s', value: '0' },
              { label: '30s', value: '30' },
              { label: '60s', value: '60' },
              { label: '300s', value: '300' }
            ]"
            @update:model-value="(v: string | number) => board.patchMeta(board.draft!.id, { refreshSec: Number(v) || 0 })"
          />
          <UiIconButton icon="palette" :title="t('board.boardStyle')" @click="boardStyleOpen = true" />
          <UiIconButton v-if="editing" icon="clipboard" :title="t('board.pasteConfig')" @click="pasteWidgetConfig" />
          <UiIconButton icon="sparkles" :title="t('board.aiTitle')" @click="openBoardAi" />
          <UiIconButton icon="bell" :title="t('board.alertTitle')" @click="alertsOpen = true" />
          <UiIconButton icon="comment" :title="t('board.askTitle')" @click="openAsk" />
          <UiIconButton icon="send" :title="t('board.snapshotTitle')" @click="snapshotOpen = true" />
          <UiIconButton icon="refresh" :title="t('board.refresh')" @click="refreshKey += 1" />
          <UiButton v-if="editing && board.dirty" variant="primary" size="sm" :loading="saving" @click="saveBoard">
            {{ t('board.save') }}
          </UiButton>
          <UiButton size="sm" @click="editing = !editing">
            {{ editing ? t('board.editDone') : t('board.edit') }}
          </UiButton>
        </div>
      </div>

      <!-- 全局筛选器栏：维度下拉 + 值选择（作用于全部数据卡）；有交叉筛选时显示清除按钮 -->
      <div
        v-if="filterColumns.length"
        class="flex flex-none flex-wrap items-center gap-2 border-b px-3 py-1.5"
        style="border-color: var(--border-default)"
      >
        <span class="text-[11px] font-500" style="color: var(--text-tertiary, var(--text-secondary))">
          <UiIcon name="sliders-h" :size="12" /> {{ t('board.filters') }}
        </span>
        <template v-for="col in filterColumns" :key="col.key">
          <UiSelect
            class="w-36"
            :model-value="board.globalFilters.find((f) => f.key === col.key)?.value ?? ''"
            :options="[{ label: `${col.key}：${t('board.filterAll')}`, value: '' }, ...(filterValues[col.key] ?? []).map((v) => ({ label: v, value: v }))]"
            :placeholder="col.key"
            @update:model-value="
              (v: string | number) => {
                board.setGlobalFilter(col.key, String(v))
                void loadFilterValues(col.key)
              }
            "
          />
        </template>
        <UiIconButton
          v-if="board.globalFilters.length || board.crossFilters.length"
          icon="times"
          size="sm"
          :title="t('board.filterClearAll')"
          @click="board.clearAllFilters()"
        />
        <span v-if="board.crossFilters.length" class="text-[11px]" style="color: var(--text-secondary)">
          {{ t('board.crossFilterActive', { n: board.crossFilters.length }) }}
        </span>
        <!-- 书签：保存当前筛选组合 / 一键切换（随看板落库） -->
        <div class="relative">
          <UiIconButton icon="bookmark" size="sm" :title="t('board.bookmarkTitle')" @click="bookmarkMenuOpen = !bookmarkMenuOpen" />
          <div
            v-if="bookmarkMenuOpen"
            class="absolute right-0 top-8 z-30 flex w-64 flex-col gap-1 rounded-lg border p-2 shadow-lg"
            style="background: var(--surface-panel); border-color: var(--border-default); box-shadow: var(--shadow-float)"
          >
            <div class="flex items-center gap-1">
              <UiInput v-model="bookmarkName" class="min-w-0 flex-1" :placeholder="t('board.bookmarkName')" @keyup.enter="saveBookmark" />
              <UiButton size="sm" variant="primary" :disabled="!board.globalFilters.length && !board.crossFilters.length" @click="saveBookmark">
                {{ t('board.bookmarkSave') }}
              </UiButton>
            </div>
            <div v-if="!bookmarks.length" class="px-1 py-1 text-[11px]" style="color: var(--text-tertiary, var(--text-secondary))">
              {{ t('board.bookmarkEmpty') }}
            </div>
            <div v-for="item in bookmarks" :key="item.id" class="flex items-center gap-1">
              <button
                class="min-w-0 flex-1 truncate rounded px-2 py-1.5 text-left text-xs transition-colors"
                style="color: var(--text-primary)"
                :title="t('board.bookmarkApply', { n: item.filters.length })"
                @click="applyBookmark(item)"
              >
                <UiIcon name="bookmark" :size="11" /> {{ item.name }}
              </button>
              <UiIconButton icon="trash" size="sm" :title="t('board.bookmarkRemove')" @click="removeBookmark(item.id)" />
            </div>
          </div>
        </div>
      </div>

      <!-- 画布行：左侧画布 + 右侧卡片配置侧边栏（侧边栏仅编辑态且有选中卡片时出现） -->
      <div class="flex min-h-0 flex-1">
        <div class="min-h-0 flex-1 overflow-y-auto p-3" :class="exportingWidgetId ? 'board-capturing' : ''" :style="boardBgStyle" data-testid="board-canvas">
          <!-- 编辑态：添加卡片工具条 -->
          <div v-if="editing" class="mb-2 flex items-center gap-2">
            <span class="text-xs" style="color: var(--text-secondary)">{{ t('board.addWidget') }}:</span>
            <UiButton v-for="opt in addOptions" :key="opt.value" size="sm" variant="secondary" @click="addWidget(opt.value as BoardWidget['type'])">
              + {{ opt.label }}
            </UiButton>
          </div>

          <GridLayout
            v-model:layout="gridLayout"
            :col-num="12"
            :row-height="36"
            :margin="gridMargin"
            :is-draggable="editing"
            :is-resizable="editing"
            :vertical-compact="true"
            :use-css-transforms="true"
            @layout-updated="onLayoutChange"
          >
            <GridItem
              v-for="w in draftWidgets"
              :key="w.id"
              :x="w.grid.x"
              :y="w.grid.y"
              :w="w.grid.w"
              :h="w.grid.h"
              :i="w.id"
              :min-w="2"
              :min-h="2"
              drag-allow-from=".board-drag-handle"
              drag-ignore-from=".no-drag"
              @resize="onItemResize"
            >
              <div class="board-drag-handle h-full w-full" :data-widget-id="w.id">
                <WidgetCard
                  :widget="w"
                  :refresh-key="refreshKey"
                  :editing="editing"
                  :exporting="exportingWidgetId === w.id"
                  @config="configWidget = w"
                  @duplicate="board.duplicateWidget(w.id)"
                  @remove="board.removeWidget(w.id)"
                  @copy-config="copyWidgetConfig(w)"
                  @export-image="exportWidgetImage(w)"
                />
              </div>
            </GridItem>
          </GridLayout>

          <div v-if="!draftWidgets.length" class="flex h-64 items-center justify-center">
            <UiEmpty :title="t('board.addWidget')" :description="editing ? t('board.emptyHint') : t('board.edit')" />
          </div>
        </div>

        <!-- 卡片配置侧边栏：贴画布右缘，头部带当前卡片名，内容为 4 Tab 配置抽屉 -->
        <aside
          v-if="editing && configWidget"
          class="flex w-88 flex-none flex-col overflow-hidden"
          style="background: var(--surface-panel); border-left: 1px solid var(--border-default)"
          data-testid="widget-config-sidebar"
        >
          <div class="flex flex-none items-center justify-between border-b py-2 pl-3 pr-2" style="border-color: var(--border-default)">
            <div class="flex min-w-0 flex-col gap-0.5">
              <span class="text-[11px] font-500 leading-none" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.configWidget') }}</span>
              <span class="truncate text-sm font-600 leading-tight" style="color: var(--text-primary)">{{ configWidget.title || t('board.untitledWidget') }}</span>
            </div>
            <UiIconButton icon="times" size="sm" :title="t('common.close')" @click="configWidget = null" />
          </div>
          <div class="min-h-0 flex-1">
            <WidgetConfigDrawer v-if="configWidget" :widget="configWidget" @change="board.markDirty" />
          </div>
        </aside>
      </div>

      <!-- 板级样式弹窗（P4：板底色 / 默认卡片外观 / 默认调色板） -->
      <UiDialog :open="boardStyleOpen" :title="t('board.boardStyle')" :width="480" @close="boardStyleOpen = false">
        <div v-if="board.draft" class="flex flex-col gap-3">
          <UiField :label="t('board.cfgBoardBg')">
            <UiColorPicker
              :model-value="boardDefaults.background ?? ''"
              @update:model-value="(v: string) => patchDefaults({ background: v || undefined })"
            />
          </UiField>
          <UiField :label="t('board.cfgBoardBgOpacity')" :hint="t('board.cfgBoardBgOpacityHint')">
            <UiSlider
              :model-value="boardBgOpacityPct"
              :disabled="boardBgOpacityDisabled"
              data-testid="board-bg-opacity"
              @update:model-value="patchBoardBgOpacity"
            />
          </UiField>
          <UiField :label="t('board.cfgDefaultPalette')">
            <UiSelect
              :model-value="boardDefaults.palette ?? 'theme'"
              :options="paletteOptions"
              @update:model-value="(v: string) => patchDefaults({ palette: v as NonNullable<Dashboard['layout']['defaults']>['palette'] })"
            />
          </UiField>

          <div class="h-px" style="background: var(--border-default)"></div>

          <!-- 样式预设：一次套用外观 + 调色板 + 板底色 + 密度（Tableau 工作簿主题的等价物） -->
          <div class="text-[11px] font-600" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.secPreset') }}</div>
          <div class="flex flex-wrap gap-1.5">
            <UiButton v-for="p in STYLE_PRESETS" :key="p.id" size="sm" variant="secondary" @click="applyStylePreset(p)">
              {{ t(`board.preset_${p.id}`) }}
            </UiButton>
          </div>

          <div class="h-px" style="background: var(--border-default)"></div>
          <div class="text-[11px] font-600" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.secDefaultAppearance') }}</div>

          <!-- 默认外观：与卡片「样式」Tab 共用同一套表单（compact 隐去副标题/图标等内容型字段） -->
          <WidgetAppearanceForm :value="boardDefaults.appearance ?? {}" compact @patch="patchDefaultAppearance" />

          <UiField :label="t('board.cfgDensity')">
            <UiSegmented
              block
              :model-value="boardDefaults.density ?? 'normal'"
              :items="[
                { label: t('board.densityCompact'), value: 'compact' },
                { label: t('board.densityNormal'), value: 'normal' },
                { label: t('board.densityRelaxed'), value: 'relaxed' }
              ]"
              size="sm"
              @update:model-value="(v: string) => patchDefaults({ density: v as NonNullable<Dashboard['layout']['defaults']>['density'] })"
            />
          </UiField>
          <div class="text-[11px]" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.defaultsHint') }}</div>
        </div>
      </UiDialog>

      <!-- 数据告警弹窗：规则列表（绑卡片/名称/阈值/间隔/webhook/开关/测试/删除） -->
      <UiDialog :open="alertsOpen" :title="t('board.alertTitle')" :width="640" @close="alertsOpen = false">
        <div class="flex flex-col gap-3">
          <div class="text-[11px]" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.alertHint') }}</div>
          <UiEmpty v-if="!alerts.length" :title="t('board.alertEmpty')" :description="t('board.alertEmptyHint')" />
          <div v-for="alert in alerts" :key="alert.id" class="flex flex-col gap-2 panel-surface p-3">
            <div class="flex items-center gap-2">
              <UiInput
                :model-value="alert.name"
                class="max-w-44"
                :placeholder="t('board.alertName')"
                @update:model-value="(v: string) => patchAlert(alert.id, { name: v })"
              />
              <div class="flex-1"></div>
              <UiToggle
                :model-value="alert.enabled !== false"
                :label="t('board.alertEnabled')"
                show-label
                @update:model-value="(v: boolean) => patchAlert(alert.id, { enabled: v })"
              />
              <UiIconButton icon="trash" size="sm" :title="t('board.alertRemove')" @click="removeAlert(alert.id)" />
            </div>
            <div class="grid grid-cols-2 gap-2">
              <UiField :label="t('board.alertWidget')">
                <UiSelect
                  :model-value="alert.widgetId"
                  :options="alertableWidgets.map((w) => ({ label: w.title || t('board.untitledWidget'), value: w.id }))"
                  @update:model-value="(v: string | number) => patchAlert(alert.id, { widgetId: String(v) })"
                />
              </UiField>
              <UiField :label="t('board.alertInterval')">
                <UiSelect
                  :model-value="String(alert.intervalSec ?? 300)"
                  :options="intervalOptions.map((o) => ({ label: o.label, value: String(o.value) }))"
                  @update:model-value="(v: string | number) => patchAlert(alert.id, { intervalSec: Number(v) || 300 })"
                />
              </UiField>
            </div>
            <div class="grid grid-cols-2 gap-2">
              <UiField :label="t('board.alertMax')">
                <UiInput
                  :model-value="alert.max === undefined ? '' : String(alert.max)"
                  type="number"
                  :placeholder="t('board.alertThresholdEmpty')"
                  @update:model-value="(v: string) => patchAlert(alert.id, { max: v === '' ? undefined : Number(v) })"
                />
              </UiField>
              <UiField :label="t('board.alertMin')">
                <UiInput
                  :model-value="alert.min === undefined ? '' : String(alert.min)"
                  type="number"
                  :placeholder="t('board.alertThresholdEmpty')"
                  @update:model-value="(v: string) => patchAlert(alert.id, { min: v === '' ? undefined : Number(v) })"
                />
              </UiField>
            </div>
            <UiField :label="t('board.alertWebhook')">
              <UiInput
                :model-value="alert.webhookUrl ?? ''"
                :placeholder="t('board.alertWebhookPlaceholder')"
                @update:model-value="(v: string) => patchAlert(alert.id, { webhookUrl: v || undefined })"
              />
            </UiField>
            <UiField :label="t('feishu.pushLabel')">
              <FeishuTargetList
                :model-value="alert.targets ?? []"
                :app-ready="feishuAppReady"
                @update:model-value="(v: ReportPushTarget[]) => patchAlert(alert.id, { targets: v })"
              />
            </UiField>
            <div class="flex items-center gap-2">
              <UiButton size="sm" variant="secondary" :loading="testingAlertId === alert.id" @click="testAlert(alert)">
                <UiIcon name="exclamation-triangle" :size="12" /> {{ t('board.alertTest') }}
              </UiButton>
              <span class="text-[11px]" style="color: var(--text-tertiary, var(--text-secondary))">
                {{ t('board.alertBound', { widget: widgetTitleOf(alert.widgetId) }) }}
              </span>
            </div>
          </div>
          <UiButton variant="primary" size="sm" :disabled="!alertableWidgets.length" @click="addAlert">
            + {{ t('board.alertAdd') }}
          </UiButton>
          <div v-if="!alertableWidgets.length" class="text-[11px]" style="color: var(--state-warning)">
            {{ t('board.alertNoWidget') }}
          </div>
        </div>
      </UiDialog>

      <!-- 看板问数：AI 依据各数据卡当前结果回答提问 -->
      <UiDialog :open="askOpen" :title="t('board.askTitle')" :width="560" @close="askOpen = false">
        <div class="flex flex-col gap-3">
          <div class="text-[11px]" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.askHint') }}</div>
          <UiInput
            v-model="askQuestion"
            :placeholder="t('board.askPlaceholder')"
            @keyup.enter="runAsk"
          />
          <UiButton variant="primary" size="sm" :loading="asking" @click="runAsk">
            {{ t('board.askGo') }}
          </UiButton>
          <div v-if="askAnswer" class="ask-prose rounded border p-3" style="border-color: var(--border-default); background: var(--surface-chip)" v-html="renderMarkdown(askAnswer)"></div>
          <div v-if="askAnswer && askCards" class="text-[11px]" style="color: var(--text-tertiary, var(--text-secondary))">
            {{ t('board.askUsedCards', { n: askCards }) }}
          </div>
        </div>
      </UiDialog>

      <!-- 定时快照推送：cron 到点把数据卡摘要推飞书群 -->
      <UiDialog :open="snapshotOpen" :title="t('board.snapshotTitle')" :width="520" @close="snapshotOpen = false">
        <div v-if="board.draft" class="flex flex-col gap-3">
          <div class="text-[11px]" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.snapshotHint') }}</div>
          <UiField :label="t('board.snapshotWebhook')">
            <UiInput
              :model-value="snapshotDraft.webhookUrl ?? ''"
              :placeholder="'https://open.feishu.cn/open-apis/bot/v2/hook/…'"
              @update:model-value="(v: string) => patchSnapshot({ webhookUrl: v || undefined })"
            />
          </UiField>
          <UiField :label="t('feishu.pushLabel')">
            <FeishuTargetList
              :model-value="snapshotDraft.targets ?? []"
              :app-ready="feishuAppReady"
              @update:model-value="(v: ReportPushTarget[]) => patchSnapshot({ targets: v })"
            />
          </UiField>
          <UiField :label="t('board.snapshotCron')">
            <UiInput
              :model-value="snapshotDraft.cronExpr ?? ''"
              :placeholder="'0 9 * * *'"
              @update:model-value="(v: string) => patchSnapshot({ cronExpr: v || undefined })"
            />
          </UiField>
          <div class="text-[11px]" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.snapshotCronHint') }}</div>
          <UiToggle
            :model-value="snapshotDraft.enabled === true"
            :label="t('board.snapshotEnabled')"
            show-label
            @update:model-value="(v: boolean) => patchSnapshot({ enabled: v })"
          />
          <div class="flex items-center gap-2">
            <UiButton size="sm" variant="secondary" :loading="snapshotTesting" @click="testSnapshot">
              {{ t('board.snapshotTest') }}
            </UiButton>
            <span class="text-[11px]" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.snapshotTestHint') }}</span>
          </div>
        </div>
      </UiDialog>
    </template>

      <!-- AI 搭板：对话式搭建（AI 出变更方案 → 预览 → 应用到 draft） -->
      <UiDialog :open="aiOpen" :title="t('board.aiTitle')" :width="620" @close="aiOpen = false">
        <div class="flex flex-col gap-3">
          <div class="text-[11px]" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.aiHint') }}</div>

          <!-- 对话历史 -->
          <div v-if="aiHistory.length" class="ai-log flex max-h-52 flex-col gap-2 overflow-y-auto rounded border p-3" style="border-color: var(--border-default); background: var(--surface-chip)">
            <template v-for="(m, i) in aiHistory" :key="i">
              <div v-if="m.role === 'user'" class="text-xs" style="color: var(--text-secondary)">
                <span style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.aiYou') }}</span> {{ m.content }}
              </div>
              <div v-else class="text-xs" style="color: var(--text-secondary)">
                <UiIcon name="sparkles" class="mr-1 inline align-[-1px]" style="color: var(--surface-inverse)" /> {{ m.content }}
              </div>
            </template>
          </div>

          <!-- 输入行 -->
          <div class="flex items-center gap-2">
            <UiInput
              v-model="aiInput"
              class="flex-1"
              :placeholder="t('board.aiPlaceholder')"
              :disabled="aiBusy"
              @keyup.enter="runBoardAi"
            />
            <UiButton variant="primary" size="sm" :loading="aiBusy" @click="runBoardAi">
              {{ t('board.aiGo') }}
            </UiButton>
          </div>

          <!-- 变更方案预览（应用 / 跳过） -->
          <div v-if="aiPlan" class="flex flex-col gap-2 rounded border p-3" style="border-color: var(--border-default); background: var(--surface-panel)">
            <div class="text-xs font-600">{{ t('board.aiPlanTitle') }}</div>
            <div v-for="(c, i) in aiPlan.changes" :key="i" class="flex items-start gap-2 text-xs" style="color: var(--text-secondary)">
              <span
                class="mt-[1px] flex-none rounded px-1.5 py-0.5 text-[10px] font-600"
                :style="{ background: c.op === 'add' ? 'color-mix(in srgb, var(--state-success) 15%, transparent)' : c.op === 'remove' ? 'color-mix(in srgb, var(--state-danger) 15%, transparent)' : 'color-mix(in srgb, var(--state-warning) 15%, transparent)', color: c.op === 'add' ? 'var(--state-success)' : c.op === 'remove' ? 'var(--state-danger)' : 'var(--state-warning)' }"
              >{{ c.op === 'add' ? t('board.aiOpAdd') : c.op === 'remove' ? t('board.aiOpRemove') : t('board.aiOpUpdate') }}</span>
              <span class="min-w-0 flex-1">
                {{ changeSummary(c) }}
                <span v-if="c.reason" class="block text-[11px]" style="color: var(--text-tertiary, var(--text-secondary))">{{ c.reason }}</span>
              </span>
            </div>
            <div v-if="!aiPlan.changes.length" class="text-xs" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.aiNoChanges') }}</div>
            <div v-if="aiPlan.changes.length" class="flex items-center gap-2">
              <UiButton variant="primary" size="sm" @click="applyAiPlan">{{ t('board.aiApply') }}</UiButton>
              <UiButton size="sm" variant="secondary" @click="dismissAiPlan">{{ t('board.aiDismiss') }}</UiButton>
            </div>
          </div>
        </div>
      </UiDialog>

      <!-- 一键生成看板：选数据源自动建板（AI 配置了用 AI 方案，否则启发式布局） -->
      <UiDialog :open="generateOpen" :title="t('board.generateTitle')" :width="480" @close="generateOpen = false">
        <div class="flex flex-col gap-3">
          <div class="text-[11px]" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.generateHint') }}</div>
          <UiField :label="t('board.generateSource')">
            <UiSelect
              v-model="generateSourceId"
              :options="generateSources.map((s) => ({ label: `${s.name}（${s.type}）`, value: s.id }))"
              :placeholder="t('board.cfgFieldHint')"
            />
          </UiField>
          <UiField :label="t('board.generateBoardName')">
            <UiInput v-model="generateName" :placeholder="t('board.generateDefaultName')" @keyup.enter="runGenerate" />
          </UiField>
          <UiButton variant="primary" :loading="generating" @click="runGenerate">
            {{ t('board.generateGo') }}
          </UiButton>
        </div>
      </UiDialog>

    <ConfirmDialog
      :open="Boolean(removeTarget)"
      :title="t('board.delete')"
      :description="t('board.deleteConfirm', { name: removeTarget?.name ?? '' })"
      :danger="true"
      @confirm="confirmRemove"
      @cancel="removeTarget = null"
    />
  </div>
</template>

<style>
/* 列表态列表卡（board-card）：图标徽章 / 类型 chip / 元信息行 */
.board-card-icon {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border-radius: var(--r-sm, 8px);
  background: color-mix(in srgb, var(--surface-inverse) 10%, transparent);
  color: var(--text-secondary);
}
.board-chip {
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
.board-meta {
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
.board-meta-item {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  max-width: 100%;
}
.board-meta-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.board-meta-sep {
  margin-left: 8px;
  opacity: 0.6;
}
.board-meta-right {
  margin-left: auto;
}
.board-meta-right span:last-child {
  white-space: nowrap;
}
/* grid-layout-plus 内部类（vgl-*）：编辑态给卡片虚线描边 + 拖拽手柄光标 */
.vgl-item--placeholder {
  background: var(--surface-inverse) !important;
  opacity: 0.15;
  border-radius: 8px;
}
.board-drag-handle {
  cursor: default;
}
.vgl-item:not(.vgl-item--placeholder) .board-drag-handle {
  cursor: grab;
}
.vgl-item--resizing .board-drag-handle,
.vgl-item--dragging .board-drag-handle {
  cursor: grabbing;
}
.vgl-item__resizer {
  z-index: 20;
}
/* 导出卡片图片时收起缩放柄（它压在卡片右下角，会被一并截进图） */
.board-capturing .vgl-item__resizer {
  display: none;
}
/* 问数回答（renderMarkdown 产物）：AI 平铺排版的最小化复刻 */
.ask-prose {
  font-size: 13px;
  line-height: 1.6;
  color: var(--text-primary);
}
.ask-prose p {
  margin: 0 0 6px;
}
.ask-prose pre {
  margin: 6px 0;
  padding: 8px;
  border-radius: 6px;
  background: var(--surface-inverse);
  opacity: 0.92;
  overflow-x: auto;
}
.ask-prose code {
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 12px;
}
</style>
