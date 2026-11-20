/**
 * AI 生成图与现有草稿的差异摘要（纯函数，AiAssistantPanel 与 ChatView 共用）。
 * 同 type 节点按「config 完全一致 → 保留，否则 → 调整」顺序贪心配对；
 * 连线把端点归一到 type 序列再比较，节点重排不会误报。
 */
import type { WorkflowGraph, ProjectCanvas, ProjectCanvasNode } from '@shared/types'

export interface GraphDiff {
  added: string[]
  removed: string[]
  modified: string[]
  keptCount: number
  edgeChanged: boolean
}

export function diffGraphs(base: WorkflowGraph | null, next: WorkflowGraph): GraphDiff {
  const diff: GraphDiff = { added: [], removed: [], modified: [], keptCount: 0, edgeChanged: false }
  if (!base) {
    diff.added = next.nodes.map((n) => n.name)
    diff.edgeChanged = next.edges.length > 0
    return diff
  }
  const pool = [...base.nodes]
  for (const node of next.nodes) {
    const configKey = JSON.stringify(node.config)
    const exact = pool.findIndex((b) => b.type === node.type && JSON.stringify(b.config) === configKey)
    if (exact >= 0) {
      diff.keptCount++
      pool.splice(exact, 1)
      continue
    }
    const sameType = pool.findIndex((b) => b.type === node.type)
    if (sameType >= 0) {
      diff.modified.push(node.name)
      pool.splice(sameType, 1)
    } else {
      diff.added.push(node.name)
    }
  }
  diff.removed = pool.map((n) => n.name)
  const edgeKey = (edges: WorkflowGraph['edges'], types: Map<string, string>): string =>
    edges
      .map((e) => `${types.get(e.source) ?? e.source}→${types.get(e.target) ?? e.target}`)
      .sort()
      .join('|')
  const typeOf = (graph: WorkflowGraph): Map<string, string> =>
    new Map(graph.nodes.map((n) => [n.id, n.type]))
  diff.edgeChanged =
    edgeKey(base.edges, typeOf(base)) !== edgeKey(next.edges, typeOf(next))
  return diff
}

/** 是否存在任何可见变更（决定要不要弹 diff 确认） */
export function graphDiffHasChanges(diff: GraphDiff): boolean {
  return diff.added.length > 0 || diff.modified.length > 0 || diff.removed.length > 0 || diff.edgeChanged
}

// ============ 项目画布 diff（AI 编排画布确认弹窗用） ============

/**
 * AI 编排画布与当前画布的差异摘要（纯函数）。
 * 画布节点身份是显式 nodeKey（与 diffGraphs 的贪心配对不同）——按 key 精确配对：
 * workflow 节点 workflowId 变化、control 节点配置变化算「调整」；position 移动不算（噪音大）。
 * nameOf 由调用方提供（工作流名 / 控制节点名），弹窗直接展示。
 */
export interface CanvasDiff {
  added: string[]
  removed: string[]
  modified: string[]
  edgeChanged: boolean
}

/** 循环体控制配置序列化（body 一并序列化，体内增删会体现在 adjusted 里） */
function controlKeyOf(node: ProjectCanvasNode): string {
  return JSON.stringify(node.control ?? null)
}

export function diffCanvases(
  base: ProjectCanvas | null,
  next: ProjectCanvas,
  nameOf: (node: ProjectCanvasNode) => string
): CanvasDiff {
  const diff: CanvasDiff = { added: [], removed: [], modified: [], edgeChanged: false }
  const baseNodes = base?.nodes ?? []
  const baseByKey = new Map(baseNodes.map((node) => [node.nodeKey, node]))
  const nextByKey = new Map(next.nodes.map((node) => [node.nodeKey, node]))

  for (const node of next.nodes) {
    const prev = baseByKey.get(node.nodeKey)
    if (!prev) {
      diff.added.push(nameOf(node))
      continue
    }
    const changed =
      prev.kind !== node.kind ||
      (node.kind === 'workflow' && prev.workflowId !== node.workflowId) ||
      (node.kind === 'control' && controlKeyOf(prev) !== controlKeyOf(node))
    if (changed) diff.modified.push(nameOf(node))
  }
  for (const node of baseNodes) {
    if (!nextByKey.has(node.nodeKey)) diff.removed.push(nameOf(node))
  }

  const edgeKey = (canvas: ProjectCanvas): string =>
    canvas.edges
      .map((edge) => `${edge.source}[${edge.sourceHandle}]→${edge.target}[${edge.targetHandle}]`)
      .sort()
      .join('|')
  diff.edgeChanged = edgeKey(base ?? { nodes: [], edges: [] }) !== edgeKey(next)
  return diff
}

export function canvasDiffHasChanges(diff: CanvasDiff): boolean {
  return diff.added.length > 0 || diff.modified.length > 0 || diff.removed.length > 0 || diff.edgeChanged
}
