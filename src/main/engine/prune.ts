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

export function pruneGraphToAncestors(graph: WorkflowGraph, stopAtNodeKey: string): WorkflowGraph {
  if (!graph.nodes.some((node) => node.id === stopAtNodeKey)) {
    throw new Error(`执行目标节点不存在：${stopAtNodeKey}（画布可能已改动，请重试）`)
  }

  const incoming = new Map<string, string[]>()
  for (const edge of graph.edges) {
    const list = incoming.get(edge.target) ?? []
    list.push(edge.source)
    incoming.set(edge.target, list)
  }

  const keep = new Set<string>([stopAtNodeKey])
  const queue = [stopAtNodeKey]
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
