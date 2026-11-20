/**
 * 「执行到此为止」的图裁剪：保留目标节点及其全部上游（祖先闭包），删掉其余节点与边。
 *
 * 为什么裁图而不是让引擎中途刹车：裁完就是一张合法的 DAG，调度、事件、运行记录
 * 天然只含子图 —— 不需要给 runner 加「到点即停」的特殊语义，也不存在下游缺输入的歧义。
 *
 * 独立成纯函数模块：运行服务拉着一串重依赖（Electron / 数据库），测试进程加载不动；
 * 裁剪逻辑本身只吃图数据，抽出来才能进引擎单测（tests/engine-runner.test.ts）。
 */
import type { WorkflowGraph } from '@shared/types'

/** 配置式循环体里的节点：只关心定位，字段按需读取 */
type BodyNode = { id?: string; type?: string; config?: { body?: { nodes?: BodyNode[] } } }

/** 在循环体（含嵌套循环体）里找目标节点的归属循环节点 id */
function ownerLoopId(nodes: BodyNode[], targetId: string): string | null {
  for (const node of nodes) {
    if (node.type !== 'flow.loop') continue
    const bodyNodes = node.config?.body?.nodes ?? []
    if (bodyNodes.some((child) => child.id === targetId)) return node.id ?? null
    const nested = ownerLoopId(bodyNodes, targetId)
    if (nested) return nested
  }
  return null
}

/**
 * 「执行到此」的目标解析。
 *
 * 配置式循环体（`flow.loop` 的 `config.body.nodes`）里的节点不在顶层图里，
 * 直接拿它的 key 去裁剪会报「执行目标节点不存在」。体内节点无法脱离循环单独跑，
 * 但「执行到此」的诉求就是跑到它所在的那一步，所以退到所属循环节点：
 * 裁剪成「循环节点 + 其上游」，循环体随之整体执行。
 */
export function resolveStopNodeKey(graph: WorkflowGraph, stopAtNodeKey: string): string {
  if (graph.nodes.some((node) => node.id === stopAtNodeKey)) return stopAtNodeKey
  // 项目画布用复合键定位体内节点（`循环节点key//内部节点key`）：
  // 顶层图里没有这个 id，退到复合键的循环节点前缀，体内子图由循环执行器再裁。
  const sep = stopAtNodeKey.indexOf('//')
  if (sep > 0) {
    const owner = stopAtNodeKey.slice(0, sep)
    if (graph.nodes.some((node) => node.id === owner)) return owner
  }
  return ownerLoopId(graph.nodes as BodyNode[], stopAtNodeKey) ?? stopAtNodeKey
}

export function pruneGraphToAncestors(graph: WorkflowGraph, stopAtNodeKey: string): WorkflowGraph {
  const target = resolveStopNodeKey(graph, stopAtNodeKey)
  if (!graph.nodes.some((node) => node.id === target)) {
    throw new Error(`执行目标节点不存在：${stopAtNodeKey}（画布可能已改动，请重试）`)
  }

  const incoming = new Map<string, string[]>()
  for (const edge of graph.edges) {
    const list = incoming.get(edge.target) ?? []
    list.push(edge.source)
    incoming.set(edge.target, list)
  }

  const keep = new Set<string>([target])
  const queue = [target]
  while (queue.length) {
    const key = queue.shift()!
    for (const parent of incoming.get(key) ?? []) {
      if (!keep.has(parent)) {
        keep.add(parent)
        queue.push(parent)
      }
    }
  }

  return {
    nodes: graph.nodes.filter((node) => keep.has(node.id)),
    edges: graph.edges.filter((edge) => keep.has(edge.source) && keep.has(edge.target))
  }
}
