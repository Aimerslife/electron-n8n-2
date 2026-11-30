import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  canvasDiffHasChanges,
  diffCanvases,
  diffGraphs,
  graphDiffHasChanges,
  type CanvasDiff,
  type GraphDiff
} from '../src/renderer/src/lib/ai-diff'
import type { ProjectCanvas, ProjectCanvasNode, WorkflowGraph } from '../src/shared/types'

type GNode = { id: string; type: string; name: string; config?: Record<string, unknown> }
type GEdge = { source: string; target: string; sourceHandle?: string; targetHandle?: string }

const graph = (nodes: GNode[], edges: GEdge[] = []): WorkflowGraph =>
  ({ nodes, edges }) as unknown as WorkflowGraph

const canvasNode = (overrides: Partial<ProjectCanvasNode> & { nodeKey: string }): ProjectCanvasNode =>
  ({ kind: 'workflow', projectId: null, versionId: 'v1', position: { x: 0, y: 0 }, ...overrides }) as ProjectCanvasNode

const canvas = (nodes: ProjectCanvasNode[], edges: Array<{ source: string; target: string; sourceHandle?: string; targetHandle?: string }> = []): ProjectCanvas =>
  ({ nodes, edges }) as unknown as ProjectCanvas

test('diffGraphs：base 为 null → 全部节点算新增，有边即 edgeChanged', () => {
  const diff = diffGraphs(null, graph([{ id: 'a', type: 'script.js', name: '甲' }], [{ source: 'a', target: 'a' }]))
  assert.deepEqual(diff.added, ['甲'])
  assert.equal(diff.edgeChanged, true)
})

test('diffGraphs：完全一致 → keptCount 命中、零变更', () => {
  const g = graph(
    [
      { id: 'a', type: 'script.js', name: '甲', config: { code: 'return 1' } },
      { id: 'b', type: 'script.js', name: '乙', config: { code: 'return 2' } }
    ],
    [{ source: 'a', target: 'b' }]
  )
  const diff = diffGraphs(g, JSON.parse(JSON.stringify(g)))
  assert.deepEqual({ added: diff.added, modified: diff.modified, removed: diff.removed }, { added: [], modified: [], removed: [] })
  assert.equal(diff.keptCount, 2)
  assert.equal(diff.edgeChanged, false)
  assert.equal(graphDiffHasChanges(diff), false)
})

test('diffGraphs：同 type 节点 config 变化 → 调整；新增与删除分开计', () => {
  const base = graph([
    { id: 'a', type: 'script.js', name: '甲', config: { code: 'old' } },
    { id: 'b', type: 'script.js', name: '乙', config: { code: 'keep' } }
  ])
  const next = graph([
    { id: 'a', type: 'script.js', name: '甲', config: { code: 'new' } },
    { id: 'b', type: 'script.js', name: '乙', config: { code: 'keep' } },
    { id: 'c', type: 'http.request', name: '丙', config: { url: '/x' } }
  ])
  const diff = diffGraphs(base, next)
  assert.deepEqual(diff.modified, ['甲'])
  assert.deepEqual(diff.added, ['丙'])
  assert.deepEqual(diff.removed, [])
  assert.equal(diff.keptCount, 1)
  assert.equal(graphDiffHasChanges(diff), true)
})

test('diffGraphs：贪心配对 exact 优先——config 相同节点先出现时只调整变更节点', () => {
  const base = graph([
    { id: 'a', type: 'script.js', name: '甲', config: { code: 'same' } },
    { id: 'b', type: 'script.js', name: '乙', config: { code: 'old' } }
  ])
  const next = graph([
    { id: 'a', type: 'script.js', name: '甲', config: { code: 'same' } },
    { id: 'b', type: 'script.js', name: '乙', config: { code: 'new' } }
  ])
  const diff = diffGraphs(base, next)
  assert.deepEqual(diff.modified, ['乙']) // 甲 exact 命中保留，乙按 sameType 配对算调整
  assert.equal(diff.keptCount, 1)
  // 顺序敏感性（实现特性）：next 顺序反过来时，乙先消耗掉 config 相同的甲槽位，
  // 甲被误报为调整——diff 仅作弹窗预览参考，不影响落库正确性
  const reversed = diffGraphs(base, graph(next.nodes.slice().reverse()))
  assert.deepEqual(reversed.modified, ['乙', '甲'])
})

test('diffGraphs：节点 id 全变但 type/config 相同（重排）→ 不误报连线变化', () => {
  const base = graph(
    [
      { id: 'old1', type: 'script.js', name: '甲', config: { code: '1' } },
      { id: 'old2', type: 'script.js', name: '乙', config: { code: '2' } }
    ],
    [{ source: 'old1', target: 'old2' }]
  )
  const next = graph(
    [
      { id: 'new1', type: 'script.js', name: '甲', config: { code: '1' } },
      { id: 'new2', type: 'script.js', name: '乙', config: { code: '2' } }
    ],
    [{ source: 'new1', target: 'new2' }]
  )
  const diff = diffGraphs(base, next)
  assert.equal(diff.keptCount, 2)
  assert.equal(diff.edgeChanged, false) // 端点归一到 type 序列：script.js→script.js 相同
})

test('diffGraphs：连线真的变了 → edgeChanged（节点全保留仅边增）', () => {
  const nodes = [
    { id: 'a', type: 'script.js', name: '甲', config: {} },
    { id: 'b', type: 'script.js', name: '乙', config: {} }
  ]
  const diff = diffGraphs(graph(nodes, []), graph(nodes, [{ source: 'a', target: 'b' }]))
  assert.equal(diff.edgeChanged, true)
  assert.equal(graphDiffHasChanges(diff as GraphDiff), true)
})

test('diffCanvases：nodeKey 精确配对——增删改与 position 移动语义', () => {
  const base = canvas([
    canvasNode({ nodeKey: 'n1', workflowId: 'wf1', position: { x: 0, y: 0 } }),
    canvasNode({ nodeKey: 'n2', workflowId: 'wf2' }),
    canvasNode({ nodeKey: 'n3', kind: 'control', control: { type: 'for', items: 'run.items', body: [] } } as Partial<ProjectCanvasNode>)
  ])
  const next = canvas([
    canvasNode({ nodeKey: 'n1', workflowId: 'wf1', position: { x: 999, y: 999 } }), // 仅移动 → 不算
    canvasNode({ nodeKey: 'n2', workflowId: 'wf-changed' }), // 引用变了 → 调整
    canvasNode({ nodeKey: 'n3', kind: 'control', control: { type: 'for', items: 'run.items', body: [{ id: 'b1' }] } } as Partial<ProjectCanvasNode>), // 循环体变了 → 调整
    canvasNode({ nodeKey: 'n4', workflowId: 'wf3' }) // 新增
  ])
  const diff = diffCanvases(base, next, (n) => n.nodeKey)
  assert.deepEqual(diff.added, ['n4'])
  assert.deepEqual(diff.removed, [])
  assert.deepEqual(diff.modified, ['n2', 'n3'])
  assert.equal(diff.edgeChanged, false)
})

test('diffCanvases：base 节点被删 → removed；连线（含 handle）变化 → edgeChanged', () => {
  const base = canvas(
    [canvasNode({ nodeKey: 'n1', workflowId: 'wf1' }), canvasNode({ nodeKey: 'n2', workflowId: 'wf2' })],
    [{ source: 'n1', target: 'n2', sourceHandle: 'result', targetHandle: 'input' }]
  )
  const next = canvas(
    [canvasNode({ nodeKey: 'n1', workflowId: 'wf1' })],
    [{ source: 'n1', target: 'n1', sourceHandle: 'result', targetHandle: 'input' }]
  )
  const diff = diffCanvases(base, next, (n) => n.nodeKey)
  assert.deepEqual(diff.removed, ['n2'])
  assert.equal(diff.edgeChanged, true)
  assert.equal(canvasDiffHasChanges(diff as CanvasDiff), true)
})

test('diffCanvases：base 为 null → 全部算新增且视为有边变化（若 next 有边）', () => {
  const next = canvas([canvasNode({ nodeKey: 'n1', workflowId: 'wf1' })], [{ source: 'n1', target: 'n1' }])
  const diff = diffCanvases(null, next, (n) => n.nodeKey)
  assert.deepEqual(diff.added, ['n1'])
  assert.equal(diff.edgeChanged, true)
})
