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
  ProjectControlConfig,
  ProjectIssue,
  ProjectValidation,
  Workflow,
  WorkflowSummary,
  WorkflowType
} from '@shared/types'
import { PROJECT_PORTS, controlPorts, deriveWorkflowPorts, findPort, type WorkflowPorts } from '@shared/port'
import { api } from '@/lib/api'
import { deepClone } from '@/lib/clone'

/**
 * 画布节点的解析结果：工作流 / 子项目 / 控制节点 + 端口。
 * 工作流没有「发布快照」概念（运行一律读当前草稿），所以这里不带任何版本锁定字段。
 */
export interface ProjectNodeState {
  nodeKey: string
  kind: 'workflow' | 'project' | 'control'
  workflowId: string | null
  /** kind = project 时指向被嵌套的项目 */
  projectId: string | null
  workflow: Workflow | null
  name: string
  type: WorkflowType | null
  ports: WorkflowPorts
  /** kind = control 时的控制流配置 */
  control: ProjectControlConfig | null
}

function newKey(prefix: string): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 9)}`
}

export const useProjectStore = defineStore('project', () => {
  const project = ref<Project | null>(null)
  const workflows = ref<WorkflowSummary[]>([])
  /** 可嵌套的子项目（全部项目，排除当前项目在 addProjectNode 里判断） */
  const projects = ref<Project[]>([])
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
  // 发布只要求画布无错误：不需要先跑测试（测试运行不改变项目状态），
  // 已发布项目随时可以重新发布
  const canPublish = computed(
    () => errorCount.value === 0 && canvas.value.nodes.length > 0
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

  /** 重新解析画布上引用到的工作流 / 子项目（拿名字、类型与端口） */
  async function resolveNodes(): Promise<void> {
    const list = canvas.value.nodes
    const ids = [
      ...new Set(
        list
          .flatMap((node) => [
          ...(node.kind !== 'project' && node.workflowId ? [node.workflowId] : []),
          // 循环体内的引用同样要解析：body 里的节点卡也要显示名字与端口
          ...(node.control?.body?.nodes ?? [])
            .filter((inner) => inner.kind !== 'project' && inner.workflowId)
            .map((inner) => inner.workflowId as string)
          ])
      )
    ]
    const detail = new Map<string, Workflow | null>()

    // 只取工作流本体：不再查版本列表（快照概念已取消，白跑一轮 IPC 没意义）
    await Promise.all(ids.map(async (id) => {
      const workflow = await api.workflow.get(id).catch(() => null)
      detail.set(id, workflow)
    }))

    /** 生成引用节点（workflow / project）的状态；bodyKey 传入时用于循环体内的节点 */
    const buildRefState = (node: ProjectCanvas['nodes'][number], bodyKey: string | null): ProjectNodeState => {
      if (node.kind === 'project') {
        const nested = projects.value.find((item) => item.id === node.projectId) ?? null
        return {
          nodeKey: bodyKey ? `${bodyKey}//${node.nodeKey}` : node.nodeKey,
          kind: 'project',
          workflowId: null,
          projectId: node.projectId,
          workflow: null,
          name: nested?.name ?? '已删除的项目',
          type: null,
          ports: PROJECT_PORTS,
          control: null
        }
      }
      const workflow = detail.get(node.workflowId ?? '') ?? null
      return {
        nodeKey: bodyKey ? `${bodyKey}//${node.nodeKey}` : node.nodeKey,
        kind: 'workflow',
        workflowId: node.workflowId,
        projectId: null,
        workflow,
        name: workflow?.name ?? '已删除的工作流',
        type: workflow?.type ?? null,
        ports: deriveWorkflowPorts(workflow),
        control: null
      }
    }

    const next: Record<string, ProjectNodeState> = {}
    for (const node of list) {
      // 控制节点：端口由形态决定；循环体内的引用解析成 `循环节点key//内部key` 的状态
      if (node.kind === 'control') {
        const control = node.control ?? null
        const ports = controlPorts(control?.type ?? 'for')
        next[node.nodeKey] = {
          nodeKey: node.nodeKey,
          kind: 'control',
          workflowId: null,
          projectId: null,
          workflow: null,
          name: control?.name || (control?.type === 'if' ? '条件节点' : '循环节点'),
          type: null,
          ports,
          control
        }
        for (const inner of control?.body?.nodes ?? []) {
          const state = buildRefState(inner, node.nodeKey)
          next[state.nodeKey] = state
        }
        continue
      }
      next[node.nodeKey] = buildRefState(node, null)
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
      const [detail, list, projectList] = await Promise.all([
        api.project.get(id),
        api.workflow.list({ includeArchived: false }),
        api.project.list()
      ])
      project.value = detail
      workflows.value = list
      projects.value = projectList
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

  // 两个用途必须分开：延迟保存的定时器若被「保存后延迟校验」复用，
  // 用户在 IPC 飞行期间的新编辑会被 clearTimeout 吞掉，改动只留在内存
  let saveTimer: number | undefined
  let validationTimer: number | undefined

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
      window.clearTimeout(validationTimer)
      validationTimer = window.setTimeout(() => void refreshValidation(), 250)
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
    project.value.canvas.nodes.push({
      nodeKey,
      kind: 'workflow',
      workflowId,
      projectId: null,
      versionId: null,
      position
    })
    void resolveNodes().then(() => scheduleSave())
    return nodeKey
  }

  /** 加入子项目节点（M6 P1）：禁止嵌套自己，其余成环由主进程校验兜底 */
  function addProjectNode(projectId: string, position: { x: number; y: number }): string | null {
    if (!project.value) return null
    if (projectId === project.value.id) return null
    if (!projects.value.some((item) => item.id === projectId)) return null
    const nodeKey = newKey('pk')
    project.value.canvas.nodes.push({
      nodeKey,
      kind: 'project',
      workflowId: null,
      projectId,
      versionId: null,
      position
    })
    void resolveNodes().then(() => scheduleSave())
    return nodeKey
  }

  /** 加入控制节点（循环 / 条件）：循环带空循环体，条件带空表达式待配置；name 留空用默认名 */
  function addControlNode(type: 'for' | 'if', position: { x: number; y: number }, name?: string): string | null {
    if (!project.value) return null
    const nodeKey = newKey('pk')
    const display = name?.trim() || undefined
    const control: ProjectControlConfig =
      type === 'for'
        ? {
            type: 'for',
            name: display ?? '循环节点',
            items: 'run',
            maxIterations: 100,
            continueOnError: false,
            body: { nodes: [], edges: [] }
          }
        : { type: 'if', name: display ?? '条件节点', expression: '' }
    project.value.canvas.nodes.push({
      nodeKey,
      kind: 'control',
      workflowId: null,
      projectId: null,
      versionId: null,
      control,
      position
    })
    void resolveNodes().then(() => scheduleSave())
    return nodeKey
  }

  /** 找到控制节点（可穿透到循环体内查）：返回 [宿主画布引用, 画布节点] */
  function locateControl(nodeKey: string): { canvas: ProjectCanvas; node: ProjectCanvas['nodes'][number] } | null {
    if (!project.value) return null
    const direct = project.value.canvas.nodes.find((item) => item.nodeKey === nodeKey)
    if (direct) return { canvas: project.value.canvas, node: direct }
    for (const top of project.value.canvas.nodes) {
      const body = top.control?.body
      if (!body) continue
      const inner = body.nodes.find((item) => item.nodeKey === nodeKey)
      if (inner) return { canvas: body, node: inner }
    }
    return null
  }

  /** 更新控制节点配置（表达式 / 名称 / 迭代参数等）：检查器表单入口 */
  function updateControl(nodeKey: string, patch: Partial<ProjectControlConfig>): void {
    const hit = locateControl(nodeKey)
    if (!hit || hit.node.kind !== 'control' || !hit.node.control) return
    hit.node.control = { ...hit.node.control, ...patch }
    void resolveNodes().then(() => scheduleSave())
  }

  /** 向循环体加入引用节点 */
  function addBodyNode(
    forKey: string,
    ref: { workflowId?: string; projectId?: string },
    position: { x: number; y: number }
  ): string | null {
    if (!project.value) return null
    const owner = project.value.canvas.nodes.find((item) => item.nodeKey === forKey)
    if (!owner?.control?.body) return null
    const nodeKey = newKey('pk')
    owner.control.body.nodes.push({
      nodeKey,
      kind: ref.projectId ? 'project' : 'workflow',
      workflowId: ref.workflowId ?? null,
      projectId: ref.projectId ?? null,
      versionId: null,
      position
    })
    void resolveNodes().then(() => scheduleSave())
    return nodeKey
  }

  function removeBodyNode(forKey: string, nodeKey: string): void {
    const owner = project.value?.canvas.nodes.find((item) => item.nodeKey === forKey)
    const body = owner?.control?.body
    if (!body) return
    body.nodes = body.nodes.filter((node) => node.nodeKey !== nodeKey)
    body.edges = body.edges.filter((edge) => edge.source !== nodeKey && edge.target !== nodeKey)
    scheduleSave()
  }

  function connectBody(
    forKey: string,
    connection: { source: string; target: string; sourceHandle?: string | null; targetHandle?: string | null }
  ): void {
    const owner = project.value?.canvas.nodes.find((item) => item.nodeKey === forKey)
    const body = owner?.control?.body
    if (!body) return
    body.edges.push({
      id: newKey('pe'),
      source: connection.source,
      sourceHandle: connection.sourceHandle ?? null,
      target: connection.target,
      targetHandle: connection.targetHandle ?? null
    })
    scheduleSave()
  }

  function disconnectBody(forKey: string, edgeId: string): void {
    const owner = project.value?.canvas.nodes.find((item) => item.nodeKey === forKey)
    const body = owner?.control?.body
    if (!body) return
    body.edges = body.edges.filter((edge) => edge.id !== edgeId)
    scheduleSave()
  }

  function moveBodyNode(forKey: string, nodeKey: string, position: { x: number; y: number }): void {
    const owner = project.value?.canvas.nodes.find((item) => item.nodeKey === forKey)
    const body = owner?.control?.body
    if (!body) return
    const node = body.nodes.find((item) => item.nodeKey === nodeKey)
    if (!node) return
    node.position = position
    scheduleSave()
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

  /**
   * 复制画布节点（Ctrl+V 粘贴）：workflow/project 引用同源 id（同一工作流可多处引用），
   * control 深拷贝（循环体 body 一并复制）；新 nodeKey，位置 = 原位 + 偏移。返回新 nodeKey。
   */
  function duplicateNode(
    nodeKey: string,
    offset: { x: number; y: number }
  ): string | null {
    if (!project.value) return null
    const node = project.value.canvas.nodes.find((item) => item.nodeKey === nodeKey)
    if (!node) return null
    const copy = deepClone(node)
    copy.nodeKey = newKey('pk')
    copy.position = { x: node.position.x + offset.x, y: node.position.y + offset.y }
    project.value.canvas.nodes.push(copy)
    void resolveNodes().then(() => scheduleSave())
    return copy.nodeKey
  }

  /** 撤销恢复：整体替换画布 nodes/edges（快照栈回调），节点解析与防抖落盘照常走 */
  function replaceCanvas(nodes: ProjectCanvas['nodes'], edges: ProjectCanvas['edges']): void {
    if (!project.value) return
    project.value.canvas.nodes = nodes
    project.value.canvas.edges = edges
    void resolveNodes().then(() => scheduleSave())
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
    projects,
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
    duplicateNode,
    replaceCanvas,
    resolveNodes,
    refreshValidation,
    refreshWorkflows,
    patchProject,
    load,
    save,
    scheduleSave,
    addNode,
    addProjectNode,
    addControlNode,
    updateControl,
    addBodyNode,
    removeBodyNode,
    connectBody,
    disconnectBody,
    moveBodyNode,
    removeNode,
    connect,
    disconnect,
    moveNode,
    publish
  }
})
