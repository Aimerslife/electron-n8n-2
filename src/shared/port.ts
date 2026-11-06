/**
 * 端口（Port）契约 —— 编排画布连线校验与端口推导的唯一真源。
 *
 * 为什么放在 shared：主进程（装配图 / 发布校验）与渲染进程（画布连线交互）必须用
 * **同一套**兼容性规则。否则画布允许连、引擎拒绝跑，用户看到的是「连得上但跑不通」。
 */
import type { PortDataType, PortDef, Workflow, WorkflowEdge, WorkflowGraph, WorkflowNode } from './types'
import type { ControlNodeType } from './types'

/** 端口类型的界面文案 */
export const PORT_TYPE_LABEL: Record<PortDataType, string> = {
  string: '文本',
  number: '数字',
  boolean: '布尔',
  object: '对象',
  array: '数组',
  file: '文件',
  any: '任意'
}

/**
 * 端口类型兼容性：`any` 与一切互通；object / array 视为同族（都是 JSON 容器）。
 * 其余必须严格同型 —— 数字接到文件端口应被拦下。
 */
export function isPortCompatible(from: PortDataType, to: PortDataType): boolean {
  if (from === 'any' || to === 'any') return true
  if (from === to) return true
  if (from === 'object' && to === 'array') return true
  if (from === 'array' && to === 'object') return true
  return false
}

/** 连线被拒时给用户看的理由（带上两侧端口名与类型） */
export function portMismatchText(from: PortDef, to: PortDef): string {
  return `端口类型不匹配：${from.label || from.key}（${PORT_TYPE_LABEL[from.dataType]}）→ ${
    to.label || to.key
  }（${PORT_TYPE_LABEL[to.dataType]}）`
}

export interface WorkflowPorts {
  inputs: PortDef[]
  outputs: PortDef[]
}

/**
 * 工作流作为画布节点时的输入端口：统一一个 `input` 入口。
 * 引擎在装配图上以 `initialInput` 注入上游数据，与单工作流测试运行完全一致。
 */
export const WORKFLOW_INPUT_PORTS: PortDef[] = [{ key: 'input', label: '输入', dataType: 'any' }]

/**
 * 嵌套子项目作为画布节点时的输出端口。
 *
 * 为什么不按子项目内部推导：子项目的出口可能横跨多个工作流，逐层解析会让画布端口
 * 随「子项目里再加一个工作流」而漂移；这里用一个 `any` 端口承接完整输出，
 * 下游连线仍然拿到 flatten 后的全部字段（画布连线本就传完整输出）。
 */
export const PROJECT_OUTPUT_PORTS: PortDef[] = [{ key: 'result', label: '结果', dataType: 'any' }]

export const PROJECT_PORTS: WorkflowPorts = {
  inputs: WORKFLOW_INPUT_PORTS,
  outputs: PROJECT_OUTPUT_PORTS
}

/**
 * 画布控制节点的端口。
 *
 * - 循环（for）：完成出口输出迭代汇总 `{ done: { count, items, failures } }`，
 *   与工作流内 flow.loop 的 done 端口语义一致。
 * - 条件（if）：两个出口 key（true / false）与引擎 flow.branch 的 `__active`
 *   路由 key 对齐 —— 连线的 sourceHandle 直接成为引擎的分支路由，无需转换。
 */
export const CONTROL_FOR_PORTS: WorkflowPorts = {
  inputs: WORKFLOW_INPUT_PORTS,
  outputs: [{ key: 'done', label: '完成', dataType: 'object' }]
}

export const CONTROL_IF_PORTS: WorkflowPorts = {
  inputs: WORKFLOW_INPUT_PORTS,
  outputs: [
    { key: 'true', label: '满足', dataType: 'any' },
    { key: 'false', label: '不满足', dataType: 'any' }
  ]
}

export function controlPorts(type: ControlNodeType): WorkflowPorts {
  return type === 'for' ? CONTROL_FOR_PORTS : CONTROL_IF_PORTS
}

/** 出口节点 = 图内没有出边的节点（无出边即整条流程的产出点） */
export function terminalNodes(graph: WorkflowGraph | null | undefined): WorkflowNode[] {
  const nodes = graph?.nodes ?? []
  const edges = graph?.edges ?? []
  if (!nodes.length) return []
  const hasOutgoing = new Set(edges.map((edge) => edge.source))
  const terminals = nodes.filter((node) => !hasOutgoing.has(node.id))
  return terminals.length ? terminals : nodes.slice(-1)
}

/**
 * 推导「工作流级」的输出端口 = 各出口节点输出端口的并集。
 *
 * 这一步正是 M5 与 M6 的接缝：请求流里配的输出映射（JSONPath → 自定义键）会成为
 * `http.request` 节点的输出端口，因此它会自动出现在编排画布上，成为可连线的下游数据源。
 */
export function deriveWorkflowPorts(workflow: Pick<Workflow, 'draft'> | null | undefined): WorkflowPorts {
  const outputs: PortDef[] = []
  const seen = new Set<string>()
  for (const node of terminalNodes(workflow?.draft)) {
    for (const port of node.outputs ?? []) {
      if (seen.has(port.key)) continue
      seen.add(port.key)
      outputs.push(port)
    }
  }
  // 空图或出口无输出时给一个兜底端口，否则画布上无从连线
  if (!outputs.length) outputs.push({ key: 'result', label: '结果', dataType: 'any' })
  return { inputs: WORKFLOW_INPUT_PORTS, outputs }
}

/** 按 key 找端口 */
export function findPort(ports: PortDef[], key: string | null | undefined): PortDef | undefined {
  if (!key) return undefined
  return ports.find((port) => port.key === key)
}

/* ------------------------------------------------------------------ */
/* 连线可用性判定（画布交互 + 后端发布校验共用）                        */
/* ------------------------------------------------------------------ */

export interface ConnectionLike {
  source: string
  target: string
  sourceHandle?: string | null
  targetHandle?: string | null
}

export type PortResolver = (nodeKey: string, portKey: string | null | undefined) => PortDef | undefined

export type ConnectionCheck = { ok: true } | { ok: false; reason: string }

/**
 * 判定一条连线是否成立。四类拒绝原因（文案直接可展示）：
 *  1. 自环；2. 重复连线；3. 源/目标端口不存在；4. 端口类型不兼容。
 * 环检测单独由 `findCyclicNodes` 处理（需要拿到「加上这条边之后」的完整边集）。
 */
export function checkConnection(
  connection: ConnectionLike,
  edges: WorkflowEdge[],
  resolveOut: PortResolver,
  resolveIn: PortResolver
): ConnectionCheck {
  const { source, target, sourceHandle, targetHandle } = connection

  if (!source || !target) return { ok: false, reason: '连线缺少起点或终点' }
  if (source === target) return { ok: false, reason: '节点不能连到自己' }

  const duplicated = edges.some(
    (edge) =>
      edge.source === source &&
      edge.target === target &&
      (edge.sourceHandle ?? null) === (sourceHandle ?? null) &&
      (edge.targetHandle ?? null) === (targetHandle ?? null)
  )
  if (duplicated) return { ok: false, reason: '这条连线已经存在' }

  const outPort = resolveOut(source, sourceHandle)
  const inPort = resolveIn(target, targetHandle)
  if (!outPort) return { ok: false, reason: '上游端口不存在（请从节点右侧的输出端口拉线）' }
  if (!inPort) return { ok: false, reason: '下游端口不存在（请连到节点左侧的输入端口）' }

  if (!isPortCompatible(outPort.dataType, inPort.dataType)) {
    return { ok: false, reason: portMismatchText(outPort, inPort) }
  }
  return { ok: true }
}

/**
 * 有向图环检测（Kahn 拓扑）。
 * 返回仍然留在环里的节点 key；空数组表示无环。
 *
 * 为什么必须拦：引擎的拓扑推进遇到环会让这些节点**永远停在 pending** 且不报错 ——
 * 一次「成功」的运行里混着没执行的步骤，是最难排查的一类问题。
 */
export function findCyclicNodes(edges: WorkflowEdge[], nodeKeys: string[]): string[] {
  const indegree = new Map<string, number>()
  const outgoing = new Map<string, string[]>()
  for (const key of nodeKeys) indegree.set(key, 0)

  for (const edge of edges) {
    if (!indegree.has(edge.source) || !indegree.has(edge.target)) continue
    indegree.set(edge.target, (indegree.get(edge.target) ?? 0) + 1)
    if (!outgoing.has(edge.source)) outgoing.set(edge.source, [])
    outgoing.get(edge.source)!.push(edge.target)
  }

  const queue = [...indegree.entries()].filter(([, degree]) => degree === 0).map(([key]) => key)
  const resolved = new Set<string>()
  while (queue.length) {
    const key = queue.shift()!
    resolved.add(key)
    for (const next of outgoing.get(key) ?? []) {
      const left = (indegree.get(next) ?? 0) - 1
      indegree.set(next, left)
      if (left === 0) queue.push(next)
    }
  }
  return nodeKeys.filter((key) => !resolved.has(key))
}
