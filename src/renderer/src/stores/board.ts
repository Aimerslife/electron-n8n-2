/**
 * M8 数据看板 store：看板列表 + 当前看板的编辑缓冲。
 *
 * 编辑交互（拖拽/改配置）都发生在本地的 draft 上，点保存才走 IPC 落库 ——
 * 与工作流编辑器的「草稿→保存」节奏一致，拖拽过程不产生写库流量。
 */
import { defineStore } from 'pinia'
import { ref } from 'vue'
import type { BoardWidget, Dashboard, WidgetStyle, WidgetType } from '@shared/types'
import { api } from '@/lib/api'

const DEFAULT_STYLE: WidgetStyle = {}

/** 新卡片的默认配置：含默认尺寸，配置器与 AI 生成共用这份出厂设置 */
export function makeWidget(type: WidgetType, index: number): BoardWidget {
  const sizes: Record<WidgetType, BoardWidget['grid']> = {
    kpi: { x: 0, y: 0, w: 3, h: 2 },
    chart: { x: 0, y: 0, w: 6, h: 5 },
    table: { x: 0, y: 0, w: 6, h: 5 },
    text: { x: 0, y: 0, w: 6, h: 3 },
    image: { x: 0, y: 0, w: 4, h: 4 },
    progress: { x: 0, y: 0, w: 3, h: 3 },
    kpiGrid: { x: 0, y: 0, w: 6, h: 2 },
    iframe: { x: 0, y: 0, w: 8, h: 6 }
  }
  const grid = sizes[type]
  const widget: BoardWidget = {
    id: `w${Date.now().toString(36)}${index}`,
    type,
    title: '',
    grid,
    query: { kind: 'datasource', dataSourceId: '', maxRows: 0 },
    bind: { agg: 'sum' },
    style: { ...DEFAULT_STYLE }
  }
  // 叙事卡的默认形态：文本卡预置占位文案；kpiGrid 预置两个空项
  if (type === 'kpiGrid') widget.items = [{ label: '指标 A', unit: '' }, { label: '指标 B', unit: '' }]
  return widget
}

export const useBoardStore = defineStore('board', () => {
  /** 看板列表（列表态用，含完整 layout 便于快速计数） */
  const boards = ref<Dashboard[]>([])
  const loading = ref(false)

  /**
   * 当前打开看板的编辑缓冲：null = 未进入看板。
   * 必须用深响应 ref：addWidget/removeWidget/applyLayout 都只做深层原地变更
   * （widgets.push / grid 回写），shallowRef 对深层变更不触发，会导致
   * BoardView 的 draftWidgets/gridLayout 计算属性与空态判断全部失联（卡片加了不渲染）。
   */
  const draft = ref<Dashboard | null>(null)
  /** 保存后是否有新的未落库修改 */
  const dirty = ref(false)

  /* ---------------- 运行时筛选（不落库，纯查看态） ----------------
   * globalFilters：板级筛选器栏（维度值选择）；crossFilters：图表交叉筛选（点击扇区/柱条）。
   * 两者都在 useWidgetData 里合并进 bind.filters 再取数 —— 后端与存储契约零改动，
   * 换看板/关看板即清空（运行时语义，不随草稿保存）。 */
  type RuntimeFilter = { key: string; value: string }
  const globalFilters = ref<RuntimeFilter[]>([])
  const crossFilters = ref<RuntimeFilter[]>([])

  /** 设置/更新一枚板级筛选（key 相同则覆盖值）；value 空 = 移除 */
  function setGlobalFilter(key: string, value: string): void {
    const rest = globalFilters.value.filter((f) => f.key !== key)
    globalFilters.value = value ? [...rest, { key, value }] : rest
  }
  function clearGlobalFilters(): void {
    globalFilters.value = []
  }
  /** 交叉筛选：同 key 同 value 再点一次 = 取消（Tableau 语义） */
  function toggleCrossFilter(key: string, value: string): void {
    const hit = crossFilters.value.find((f) => f.key === key && f.value === value)
    crossFilters.value = hit
      ? crossFilters.value.filter((f) => f !== hit)
      : [...crossFilters.value, { key, value }]
  }
  function clearCrossFilters(): void {
    crossFilters.value = []
  }
  function clearAllFilters(): void {
    globalFilters.value = []
    crossFilters.value = []
  }

  /** 书签应用：按 withCross 决定是否恢复交叉筛选段（缺省 true = 全量恢复） */
  function applyBookmark(filters: Array<{ key: string; value: string }>, withCross?: boolean): void {
    globalFilters.value = filters.map((f) => ({ ...f }))
    crossFilters.value = withCross === false ? [] : []
  }

  /* ---------------- 图表下钻（运行时态，不落库） ----------------
   * widgetId → 栈：每层记录「下钻用的维度列 + 点选的值」。
   * useWidgetData 合并时逐层展开成 filters + 末层列替换 category；
   * 配了 bind.drillField 才启用，清筛选/换看板即清空。 */
  interface DrillLevel {
    field: string
    value: string
  }
  const drillStates = ref<Record<string, DrillLevel[]>>({})

  function drillDown(widgetId: string, field: string, value: string): void {
    const stack = drillStates.value[widgetId] ?? []
    drillStates.value = { ...drillStates.value, [widgetId]: [...stack, { field, value }] }
  }

  function drillUp(widgetId: string, levels = 1): void {
    const stack = drillStates.value[widgetId] ?? []
    const next = stack.slice(0, Math.max(0, stack.length - levels))
    drillStates.value = { ...drillStates.value, [widgetId]: next }
  }

  function clearDrill(widgetId: string): void {
    if (!drillStates.value[widgetId]?.length) return
    drillStates.value = { ...drillStates.value, [widgetId]: [] }
  }

  async function refresh(): Promise<void> {
    loading.value = true
    try {
      boards.value = await api.dashboard.list()
    } finally {
      loading.value = false
    }
  }

  function openInDraft(board: Dashboard): void {
    // 深拷贝进草稿：编辑期间的所有改动只碰本地副本
    draft.value = JSON.parse(JSON.stringify(board)) as Dashboard
    dirty.value = false
    clearAllFilters()
    drillStates.value = {}
  }

  function closeDraft(): void {
    draft.value = null
    dirty.value = false
    clearAllFilters()
    drillStates.value = {}
  }

  function markDirty(): void {
    dirty.value = true
  }

  function addWidget(widget: BoardWidget): void {
    if (!draft.value) return
    draft.value.layout.widgets.push(widget)
    dirty.value = true
  }

  function removeWidget(id: string): void {
    if (!draft.value) return
    draft.value.layout.widgets = draft.value.layout.widgets.filter((w) => w.id !== id)
    dirty.value = true
  }

  function duplicateWidget(id: string): void {
    if (!draft.value) return
    const source = draft.value.layout.widgets.find((w) => w.id === id)
    if (!source) return
    const copy = JSON.parse(JSON.stringify(source)) as BoardWidget
    copy.id = `w${Date.now().toString(36)}c`
    copy.title = `${source.title} (2)`
    copy.grid = { ...source.grid, y: source.grid.y + source.grid.h }
    draft.value.layout.widgets.push(copy)
    dirty.value = true
  }

  /** 拖拽结束回写全部卡片坐标（grid-layout-plus 的 onChange 给全量布局） */
  function applyLayout(layouts: Array<{ i: string; x: number; y: number; w: number; h: number }>): void {
    if (!draft.value) return
    for (const item of layouts) {
      const widget = draft.value.layout.widgets.find((w) => w.id === item.i)
      if (widget) widget.grid = { x: item.x, y: item.y, w: item.w, h: item.h }
    }
    dirty.value = true
  }

  function patchWidget(id: string, patch: Partial<Pick<BoardWidget, 'title' | 'query' | 'bind' | 'style' | 'type' | 'optionOverride'>>): void {
    if (!draft.value) return
    const widget = draft.value.layout.widgets.find((w) => w.id === id)
    if (!widget) return
    Object.assign(widget, patch)
    dirty.value = true
  }

  async function save(): Promise<void> {
    if (!draft.value) return
    const saved = await api.dashboard.update({
      id: draft.value.id,
      name: draft.value.name,
      layout: draft.value.layout,
      refreshSec: draft.value.refreshSec
    })
    draft.value = { ...saved }
    dirty.value = false
    await refresh()
  }

  async function create(name: string): Promise<Dashboard> {
    const created = await api.dashboard.create({
      name,
      layout: { widgets: [] },
      refreshSec: 0
    })
    await refresh()
    return created
  }

  async function remove(id: string): Promise<void> {
    await api.dashboard.remove(id)
    if (draft.value?.id === id) closeDraft()
    await refresh()
  }

  /**
   * 改名 / 改自动刷新：直接落库（非画布编辑范畴）。
   *
   * 只回写本次改动的元字段，不能用返回的整份看板覆盖 draft —— draft 里可能还有
   * 未保存的卡片编辑（拖拽、配置抽屉改动），整体替换会把这些改动静默丢掉。
   */
  async function patchMeta(id: string, patch: { name?: string; refreshSec?: number }): Promise<void> {
    const saved = await api.dashboard.update({ id, ...patch })
    const draftBoard = draft.value
    if (draftBoard?.id === id) {
      if (patch.name !== undefined) draftBoard.name = saved.name
      if (patch.refreshSec !== undefined) draftBoard.refreshSec = saved.refreshSec
      draftBoard.updatedAt = saved.updatedAt
    }
    await refresh()
  }

  return {
    boards,
    loading,
    draft,
    dirty,
    globalFilters,
    crossFilters,
    setGlobalFilter,
    clearGlobalFilters,
    toggleCrossFilter,
    clearCrossFilters,
    clearAllFilters,
    applyBookmark,
    drillStates,
    drillDown,
    drillUp,
    clearDrill,
    refresh,
    openInDraft,
    closeDraft,
    markDirty,
    addWidget,
    removeWidget,
    duplicateWidget,
    applyLayout,
    patchWidget,
    save,
    create,
    remove,
    patchMeta,
    makeWidget
  }
})
