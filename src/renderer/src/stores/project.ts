/**
 * M6 项目编排状态：画布 / 被引用工作流的解析结果（含端口）/ 校验问题 / 保存与发布。
 *
 * 端口推导复用 `@shared/port` —— 画布上看到的端口与主进程校验、引擎装配用的是同一份规则。
 */
import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import type {
  Project,
  ProjectCanvas,
  ProjectIssue,
  ProjectValidation,
  Workflow,
  WorkflowSummary,
  WorkflowType,
  WorkflowVersion
} from '@shared/types'
import { deriveWorkflowPorts, findPort, type WorkflowPorts } from '@shared/port'
import { api } from '@/lib/api'
import { deepClone } from '@/lib/clone'

/** 画布节点的解析结果：工作流 + 端口 + 快照状态 */
export interface ProjectNodeState {
  nodeKey: string
  workflowId: string
  versionId: string | null
  workflow: Workflow | null
  name: string
  type: WorkflowType | null
  ports: WorkflowPorts
  /** 命中的快照版本号（versionId 失效时为 null） */
  pinnedVersion: number | null
  /** 工作流草稿比锁定快照更新 */
  draftBehind: boolean
}

function newKey(prefix: string): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 9)}`
}

export const useProjectStore = defineStore('project', () => {
  const project = ref<Project | null>(null)
  const workflows = ref<WorkflowSummary[]>([])
  const nodeStates = ref<Record<string, ProjectNodeState>>({})
  const validation = ref<ProjectValidation>({ ok: true, issues: [] })
  const loading = ref(false)
  const saving = ref(false)
  const publishing = ref(false)
  const dirty = ref(false)
  const lastSavedAt = ref<string | null>(null)

  const canvas = computed<ProjectCanvas>(() => project.value?.canvas ?? { nodes: [], edges: [] })
  const status = computed(() => project.value?.status ?? 'draft')
  const issues = computed<ProjectIssue[]>(() => validation.value.issues)
  const errorCount = computed(() => issues.value.filter((issue) => issue.level === 'error').length)
  const warningCount = computed(() => issues.value.filter((issue) => issue.level === 'warning').length)
  const canPublish = computed(
    () => errorCount.value === 0 && status.value === 'tested' && canvas.value.nodes.length > 0
  )

  /** 端口查询：供画布连线校验使用（nodeKey + handleId → 端口定义） */
  function outPort(nodeKey: string, handle: string | null | undefined) {
    return findPort(nodeStates.value[nodeKey]?.ports.outputs ?? [], handle)
  }
  function inPort(nodeKey: string, handle: string | null | undefined) {
    return findPort(nodeStates.value[nodeKey]?.ports.inputs ?? [], handle)
  }

  function stateOf(nodeKey: string): ProjectNodeState | undefined {
    return nodeStates.value[nodeKey]
  }

  /** 重新解析画布上引用到的工作流（端口 / 快照状态） */
  async function resolveNodes(): Promise<void> {
    const list = canvas.value.nodes
    const ids = [...new Set(list.map((node) => node.workflowId))]
    const detail = new Map<string, { workflow: Workflow | null; versions: WorkflowVersion[] }>()

    await Promise.all(
      ids.map(async (id) => {
        const [workflow, versions] = await Promise.all([
          api.workflow.get(id).catch(() => null),
          api.workflow.versions(id).catch(() => [] as WorkflowVersion[])
        ])
        detail.set(id, { workflow, versions })
      })
    )

    const next: Record<string, ProjectNodeState> = {}
    for (const node of list) {
      const found = detail.get(node.workflowId)
      const workflow = found?.workflow ?? null
      const version = found?.versions.find((item) => item.id === node.versionId) ?? null
      next[node.nodeKey] = {
        nodeKey: node.nodeKey,
        workflowId: node.workflowId,
        versionId: node.versionId,
        workflow,
        name: workflow?.name ?? '已删除的工作流',
        type: workflow?.type ?? null,
        ports: deriveWorkflowPorts(workflow),
        pinnedVersion: version?.version ?? null,
        draftBehind: !!(workflow && version && workflow.updatedAt > version.publishedAt)
      }
    }
    nodeStates.value = next
  }

  async function refreshValidation(): Promise<void> {
    if (!project.value) return
    try {
      validation.value = await api.project.validate(project.value.id)
    } catch (error) {
      // 校验服务不可用时不能伪装成“校验通过”，否则运行失败只会在主进程里才暴露。
      validation.value = {
        ok: false,
        issues: [
          {
            level: 'error',
            code: 'validation-unavailable',
            message: `画布校验失败：${error instanceof Error ? error.message : String(error)}`
          }
        ]
      }
    }
  }

  async function load(id: string): Promise<Project | null> {
    loading.value = true
    try {
      const [detail, list] = await Promise.all([
        api.project.get(id),
        api.workflow.list({ includeArchived: false })
      ])
      project.value = detail
      workflows.value = list
      lastSavedAt.value = detail?.updatedAt ?? null
      dirty.value = false
      await resolveNodes()
      await refreshValidation()
      return detail
    } finally {
      loading.value = false
    }
  }

  /* ---------------- 画布编辑 ---------------- */

  let saveTimer: number | undefined

  async function save(): Promise<void> {
    if (!project.value) return
    saving.value = true
    try {
      /**
       * 必须 deepClone：`canvas.value` 是从 Pinia 里取出的**响应式 Proxy**，
       * 直接丢给 ipcRenderer.invoke 会以 "An object could not be cloned" 失败 ——
       * 而且失败是静默的（连线看着连上了，其实没落库）。
       */
      project.value = await api.project.saveCanvas(project.value.id, deepClone(canvas.value))
      lastSavedAt.value = new Date().toISOString()
      dirty.value = false
      window.clearTimeout(saveTimer)
      saveTimer = window.setTimeout(() => void refreshValidation(), 250)
    } finally {
      saving.value = false
    }
  }

  function scheduleSave(): void {
    dirty.value = true
    window.clearTimeout(saveTimer)
    saveTimer = window.setTimeout(() => void save(), 600)
  }

  function addNode(workflowId: string, position: { x: number; y: number }): string | null {
    if (!project.value) return null
    const summary = workflows.value.find((item) => item.id === workflowId)
    if (!summary) return null
    const nodeKey = newKey('pk')
    project.value.canvas.nodes.push({ nodeKey, workflowId, versionId: null, position })
    void resolveNodes().then(() => scheduleSave())
    return nodeKey
  }

  function removeNode(nodeKey: string): void {
    if (!project.value) return
    project.value.canvas.nodes = project.value.canvas.nodes.filter((node) => node.nodeKey !== nodeKey)
    project.value.canvas.edges = project.value.canvas.edges.filter(
      (edge) => edge.source !== nodeKey && edge.target !== nodeKey
    )
    scheduleSave()
  }

  function connect(connection: {
    source: string
    target: string
    sourceHandle?: string | null
    targetHandle?: string | null
  }): void {
    if (!project.value) return
    project.value.canvas.edges.push({
      id: newKey('pe'),
      source: connection.source,
      sourceHandle: connection.sourceHandle ?? null,
      target: connection.target,
      targetHandle: connection.targetHandle ?? null
    })
    scheduleSave()
  }

  function disconnect(edgeId: string): void {
    if (!project.value) return
    project.value.canvas.edges = project.value.canvas.edges.filter((edge) => edge.id !== edgeId)
    scheduleSave()
  }

  function moveNode(nodeKey: string, position: { x: number; y: number }): void {
    const node = project.value?.canvas.nodes.find((item) => item.nodeKey === nodeKey)
    if (!node) return
    node.position = position
    scheduleSave()
  }

  /** 画布变化后工作流列表可能也变了（例如删掉最后一个引用），刷新一下可选项 */
  async function refreshWorkflows(): Promise<void> {
    workflows.value = await api.workflow.list({ includeArchived: false })
  }

  /** 项目级配置（名称 / 描述 / 资源限额）：直接落库，不走画布的防抖保存 */
  async function patchProject(patch: Partial<Project>): Promise<void> {
    if (!project.value) return
    project.value = await api.project.update({ ...deepClone(patch), id: project.value.id })
  }

  async function publish(): Promise<Project | null> {
    if (!project.value) return null
    publishing.value = true
    try {
      await save()
      project.value = await api.project.publish(project.value.id)
      await resolveNodes()
      await refreshValidation()
      return project.value
    } finally {
      publishing.value = false
    }
  }

  return {
    project,
    workflows,
    nodeStates,
    validation,
    loading,
    saving,
    publishing,
    dirty,
    lastSavedAt,
    canvas,
    status,
    issues,
    errorCount,
    warningCount,
    canPublish,
    outPort,
    inPort,
    stateOf,
    resolveNodes,
    refreshValidation,
    refreshWorkflows,
    patchProject,
    load,
    save,
    scheduleSave,
    addNode,
    removeNode,
    connect,
    disconnect,
    moveNode,
    publish
  }
})
