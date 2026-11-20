import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import type {
  Project,
  Workflow,
  WorkflowGraph,
  WorkflowSummary,
  WorkflowType
} from '@shared/types'
import type { CreateWorkflowPayload, UpdateWorkflowPayload } from '@shared/api'
import { api, onEvent, ev } from '@/lib/api'
import { deepClone } from '@/lib/clone'

export const useWorkflowStore = defineStore('workflow', () => {
  const summaries = ref<WorkflowSummary[]>([])
  const projects = ref<Project[]>([])
  const current = ref<Workflow | null>(null)
  const loading = ref(false)
  const saving = ref(false)
  const filter = ref<WorkflowType | 'all'>('all')
  const includeArchived = ref(false)

  const visible = computed(() =>
    summaries.value.filter((s) => includeArchived.value || !s.archived)
  )

  /** 有卡片（业务说明书）的工作流：AI 聊天页顶部的卡片栏数据源（按最近活动正序，新卡片追加在尾部） */
  const cards = computed(() =>
    summaries.value
      .filter((s) => !s.archived && s.card)
      .sort((a, b) => (a.card?.syncedAt ?? a.updatedAt).localeCompare(b.card?.syncedAt ?? b.updatedAt))
  )

  const counts = computed(() => ({
    all: summaries.value.filter((s) => !s.archived).length,
    page: summaries.value.filter((s) => s.type === 'page' && !s.archived).length,
    http: summaries.value.filter((s) => s.type === 'http' && !s.archived).length,
    script: summaries.value.filter((s) => s.type === 'script' && !s.archived).length
  }))

  async function refresh(): Promise<void> {
    loading.value = true
    try {
      const [list, projectList] = await Promise.all([
        api.workflow.list({ includeArchived: true, type: filter.value }),
        api.project.list()
      ])
      summaries.value = list
      projects.value = projectList
    } finally {
      loading.value = false
    }
  }

  async function loadOne(id: string): Promise<Workflow | null> {
    current.value = await api.workflow.get(id)
    return current.value
  }

  async function create(payload: CreateWorkflowPayload): Promise<Workflow> {
    const created = await api.workflow.create(payload)
    await refresh()
    return created
  }

  async function saveGraph(id: string, graph: WorkflowGraph): Promise<void> {
    saving.value = true
    try {
      // deepClone（JSON 往返）脱壳：调用方传入的 graph 可能是 ref() 包装的响应式 Proxy，
      // Proxy 直接过 contextBridge/IPC 会抛 "An object could not be cloned"
      // （项目 store 的 saveCanvas 已用同一手法）。图数据严格是 JSON，往返无损。
      const next = await api.workflow.saveGraph(id, deepClone(graph))
      current.value = next
      const index = summaries.value.findIndex((s) => s.id === id)
      if (index >= 0) {
        summaries.value[index] = {
          ...summaries.value[index],
          nodeCount: next.draft.nodes.length,
          updatedAt: next.updatedAt
        }
      }
    } finally {
      saving.value = false
    }
  }

  async function update(
    id: string,
    patch: Omit<UpdateWorkflowPayload, 'id'>
  ): Promise<void> {
    const next = await api.workflow.update({ ...patch, id })
    // 重命名等字段更新后同步 current，避免依赖 store.current 的视图标题滞后
    if (current.value?.id === id) current.value = next
    await refresh()
  }

  async function duplicate(id: string): Promise<Workflow> {
    const copy = await api.workflow.duplicate(id)
    await refresh()
    return copy
  }

  async function archive(id: string, archived: boolean): Promise<void> {
    await api.workflow.archive(id, archived)
    await refresh()
  }

  async function remove(id: string): Promise<{ removed: boolean; blockedBy: string[] }> {
    const result = await api.workflow.remove(id)
    if (result.removed) await refresh()
    return result
  }

  function bindEvents(): () => void {
    return onEvent(ev.workflowChanged, () => {
      void refresh()
    })
  }

  return {
    summaries,
    projects,
    current,
    loading,
    saving,
    filter,
    includeArchived,
    visible,
    cards,
    counts,
    refresh,
    loadOne,
    create,
    saveGraph,
    update,
    duplicate,
    archive,
    remove,
    bindEvents
  }
})
