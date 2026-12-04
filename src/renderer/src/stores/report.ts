/**
 * M9 AI 数据分析报告 store：报告列表 + 当前报告的编辑缓冲 + 运行历史。
 *
 * 节奏与看板一致：编辑发生在本地 draft 上，点保存才走 IPC 落库；
 * 运行历史按需拉取（进入详情或生成后刷新），不做常驻轮询。
 */
import { defineStore } from 'pinia'
import { ref } from 'vue'
import type { ReportDefinition, ReportRun, ReportSection } from '@shared/types'
import { api } from '@/lib/api'

/** 新建数据段的出厂配置：与看板卡片同构（query + bind） */
export function makeSection(index: number): ReportSection {
  return {
    title: `数据段 ${index + 1}`,
    query: { kind: 'datasource', dataSourceId: '', maxRows: 0 },
    bind: { agg: 'sum' }
  }
}

export const useReportStore = defineStore('report', () => {
  const reports = ref<ReportDefinition[]>([])
  const loading = ref(false)

  /** 当前打开报告的编辑缓冲（深拷贝，保存才落库） */
  const draft = ref<ReportDefinition | null>(null)
  const dirty = ref(false)

  /** 当前查看的报告的运行历史 */
  const runs = ref<ReportRun[]>([])
  const runsLoading = ref(false)

  async function refresh(): Promise<void> {
    loading.value = true
    try {
      reports.value = await api.report.list()
    } finally {
      loading.value = false
    }
  }

  function openInDraft(report: ReportDefinition): void {
    draft.value = JSON.parse(JSON.stringify(report)) as ReportDefinition
    dirty.value = false
  }

  function closeDraft(): void {
    draft.value = null
    dirty.value = false
    runs.value = []
  }

  function markDirty(): void {
    dirty.value = true
  }

  function addSection(): void {
    if (!draft.value) return
    if (draft.value.sections.length >= 10) return
    draft.value.sections.push(makeSection(draft.value.sections.length))
    dirty.value = true
  }

  function removeSection(index: number): void {
    if (!draft.value) return
    draft.value.sections.splice(index, 1)
    dirty.value = true
  }

  async function save(): Promise<ReportDefinition> {
    if (!draft.value) throw new Error('没有打开的报告')
    const saved = await api.report.update({
      id: draft.value.id,
      name: draft.value.name,
      sections: draft.value.sections,
      narration: draft.value.narration,
      promptHint: draft.value.promptHint,
      channels: draft.value.channels,
      cronExpr: draft.value.cronExpr,
      scheduleArmed: draft.value.scheduleArmed
    })
    draft.value = { ...saved }
    dirty.value = false
    await refresh()
    return saved
  }

  async function create(name: string): Promise<ReportDefinition> {
    const created = await api.report.create({
      name,
      sections: [makeSection(0)],
      narration: 'insight',
      channels: {}
    })
    await refresh()
    return created
  }

  async function remove(id: string): Promise<void> {
    await api.report.remove(id)
    if (draft.value?.id === id) closeDraft()
    await refresh()
  }

  async function loadRuns(reportId: string): Promise<void> {
    runsLoading.value = true
    try {
      runs.value = await api.report.runs(reportId)
    } finally {
      runsLoading.value = false
    }
  }

  async function generate(id: string): Promise<ReportRun> {
    const run = await api.report.generate(id)
    if (draft.value?.id === id) await loadRuns(id)
    await refresh()
    return run
  }

  return {
    reports,
    loading,
    draft,
    dirty,
    runs,
    runsLoading,
    refresh,
    openInDraft,
    closeDraft,
    markDirty,
    addSection,
    removeSection,
    save,
    create,
    remove,
    loadRuns,
    generate
  }
})
