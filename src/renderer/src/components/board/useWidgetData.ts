/**
 * 单卡取数 composable：加载状态 + 错误 + 刷新信号。
 *
 * 每张卡独立 runQuery（互不阻塞）；刷新信号来自看板级定时器或手动刷新，
 * 卡片只 watch refreshKey 重拉数据。
 * 板级筛选器 + 图表交叉筛选（board store 的运行时状态）在请求前合并进
 * bind.filters —— 聚合/过滤仍全部在主进程完成，后端契约零改动。
 */
import { computed, ref, watch, onMounted, onBeforeUnmount, type Ref } from 'vue'
import type { BoardWidget } from '@shared/types'
import type { BoardResultSet } from '@shared/board-data'
import { api } from '@/lib/api'
import { useBoardStore } from '@/stores/board'

export function useWidgetData(widget: Ref<BoardWidget>, refreshKey: Ref<number>): {
  data: Ref<BoardResultSet | null>
  loading: Ref<boolean>
  error: Ref<string | null>
  isEmpty: Ref<boolean>
} {
  const data = ref<BoardResultSet | null>(null)
  const loading = ref(false)
  const error = ref<string | null>(null)
  const board = useBoardStore()
  let seq = 0

  /** 空态判定（hideWhenEmpty 用）：结果集无行或全部数值列为空时为空 */
  const isEmpty = computed(() => {
    const d = data.value
    if (!d) return false
    return d.rows.length === 0
  })

  /**
   * 数据源未配置（加卡后的初始态）：不报错，返回空集让卡片显示空态 —— progress 显示 0%、kpiGrid 显示空网格。
   * 取数 bind = 卡片自身 filters ∪ 板级筛选 ∪ 交叉筛选（同 key 时运行时筛选优先，
   * 让「点图筛选」覆盖卡片里配的静态条件；序列化字符串作 watch 依赖，筛选变化即重拉）。
   */
  async function load(): Promise<void> {
    const run = ++seq
    loading.value = true
    error.value = null
    try {
      const unconfigured =
        widget.value.query.kind === 'datasource' && !widget.value.query.dataSourceId
      if (unconfigured) {
        if (run === seq) data.value = { columns: [], rows: [], total: 0 }
        return
      }
      const merged = new Map<string, string>()
      for (const f of widget.value.bind.filters ?? []) merged.set(f.key, f.value)
      for (const f of board.globalFilters) merged.set(f.key, f.value)
      for (const f of board.crossFilters) merged.set(f.key, f.value)

      // 下钻（配了 bind.drillField 才生效）：历史层全部变成 filters，
      // 末层值替换 category（更细粒度维度），并把末层值也并进 filters。
      let bind = widget.value.bind
      const drillStack = board.drillStates[widget.value.id] ?? []
      const drillField = bind.drillField?.trim()
      if (drillField && drillStack.length) {
        for (const level of drillStack) merged.set(level.field, level.value)
        const top = drillStack[drillStack.length - 1]!
        bind = { ...bind, category: top.field }
        merged.set(top.field, top.value)
      }

      const filters = [...merged].map(([key, value]) => ({ key, value }))
      const result = await api.dashboard.runQuery({
        widgetId: widget.value.id,
        query: widget.value.query,
        bind: { ...bind, filters }
      })
      // 竞态防护：慢请求回来时组件已改绑其它字段/被刷新跳过 → 丢弃旧响应
      if (run === seq) data.value = result
    } catch (e) {
      if (run === seq) error.value = e instanceof Error ? e.message : String(e)
    } finally {
      if (run === seq) loading.value = false
    }
  }

  onMounted(load)
  watch(refreshKey, load)
  // 查询定义变化（配置抽屉改了绑定/数据源）也重拉
  watch(
    () => JSON.stringify({ q: widget.value.query, b: widget.value.bind }),
    () => load()
  )
  // 板级筛选 / 交叉筛选 / 下钻变化 → 该卡重取数
  watch(
    () =>
      JSON.stringify(board.globalFilters) +
      JSON.stringify(board.crossFilters) +
      JSON.stringify(board.drillStates[widget.value.id] ?? []),
    () => load()
  )

  return { data, loading, error, isEmpty }
}
