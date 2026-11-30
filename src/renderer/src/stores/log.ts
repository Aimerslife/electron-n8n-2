import { defineStore } from 'pinia'
import type { LogDetailResult, LogQuery } from '@shared/api'
import type { RunRecord, RunSample, TriggerType, RunStatus } from '@shared/types'
import { api } from '@/lib/api'

export type TimeRange = 'all' | 'today' | '7d'

function rangeFrom(range: TimeRange): string | null {
  if (range === 'all') return null
  if (range === '7d') return new Date(Date.now() - 7 * 86_400_000).toISOString()
  const start = new Date()
  start.setHours(0, 0, 0, 0)
  return start.toISOString()
}

export const useLogStore = defineStore('log', () => {
  const items = ref<RunRecord[]>([])
  const total = ref(0)
  const loading = ref(false)
  const loadingMore = ref(false)
  /** 列表是否还有下一页（滚动到底部时自动续拉） */
  const hasMore = ref(false)
  /** 每次「重新筛选」自增：视图据此把滚动位置归零 */
  const revision = ref(0)
  const detail = ref<LogDetailResult | null>(null)
  /** 资源采样点：详情里的内存曲线（M2） */
  const samples = ref<RunSample[]>([])
  const detailLoading = ref(false)
  const selectedId = ref<string | null>(null)
  const range = ref<TimeRange>('all')

  const query = reactive<Required<Pick<LogQuery, 'limit' | 'offset'>> & LogQuery>({
    status: 'all',
    trigger: 'all',
    projectId: null,
    keyword: '',
    onlyFailures: false,
    // 默认展示全部（含测试运行）：绝大多数人只跑过「测试运行」，
    // 默认只看正式运行会让日志中心像「什么都没记录」；筛选 chip 仍可切「仅测试 / 仅正式」
    isTest: null,
    limit: 100,
    offset: 0
  })

  /**
   * 截图 data URL 缓存：同一张图在详情里反复渲染时不再走 IPC。
   * 必须有上限：PNG 的 base64 单张可达数 MB，无界 Map 在长时间浏览失败记录后
   * 会把渲染进程内存吃掉几十上百 MB（这里只留最近 8 张）。
   */
  const SCREENSHOT_CACHE_LIMIT = 8
  const screenshotCache = new Map<string, string>()

  async function screenshot(path: string): Promise<string | null> {
    const cached = screenshotCache.get(path)
    if (cached) return cached
    try {
      const { dataUrl } = await api.log.screenshot(path)
      screenshotCache.set(path, dataUrl)
      while (screenshotCache.size > SCREENSHOT_CACHE_LIMIT) {
        const oldest = screenshotCache.keys().next().value
        if (oldest === undefined) break
        screenshotCache.delete(oldest)
      }
      return dataUrl
    } catch {
      return null
    }
  }

  const PAGE_SIZE = 100

  /**
   * 重新查询（筛选变化 / 刷新）。
   * 永远从第 0 条开始：分页游标由「已加载条数」隐式决定，不再维护 offset 状态，
   * 避免筛选后忘了重置游标导致列表从中间开始。
   */
  // 快速切换筛选条件时，慢的旧查询不能覆盖新结果
  let refreshSeq = 0
  async function refresh(): Promise<void> {
    const seq = ++refreshSeq
    loading.value = true
    try {
      query.limit = query.limit && query.limit > 0 ? query.limit : PAGE_SIZE
      query.offset = 0
      const result = await api.log.list({ ...query })
      if (seq !== refreshSeq) return
      items.value = result.items
      total.value = result.total
      hasMore.value = result.items.length < result.total
      revision.value += 1
    } finally {
      if (seq === refreshSeq) loading.value = false
    }
  }

  /**
   * 追加下一页（万级列表的按需加载）。
   * 视图只渲染可视窗口，数据到达 1w 条也不会产生 1w 个 DOM 节点。
   */
  async function loadMore(): Promise<void> {
    if (loading.value || loadingMore.value || !hasMore.value) return
    loadingMore.value = true
    try {
      const result = await api.log.list({
        ...query,
        limit: query.limit,
        offset: items.value.length
      })
      items.value = [...items.value, ...result.items]
      total.value = result.total
      hasMore.value = result.items.length > 0 && items.value.length < result.total
    } finally {
      loadingMore.value = false
    }
  }

  async function open(runId: string): Promise<void> {
    selectedId.value = runId
    detailLoading.value = true
    samples.value = []
    try {
      const [nextDetail, nextSamples] = await Promise.all([
        api.log.detail(runId),
        // 曲线属于「锦上添花」：采样读取失败不应该让整个详情打不开
        api.log.samples(runId).catch(() => [])
      ])
      // 连续点两条记录时，慢的那次响应不能覆盖当前选中项
      if (selectedId.value !== runId) return
      detail.value = nextDetail
      samples.value = nextSamples
    } finally {
      if (selectedId.value === runId) detailLoading.value = false
    }
  }

  function closeDetail(): void {
    selectedId.value = null
    detail.value = null
    samples.value = []
  }

  async function removeRuns(runIds: string[]): Promise<void> {
    await api.log.remove(runIds)
    if (selectedId.value && runIds.includes(selectedId.value)) closeDetail()
    await refresh()
  }

  async function clearAll(): Promise<number> {
    const result = await api.log.clear()
    closeDetail()
    await refresh()
    return result.removed
  }

  async function prune(): Promise<number> {
    const result = await api.log.prune()
    await refresh()
    return result.removed
  }

  function setStatus(status: RunStatus | 'all'): void {
    query.status = status
    query.offset = 0
    void refresh()
  }

  function setTrigger(trigger: TriggerType | 'all'): void {
    query.trigger = trigger
    query.offset = 0
    void refresh()
  }

  function setProject(projectId: string | null): void {
    query.projectId = projectId || null
    query.offset = 0
    void refresh()
  }

  function setRange(next: TimeRange): void {
    range.value = next
    query.from = rangeFrom(next)
    query.offset = 0
    void refresh()
  }

  /** 测试运行默认不进日志中心（它们不落业务库），需要时显式打开 */
  function setIncludeTests(include: boolean): void {
    query.isTest = include ? null : false
    query.offset = 0
    void refresh()
  }

  return {
    items,
    total,
    loading,
    loadingMore,
    hasMore,
    revision,
    detail,
    samples,
    detailLoading,
    selectedId,
    range,
    query,
    refresh,
    loadMore,
    open,
    closeDetail,
    removeRuns,
    clearAll,
    prune,
    screenshot,
    setStatus,
    setTrigger,
    setProject,
    setRange,
    setIncludeTests
  }
})
