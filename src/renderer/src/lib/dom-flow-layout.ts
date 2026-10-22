/**
 * DOM 结构图的树形布局（竖向）。
 *
 * 只排「当前可见」的子树（展开/折叠状态由面板维护），因此节点数始终在可渲染范围内。
 * 两种形态：
 *  - layered：竖向分层树，根在顶部，子节点向下展开，父节点水平居中于子节点块；
 *  - compact：竖向缩进树，每行一个块，靠缩进表达层级，适合窄面板快速浏览。
 */

export const DOM_NODE_WIDTH = 184
export const DOM_NODE_HEIGHT = 56

export type DomLayoutMode = 'layered' | 'compact'

export interface DomLayoutNode {
  key: string
  /** 父节点 key；根为 null */
  parentKey: string | null
}

export interface DomLayoutOptions {
  mode?: DomLayoutMode
  nodeWidth?: number
  nodeHeight?: number
  gapX?: number
  gapY?: number
  /** compact 模式每层缩进 */
  indent?: number
}

export function layoutDomNodes(
  nodes: DomLayoutNode[],
  options: DomLayoutOptions = {}
): Map<string, { x: number; y: number }> {
  const mode = options.mode ?? 'layered'
  const nodeWidth = options.nodeWidth ?? DOM_NODE_WIDTH
  const nodeHeight = options.nodeHeight ?? DOM_NODE_HEIGHT
  const gapX = options.gapX ?? 20
  // 竖向树层间留足空间：连线要有「向下延展」的长度，不能挤成一团
  const unitY = nodeHeight + (options.gapY ?? 56)
  const compactUnitY = nodeHeight + 14
  const indent = options.indent ?? 20

  const positions = new Map<string, { x: number; y: number }>()
  const byKey = new Map(nodes.map((node) => [node.key, node]))
  const children = new Map<string, DomLayoutNode[]>()

  for (const node of nodes) {
    if (!node.parentKey || !byKey.has(node.parentKey)) continue
    const list = children.get(node.parentKey) ?? []
    list.push(node)
    children.set(node.parentKey, list)
  }

  const roots = nodes.filter((node) => !node.parentKey || !byKey.has(node.parentKey))

  if (mode === 'compact') {
    let row = 0
    const visit = (node: DomLayoutNode, depth: number): void => {
      positions.set(node.key, { x: depth * indent, y: row * compactUnitY })
      row += 1
      children.get(node.key)?.forEach((child) => visit(child, depth + 1))
    }
    roots.forEach((root) => visit(root, 0))
    return positions
  }

  // layered：叶子各占一个横向槽位，父节点落在首尾子节点的中点（竖向树的标准形态）
  let slot = 0
  const place = (node: DomLayoutNode, depth: number): number => {
    const kids = children.get(node.key) ?? []
    let x: number
    if (!kids.length) {
      x = slot * (nodeWidth + gapX)
      slot += 1
    } else {
      const childXs = kids.map((child) => place(child, depth + 1))
      x = (childXs[0] + childXs[childXs.length - 1]) / 2
    }
    positions.set(node.key, { x, y: depth * unitY })
    return x
  }
  roots.forEach((root) => place(root, 0))

  return positions
}
