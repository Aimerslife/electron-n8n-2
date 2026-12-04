/**
 * 引擎核心（runner.ts）单元测试：拓扑调度、失败剪枝、失败策略、重试、超时、
 * 暂停门、分支/循环编排、浏览器节点串行锁、中止语义。
 *
 * 只注册 mock 执行器，不碰 Electron / 数据库 / 真浏览器 ——
 * runner 对执行器的依赖只有 registry 查表，mock 即可覆盖全部调度逻辑。
 * 文档第 9 章「引擎层单测覆盖率 ≥ 70%」的主体就是这里。
 */
import assert from 'node:assert/strict'
import os from 'node:os'
import { registry, type NodeOutput, type RunContext } from '../src/main/engine/registry'
import { pruneGraphToAncestors, resolveStopNodeKey } from '../src/main/engine/prune'
import {
  dropEntryRoot,
  dropOutRoot,
  migrateCustomNodeDef,
  migrateProjectCanvas,
  migrateWorkflowGraph,
  swapCodeRoots,
  swapTemplateRoots
} from '../src/main/store/expr-migration'
import { PauseGate, runGraph } from '../src/main/engine/runner'
import { resolvePinnedOutputs, stripStoredSentinels } from '../src/main/engine/pinned'
import { resolveTemplate } from '../src/main/engine/template'
import { setVarsExecutor } from '../src/main/engine/executors/vars'
import { branchExecutor } from '../src/main/engine/executors/flow'
import { aiChatExecutor } from '../src/main/engine/executors/ai'
import type { WorkflowEdge, WorkflowNode } from '../src/shared/types'

/* ---------------- 测试基建 ---------------- */

const results: Array<{ name: string; error?: string }> = []
let failedCount = 0

async function test(name: string, fn: () => Promise<void>): Promise<void> {
  resetMocks() // mock 计数/时间戳按 type 全局记录，用例间必须清空
  try {
    await fn()
    results.push({ name })
    console.log(`  ok  ${name}`)
  } catch (error) {
    failedCount += 1
    const message = error instanceof Error ? error.message : String(error)
    results.push({ name, error: message })
    console.error(`FAIL  ${name}\n      ${message}`)
  }
}

/** signal 感知的 sleep：中止时立即 reject，模拟真实执行器被取消 */
function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('已中止'))
      return
    }
    const timer = setTimeout(resolve, ms)
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        reject(new Error('已中止'))
      },
      { once: true }
    )
  })
}

interface Span {
  start: number
  end: number
}

/** mock 执行器：记录每次执行的区间与输入，sleep 可配置 */
const spans = new Map<string, Span[]>()
const receivedInputs = new Map<string, unknown[]>()
const attempts = new Map<string, number>()

function registerMock(
  type: string,
  opts: {
    sleepMs?: number
    failFirst?: number
    output?: (ctx: RunContext) => NodeOutput
    failMessage?: string
  } = {}
): void {
  attempts.set(type, 0)
  spans.set(type, [])
  receivedInputs.set(type, [])
  registry.register({
    type,
    run: async (ctx: RunContext) => {
      const key = type
      attempts.set(key, (attempts.get(key) ?? 0) + 1)
      const list = receivedInputs.get(key)!
      list.push(ctx.inputs)
      const spanList = spans.get(key)!
      const span: Span = { start: Date.now(), end: 0 }
      spanList.push(span)
      const times = attempts.get(key)!
      // failMessage 给定即失败；failFirst 限定只前 N 次失败（flaky 场景）
      const shouldFail =
        opts.failMessage !== undefined && (!opts.failFirst || times <= opts.failFirst)
      if (shouldFail) {
        span.end = Date.now()
        throw new Error(opts.failMessage ?? `${type} 第 ${times} 次执行失败`)
      }
      if (opts.sleepMs) await sleepWithSignal(opts.sleepMs, ctx.signal)
      span.end = Date.now()
      return opts.output ? opts.output(ctx) : { out: ctx.inputs.input ?? null }
    }
  })
}

/** 用例间隔离：mock 的计数与时间戳都是按 type 全局记的，不清空会互相污染 */
function resetMocks(): void {
  for (const key of attempts.keys()) attempts.set(key, 0)
  for (const key of spans.keys()) spans.set(key, [])
  for (const key of receivedInputs.keys()) receivedInputs.set(key, [])
}

registerMock('test.echo')
registerMock('test.slow', { sleepMs: 120 })
registerMock('test.fail', { failMessage: 'test.fail 永远失败' })
registerMock('test.flaky', { failFirst: 2, failMessage: '前两次失败' })
registerMock('browser.mock', { sleepMs: 80 })
// 分支/循环执行器 mock：真实求值逻辑在 executors/flow，这里只提供引擎需要的控制信号。
// 类型沿用真实类型名（flow.loop 的子图重跑是引擎特判，类型名必须对得上）。
registerMock('flow.branch', {
  output: () => ({ value: true, __active: ['true'] })
})
registerMock('flow.loop', {
  output: () => ({ items: [1, 2, 3] })
})

let nodeSeq = 0
function node(type: string, name?: string): WorkflowNode {
  nodeSeq += 1
  return {
    id: `n${nodeSeq}`,
    type,
    name: name ?? type,
    position: { x: 0, y: 0 },
    config: {}
  } as WorkflowNode
}

function edge(source: WorkflowNode, target: WorkflowNode, sourceHandle?: string): WorkflowEdge {
  return {
    id: `e-${source.id}-${sourceHandle ?? 'out'}-${target.id}`,
    source: source.id,
    target: target.id,
    sourceHandle: sourceHandle ?? null
  } as WorkflowEdge
}

function baseOpts(nodes: WorkflowNode[], edges: WorkflowEdge[]) {
  const events: Array<{ type: string; nodeKey: string | null; status: string | null }> = []
  const logs: string[] = []
  return {
    opts: {
      runId: `run-${Math.random().toString(36).slice(2)}`,
      workflowId: null,
      projectId: null,
      workflowName: '测试运行',
      graph: { nodes, edges },
      workspaceDir: os.tmpdir(),
      downloadDir: os.tmpdir(),
      defaultTimeoutMs: 5000,
      headless: true,
      onEvent: (event: { type: string; nodeKey?: string; status?: string }) =>
        events.push({
          type: event.type,
          nodeKey: event.nodeKey ?? null,
          status: event.status ?? null
        }),
      onNodeLog: (nodeId: string, nodeName: string, message: string) =>
        logs.push(`${nodeName}: ${message}`)
    },
    events,
    logs
  }
}

function overlaps(a: Span, b: Span): boolean {
  return a.start < b.end && b.start < a.end
}

console.log('\n=== 引擎核心 runner.ts ===\n')

/* ---------------- 拓扑调度 ---------------- */

await test('线性图：按拓扑顺序串行执行，全部成功', async () => {
  const a = node('test.echo', 'A')
  const b = node('test.echo', 'B')
  const c = node('test.echo', 'C')
  const { opts } = baseOpts([a, b, c], [edge(a, b), edge(b, c)])
  const result = await runGraph(opts)
  assert.equal(result.status, 'success')
  assert.deepEqual(result.nodeStatuses, { [a.id]: 'success', [b.id]: 'success', [c.id]: 'success' })
  // 数据沿边传递：C 的输入是 B 的输出 {out:{out:null}}（A 输入 null → A 输出 {out:null} → B 输出 {out:{out:null}}）
  assert.deepEqual((result.nodeOutputs[c.id] as NodeOutput).out, { out: { out: null } })
})

await test('并行：concurrency=2 时无依赖节点执行区间重叠', async () => {
  const a = node('test.slow', 'A')
  const b = node('test.slow', 'B')
  const { opts } = baseOpts([a, b], [])
  const started = Date.now()
  const result = await runGraph({ ...opts, concurrency: 2 })
  assert.equal(result.status, 'success')
  const [sa, sb] = spans.get('test.slow')!
  assert.ok(overlaps(sa, sb), `应为并行执行：A=${JSON.stringify(sa)} B=${JSON.stringify(sb)}`)
  assert.ok(Date.now() - started < 220, '并行时总耗时应接近单个节点而非两倍')
})

await test('并行：concurrency=1（默认）时无依赖节点串行', async () => {
  const a = node('test.slow', 'A')
  const b = node('test.slow', 'B')
  const { opts } = baseOpts([a, b], [])
  const result = await runGraph(opts)
  assert.equal(result.status, 'success')
  const [sa, sb] = spans.get('test.slow')!
  assert.ok(!overlaps(sa, sb), '默认串行：区间不应重叠')
})

await test('运行节奏：nodeIntervalMs 在相邻批次之间插入缓冲', async () => {
  const a = node('test.echo', 'A')
  const b = node('test.echo', 'B')
  const c = node('test.echo', 'C')
  const { opts } = baseOpts([a, b, c], [])
  const result = await runGraph({ ...opts, concurrency: 1, nodeIntervalMs: 200 })
  assert.equal(result.status, 'success')
  const [sa, sb, sc] = spans.get('test.echo')!
  // setTimeout 只会晚点不会早点：实际间隔 >= 200ms，给 50ms 抖动余量
  assert.ok(sb.start - sa.end >= 150, `批次 1→2 应有缓冲：${sb.start - sa.end}ms`)
  assert.ok(sc.start - sb.end >= 150, `批次 2→3 应有缓冲：${sc.start - sb.end}ms`)
})

await test('运行节奏：nodeIntervalMs=0 保持零间隔（旧行为）', async () => {
  const a = node('test.echo', 'A')
  const b = node('test.echo', 'B')
  const { opts } = baseOpts([a, b], [])
  const result = await runGraph({ ...opts, concurrency: 1, nodeIntervalMs: 0 })
  assert.equal(result.status, 'success')
  const [sa, sb] = spans.get('test.echo')!
  assert.ok(sb.start - sa.end < 120, `不间隔时紧挨执行：${sb.start - sa.end}ms`)
})

await test('运行节奏：loopIntervalMs 在循环轮次之间插入缓冲', async () => {
  const body = node('test.echo', '体内')
  const loop = node('flow.loop', '循环')
  loop.config = { items: 'run', body: { nodes: [body], edges: [] } }
  const { opts } = baseOpts([loop], [])
  const result = await runGraph({ ...opts, loopIntervalMs: 200 })
  assert.equal(result.status, 'success')
  const list = spans.get('test.echo')!
  assert.equal(list.length, 3, '循环 3 项')
  // 第一轮立即开始，第二轮起每轮之间有缓冲
  assert.ok(list[1].start - list[0].end >= 150, `轮次 1→2 应有缓冲：${list[1].start - list[0].end}ms`)
  assert.ok(list[2].start - list[1].end >= 150, `轮次 2→3 应有缓冲：${list[2].start - list[1].end}ms`)
})

await test('菱形依赖：汇合点等待两条支路全部完成才开始', async () => {
  const a = node('test.echo', 'A')
  const b = node('test.slow', 'B')
  const c = node('test.echo', 'C')
  const d = node('test.echo', 'D')
  const { opts } = baseOpts([a, b, c, d], [edge(a, b), edge(a, c), edge(b, d), edge(c, d)])
  const result = await runGraph(opts)
  assert.equal(result.status, 'success')
  const [sa] = spans.get('test.echo')!.slice(0, 1)
  const [sb] = spans.get('test.slow')!
  const [, sc] = spans.get('test.echo')!.slice(1)
  const [sd] = spans.get('test.echo')!.slice(2)
  assert.ok(sb.start >= sa.end, 'B 应在 A 之后开始')
  assert.ok(sd.start >= sb.end && sd.start >= sc.end, 'D 必须等 B、C 都结束：D 入边才放行入度')
})

await test('环：死环节点落 skipped 不死锁，环外节点照常执行', async () => {
  // A→B→A 组成无入口的强连通分量：Kahn 凑不出入度 0，调度循环直接跳过它们
  const ra = node('test.echo', 'RA')
  const rb = node('test.echo', 'RB')
  const ok = node('test.slow', 'OK')
  const { opts } = baseOpts([ra, rb, ok], [edge(ra, rb), edge(rb, ra)])
  const result = await runGraph(opts)
  assert.equal(result.status, 'success', '死环不是失败：没有节点报错，只是不可达')
  assert.equal(result.nodeStatuses[ok.id], 'success', '环外节点不受影响')
  assert.equal(result.nodeStatuses[ra.id], 'skipped')
  assert.equal(result.nodeStatuses[rb.id], 'skipped')
  assert.equal(result.error, null)
})

/* ---------------- 浏览器节点串行锁 ---------------- */

await test('并行：browser.* 节点仍串行（共享页面会话不可并发操作）', async () => {
  const a = node('browser.mock', 'BA')
  const b = node('browser.mock', 'BB')
  const { opts } = baseOpts([a, b], [])
  const result = await runGraph({ ...opts, concurrency: 4 })
  assert.equal(result.status, 'success')
  const [sa, sb] = spans.get('browser.mock')!
  assert.ok(!overlaps(sa, sb), `浏览器节点必须串行：${JSON.stringify(sa)} vs ${JSON.stringify(sb)}`)
})

await test('并行：browser 节点串行不阻塞同批次非浏览器节点', async () => {
  const ba = node('browser.mock', 'BA')
  const echo = node('test.slow', 'E')
  const { opts } = baseOpts([ba, echo], [])
  const result = await runGraph({ ...opts, concurrency: 2 })
  assert.equal(result.status, 'success')
  const [sb] = spans.get('browser.mock')!
  const [se] = spans.get('test.slow')!
  assert.ok(overlaps(sb, se), '非浏览器节点应与浏览器节点并行')
})

/* ---------------- 失败剪枝与失败策略 ---------------- */

await test('continue-independent（默认）：失败节点下游跳过，无依赖分支继续', async () => {
  const bad = node('test.fail', 'BAD')
  const downstream = node('test.echo', 'D')
  const independent = node('test.slow', 'I')
  const { opts, logs } = baseOpts([bad, downstream, independent], [edge(bad, downstream)])
  const result = await runGraph({ ...opts, concurrency: 3 })
  assert.equal(result.status, 'failed')
  assert.equal(result.nodeStatuses[bad.id], 'failed')
  assert.equal(result.nodeStatuses[downstream.id], 'skipped')
  assert.equal(result.nodeStatuses[independent.id], 'success', '无依赖分支应继续执行')
  assert.ok(result.error, '应有 firstError')
  assert.equal(result.error!.nodeKey, bad.id)
  assert.ok(logs.some((log) => log.includes('test.fail 永远失败')))
})

await test('fail-fast：失败即停，未执行节点落 skipped，运行记 failed', async () => {
  const bad = node('test.fail', 'BAD')
  const okPeer = node('test.slow', 'PEER')
  const fromBad = node('test.echo', 'DB')
  const fromOk = node('test.echo', 'DO')
  const { opts, events } = baseOpts([bad, okPeer, fromBad, fromOk], [
    edge(bad, fromBad),
    edge(okPeer, fromOk)
  ])
  const result = await runGraph({
    ...opts,
    concurrency: 2,
    failurePolicy: 'fail-fast'
  })
  assert.equal(result.status, 'failed', 'fail-fast 的运行应记为 failed 而非 stopped')
  assert.equal(result.nodeStatuses[bad.id], 'failed')
  assert.equal(result.nodeStatuses[okPeer.id], 'success', '同批次已完成的节点状态如实保留')
  assert.equal(result.nodeStatuses[fromBad.id], 'skipped')
  assert.equal(result.nodeStatuses[fromOk.id], 'skipped', '调度已中止，未开始的节点不执行')
  assert.equal(result.error?.nodeKey, bad.id)
  // 兜底收口必须给所有 pending 节点发出 skipped 事件，不留中间态
  assert.ok(
    events.some((event) => event.type === 'node:failed' && event.status === 'skipped'),
    '应有 skipped 事件'
  )
})

/* ---------------- stopAtNodeKey 剪枝（engine/prune.ts） ---------------- */

await test('剪枝：保留目标节点及其全部上游，下游与无关分支裁掉', async () => {
  const a = node('test.echo', 'A')
  const b = node('test.echo', 'B')
  const c = node('test.echo', 'C')
  const d = node('test.echo', 'D')
  const x = node('test.echo', 'X')
  const y = node('test.echo', 'Y')
  const pruned = pruneGraphToAncestors(
    { nodes: [a, b, c, d, x, y], edges: [edge(a, b), edge(b, c), edge(c, d), edge(x, y)] },
    c.id
  )
  assert.deepEqual(
    pruned.nodes.map((n) => n.id).sort(),
    [a.id, b.id, c.id].sort(),
    '只保留 C 与其祖先 A、B'
  )
  assert.deepEqual(
    pruned.edges.map((e) => e.id).sort(),
    [edge(a, b).id, edge(b, c).id].sort(),
    '边随节点裁剪：A→B、B→C 保留，其余裁掉'
  )
})

await test('剪枝：多上游汇聚时所有祖先闭包都保留', async () => {
  const a = node('test.echo', 'A')
  const b = node('test.echo', 'B')
  const c = node('test.echo', 'C')
  const pruned = pruneGraphToAncestors(
    { nodes: [a, b, c], edges: [edge(a, c), edge(b, c)] },
    c.id
  )
  assert.equal(pruned.nodes.length, 3, '汇聚点的两条上游都要保留')
  assert.equal(pruned.edges.length, 2)
})

await test('剪枝：目标节点不存在时报错并带上节点 key', async () => {
  const a = node('test.echo', 'A')
  assert.throws(
    () => pruneGraphToAncestors({ nodes: [a], edges: [] }, 'ghost'),
    /执行目标节点不存在：ghost/
  )
})

await test('剪枝：目标是循环体内部节点时退到所属循环节点', async () => {
  const loop = node('flow.loop', 'L')
  loop.config = {
    items: 'run',
    body: { nodes: [{ id: 'body_1', type: 'test.echo', name: '行数获取' }], edges: [] }
  }
  const a = node('test.echo', 'A')
  const graph = { nodes: [a, loop], edges: [edge(a, loop)] }

  assert.equal(resolveStopNodeKey(graph, 'body_1'), loop.id, '体内节点解析到循环节点')
  assert.equal(resolveStopNodeKey(graph, a.id), a.id, '顶层节点原样返回')

  const pruned = pruneGraphToAncestors(graph, 'body_1')
  assert.deepEqual(pruned.nodes.map((item) => item.id).sort(), [a.id, loop.id].sort())
  assert.equal(pruned.edges.length, 1)
  const keptBody = (pruned.nodes.find((item) => item.id === loop.id)?.config as { body?: { nodes?: unknown[] } })
  assert.equal(keptBody?.body?.nodes?.length, 1, '循环体配置不能被裁掉')
})

await test('剪枝 × 调度：裁剪后的子图喂给 runner，下游不执行', async () => {
  const a = node('test.echo', 'A')
  const b = node('test.echo', 'B')
  const c = node('test.echo', 'C')
  const graph = { nodes: [a, b, c], edges: [edge(a, b), edge(b, c)] }
  const { opts } = baseOpts(graph.nodes, graph.edges)
  const result = await runGraph({ ...opts, graph: pruneGraphToAncestors(graph, b.id) })
  assert.equal(result.status, 'success')
  assert.equal(result.nodeStatuses[c.id], undefined, 'C 已被裁出子图，状态表里不存在')
  assert.equal(attempts.get('test.echo'), 2, '只执行 A、B（执行到此为止）')
})

await test('执行到此：目标是循环体内部节点时，体内后续节点不执行', async () => {
  const b1 = { id: 'b1', type: 'test.echo', name: '体内1', position: { x: 0, y: 0 }, config: {} } as WorkflowNode
  const b2 = { id: 'b2', type: 'test.echo', name: '体内2', position: { x: 0, y: 0 }, config: {} } as WorkflowNode
  const loop = node('flow.loop', '循环')
  loop.config = {
    items: 'run',
    body: { nodes: [b1, b2], edges: [{ id: 'be1', source: 'b1', target: 'b2' }] }
  }
  const { opts, events } = baseOpts([loop], [])
  const result = await runGraph({ ...opts, stopAtNodeKey: 'b1' })
  assert.equal(result.status, 'success')
  const started = events.filter((item) => item.type === 'node:start').map((item) => item.nodeKey)
  assert.ok(started.includes('b1'), '体内目标节点执行')
  assert.ok(!started.includes('b2'), '目标后面的体内节点不执行')
})

await test('执行到此：目标在循环体内时只跑第一个迭代项，不循环全部数据', async () => {
  const b1 = { id: 'b1', type: 'test.echo', name: '体内1', position: { x: 0, y: 0 }, config: {} } as WorkflowNode
  const loop = node('flow.loop', '循环')
  loop.config = { items: 'run', body: { nodes: [b1], edges: [] } }
  const { opts } = baseOpts([loop], [])
  const result = await runGraph({ ...opts, stopAtNodeKey: 'b1' })
  assert.equal(result.status, 'success', result.error?.message)
  assert.equal(attempts.get('test.echo'), 1, '循环体只执行一轮（调试语义），不再逐项跑完全部 items')
  const done = (
    result.nodeOutputs[loop.id] as { done?: { count: number; items: Array<{ index?: number }> } }
  ).done
  assert.equal(done?.count, 1)
  assert.equal(done?.items[0]?.index, 0, '保留原始轮次序号')
})

await test('执行到此：循环目标后面的节点不执行，循环只跑第一项', async () => {
  const up = node('test.echo', 'UP')
  const b1 = { id: 'b1', type: 'test.echo', name: '体内1', position: { x: 0, y: 0 }, config: {} } as WorkflowNode
  const loop = node('flow.loop', '循环')
  loop.config = { items: 'run', body: { nodes: [b1], edges: [] } }
  const after = node('test.echo', 'AFTER')
  const { opts } = baseOpts([up, loop, after], [edge(up, loop), edge(loop, after, 'done')])
  // 对照组：不带 stopAtNodeKey，完整跑一遍（此前用例的计数也计入基线）
  const baselineBefore = attempts.get('test.echo') ?? 0
  await runGraph(opts)
  assert.equal(
    (attempts.get('test.echo') ?? 0) - baselineBefore,
    5,
    '无执行到此：上游 1 次 + 循环体 3 轮 + 下游 AFTER 1 次'
  )
  // 「执行到此」= 循环节点：生产路径会先顶层裁剪到「上游 + 循环」，AFTER 不会出现在图里
  const baseline = attempts.get('test.echo') ?? 0
  const result = await runGraph({ ...opts, graph: pruneGraphToAncestors(opts.graph, loop.id), stopAtNodeKey: loop.id })
  assert.equal(result.status, 'success', result.error?.message)
  const total = (attempts.get('test.echo') ?? 0) - baseline
  assert.equal(total, 2, `执行到此循环节点：上游 1 次 + 循环体仅 1 轮（实际 ${total}）`)
})

await test('执行到此：嵌套循环各自裁剪，内层目标后面的节点不执行', async () => {
  const bb1 = { id: 'bb1', type: 'test.echo', name: '内1', position: { x: 0, y: 0 }, config: {} } as WorkflowNode
  const bb2 = { id: 'bb2', type: 'test.echo', name: '内2', position: { x: 0, y: 0 }, config: {} } as WorkflowNode
  const inner = {
    id: 'inner',
    type: 'flow.loop',
    name: '内层循环',
    position: { x: 0, y: 0 },
    config: { items: 'run', body: { nodes: [bb1, bb2], edges: [{ id: 'be2', source: 'bb1', target: 'bb2' }] } }
  } as WorkflowNode
  const loop = node('flow.loop', '循环')
  loop.config = { items: 'run', body: { nodes: [inner], edges: [] } }
  const { opts, events } = baseOpts([loop], [])
  const result = await runGraph({ ...opts, stopAtNodeKey: 'bb1' })
  assert.equal(result.status, 'success')
  const started = events.filter((item) => item.type === 'node:start').map((item) => item.nodeKey)
  assert.ok(started.includes('bb1'), '内层目标节点执行')
  assert.ok(!started.includes('bb2'), '内层目标后面的节点不执行')
})

/* ---------------- run 作用域变量（局部变量语义） ---------------- */

await test('run 作用域：本图内已执行节点的输出累积，同名后写覆盖', async () => {
  registerMock('test.varA', { output: () => ({ a: 1, x: 'old' }) })
  registerMock('test.varB', { output: () => ({ b: 2, x: 'new' }) })
  registerMock('test.seeRun', {
    output: (ctx) => ({ got: resolveTemplate('{{run.a}}|{{run.b}}|{{run.x}}', ctx) })
  })
  const n1 = node('test.varA', 'A')
  const n2 = node('test.varB', 'B')
  const n3 = node('test.seeRun', 'C')
  const { opts } = baseOpts([n1, n2, n3], [edge(n1, n2), edge(n2, n3)])
  const result = await runGraph(opts)
  assert.equal(result.status, 'success')
  assert.equal(
    (result.nodeOutputs[n3.id] as { got: string }).got,
    '1|2|new',
    'C 能读到 A、B 的累积输出，同名字段取最近写入'
  )
})

await test('run 作用域：循环体是独立局部，外层 run 不可见且每轮重置', async () => {
  registerMock('test.outerVar', { output: () => ({ outerOnly: 'OUT' }) })
  registerMock('test.carry', { output: (ctx) => ({ carry: ctx.item }) })
  registerMock('test.bodySee', {
    output: (ctx) => ({
      outer: resolveTemplate('{{run.outerOnly}}', ctx) ?? 'MISS',
      carry: resolveTemplate('{{run.carry}}', ctx) ?? 'MISS',
      fromPrevRound: resolveTemplate('{{run.prevRound}}', ctx) ?? 'MISS',
      self: 'SELF'
    })
  })
  const n1 = node('test.outerVar', '外层')
  const loop = node('flow.loop', '循环')
  const b1 = { id: 'b1', type: 'test.carry', name: '体内1', position: { x: 0, y: 0 }, config: {} } as WorkflowNode
  const b2 = { id: 'b2', type: 'test.bodySee', name: '体内2', position: { x: 0, y: 0 }, config: {} } as WorkflowNode
  loop.config = {
    items: 'run',
    body: { nodes: [b1, b2], edges: [{ id: 'be', source: 'b1', target: 'b2' }] }
  }
  const { opts } = baseOpts([n1, loop], [edge(n1, loop)])
  const result = await runGraph(opts)
  assert.equal(result.status, 'success')

  const done = (result.nodeOutputs[loop.id] as { done?: { items?: Array<{ output?: Record<string, unknown> }> } }).done
  const rounds = (done?.items ?? []).map((item) => item.output ?? {})
  assert.equal(rounds.length, 3, '循环 3 轮（mock items=[1,2,3]）')
  for (const [index, round] of rounds.entries()) {
    // 模板取不到值时原样返回占位符（不是 undefined）
    assert.equal(round.outer, '{{run.outerOnly}}', `第 ${index + 1} 轮：外层 run 不可见（作用域隔离）`)
    assert.equal(round.carry, String(index + 1), `第 ${index + 1} 轮：体内 b1 的输出对 b2 可见（局部公共）`)
    assert.equal(round.fromPrevRound, '{{run.prevRound}}', `第 ${index + 1} 轮：上一轮的变量不残留（每轮重置）`)
  }
})

/* ---------------- 运行实例级全局变量（$Global 根） ---------------- */

await test('$Global：暴露写入后免连线可读（模板根直接落 ctx.globals）', async () => {
  // 模拟 HTTP 暴露行为：执行器把输出映射值写进 ctx.globals（同引用）
  registerMock('test.expose', {
    output: (ctx) => {
      ctx.globals.token = 'T-1'
      ctx.globals.orderNo = 'A-1001'
      return { result: 'ok' }
    }
  })
  registerMock('test.seeGlobal', {
    output: (ctx) => ({
      got: resolveTemplate('{{ $Global.token }}/{{ $Global.orderNo }}', ctx),
      miss: resolveTemplate('{{ $Global.nope }}', ctx)
    })
  })
  const n1 = node('test.expose', '暴露')
  const n2 = node('test.seeGlobal', '读取')
  // 刻意不连线：$Global 的意义就是跨工作流免连线引用
  const { opts } = baseOpts([n1, n2], [])
  const result = await runGraph(opts)
  assert.equal(result.status, 'success')
  assert.equal((result.nodeOutputs[n2.id] as { got: string }).got, 'T-1/A-1001')
  assert.equal(
    (result.nodeOutputs[n2.id] as { miss: string }).miss,
    '{{ $Global.nope }}',
    '取不到值时保留占位符原样'
  )
})

await test('$Global：循环体透传同一引用，体内写入体外立即可见', async () => {
  registerMock('test.gSeed', {
    output: (ctx) => {
      ctx.globals.shared = 'S1'
      return { result: 'seed' }
    }
  })
  // 循环体内：读外层暴露的变量，并写入自己的变量（同引用 → 外层可见）
  const b1 = {
    id: 'b1',
    type: 'test.gWriter',
    name: '体内写',
    position: { x: 0, y: 0 },
    config: {}
  } as WorkflowNode
  registerMock('test.gWriter', {
    output: (ctx) => {
      ctx.globals[`round${ctx.itemIndex ?? -1}`] = `R${ctx.itemIndex ?? -1}`
      return { seen: resolveTemplate('{{ $Global.shared }}', ctx) ?? 'MISS' }
    }
  })
  const loop = node('flow.loop', '循环')
  loop.config = {
    items: 'run',
    body: { nodes: [b1], edges: [] }
  }
  registerMock('test.gAfter', {
    output: (ctx) => ({
      shared: resolveTemplate('{{ $Global.shared }}', ctx) ?? 'MISS',
      round1: resolveTemplate('{{ $Global.round1 }}', ctx) ?? 'MISS'
    })
  })
  const n1 = node('test.gSeed', '种子')
  const after = node('test.gAfter', '循环外')
  const { opts } = baseOpts([n1, loop, after], [edge(n1, loop), edge(loop, after)])
  const result = await runGraph(opts)
  assert.equal(result.status, 'success', result.error?.message)
  const seen = (result.nodeOutputs[`${loop.id}//b1`] as { seen?: string }).seen
  assert.equal(seen, 'S1', '循环体内可读外层暴露的全局变量（同一引用穿透）')
  const afterOut = result.nodeOutputs[after.id] as { shared: string; round1: string }
  assert.equal(afterOut.shared, 'S1', '体外读共享变量')
  assert.equal(afterOut.round1, 'R1', '体内写入的变量对体外立即可见（同一对象，非拷贝）')
})

await test('$Global：分支表达式能读暴露变量（真实分支执行器沙盒求值）', async () => {
  registerMock('test.gSrc', {
    output: (ctx) => {
      ctx.globals.flag = 'on'
      return { result: 'src' }
    }
  })
  // 这里要真实分支执行器（表达式走沙盒、$Global 注入），跑完换回 mock
  registry.register(branchExecutor)
  try {
    const src = node('test.gSrc', '暴露')
    const check = node('flow.branch', '判断')
    check.config = { expression: "$Global.flag === 'on'" }
    const yes = node('test.echo', '满足')
    const no = node('test.echo', '不满足')
    const { opts } = baseOpts([src, check, yes, no], [
      edge(src, check),
      edge(check, yes, 'true'),
      edge(check, no, 'false')
    ])
    const result = await runGraph(opts)
    assert.equal(result.status, 'success', result.error?.message)
    assert.ok(result.nodeOutputs[yes.id], '表达式读到 $Global.flag，应走「满足」出口')
    assert.equal(result.nodeOutputs[no.id], undefined, '不应走「不满足」出口')
  } finally {
    registerMock('flow.branch', { output: () => ({ value: true, __active: ['true'] }) })
  }
})

/* ---------------- 重试与超时 ---------------- */

await test('节点重试：前两次失败第三次成功，最终 success', async () => {
  const flaky = node('test.flaky', 'F')
  flaky.retry = { count: 2, intervalMs: 1 }
  const { opts } = baseOpts([flaky], [])
  const result = await runGraph(opts)
  assert.equal(result.status, 'success')
  assert.equal(result.nodeStatuses[flaky.id], 'success')
  assert.equal(attempts.get('test.flaky'), 3)
})

await test('重试耗尽仍失败：节点 failed，错误来自最后一次尝试', async () => {
  const bad = node('test.fail', 'B')
  bad.retry = { count: 1, intervalMs: 1 }
  const { opts } = baseOpts([bad], [])
  const result = await runGraph(opts)
  assert.equal(result.status, 'failed')
  assert.equal(attempts.get('test.fail'), 2)
})

await test('节点超时：执行器挂起超过 timeoutMs 则 failed', async () => {
  const slow = node('test.slow', 'S')
  slow.timeoutMs = 30
  const { opts, logs } = baseOpts([slow], [])
  const result = await runGraph(opts)
  assert.equal(result.status, 'failed')
  assert.equal(result.nodeStatuses[slow.id], 'failed')
  assert.ok(result.error?.message.includes('超时'), `错误应提到超时：${result.error?.message}`)
  assert.ok(logs.length > 0)
})

await test('项目级默认重试：节点未配 retry 时套用 defaultRetry', async () => {
  const flaky = node('test.flaky', 'F')
  const { opts } = baseOpts([flaky], [])
  const result = await runGraph({ ...opts, defaultRetry: { count: 2, intervalMs: 1 } })
  assert.equal(result.status, 'success', 'defaultRetry 的 2 次重试正好兜住 flaky 的前两次失败')
  assert.equal(attempts.get('test.flaky'), 3)
})

await test('节点级 retry 优先于 defaultRetry：不会被项目级策略放大', async () => {
  const bad = node('test.fail', 'B')
  bad.retry = { count: 1, intervalMs: 1 }
  const { opts } = baseOpts([bad], [])
  const result = await runGraph({ ...opts, defaultRetry: { count: 5, intervalMs: 1 } })
  assert.equal(result.status, 'failed')
  assert.equal(attempts.get('test.fail'), 2, '节点自身配了 count:1 → 共 2 次，而非 defaultRetry 的 6 次')
})

await test('重试间隔 intervalMs 生效：重试之间真实等待', async () => {
  const bad = node('test.fail', 'B')
  bad.retry = { count: 2, intervalMs: 60 }
  const { opts } = baseOpts([bad], [])
  const result = await runGraph(opts)
  assert.equal(result.status, 'failed')
  assert.equal(attempts.get('test.fail'), 3)
  // 两次重试间隔：≥ 2×60ms（留 20ms 调度余量）
  assert.ok(result.durationMs >= 100, `总耗时应包含重试等待：${result.durationMs}ms`)
})

/* ---------------- 暂停门 ---------------- */

await test('暂停门：pause 后图停在节点边界，resume 后完成', async () => {
  const a = node('test.echo', 'A')
  const b = node('test.echo', 'B')
  const gate = new PauseGate()
  const { opts } = baseOpts([a, b], [edge(a, b)])
  gate.pause()
  const pending = runGraph({ ...opts, pauseGate: gate })
  await new Promise((resolve) => setTimeout(resolve, 120))
  assert.equal(attempts.get('test.echo'), 0, '挂起期间不应有任何节点开始执行')
  gate.resume()
  const result = await pending
  assert.equal(result.status, 'success')
  assert.equal(attempts.get('test.echo'), 2)
})

await test('暂停门：运行中暂停不打断在途节点，跑完后停在下一节点边界', async () => {
  const a = node('test.slow', 'A') // 120ms 在途
  const b = node('test.echo', 'B')
  const gate = new PauseGate()
  const { opts } = baseOpts([a, b], [edge(a, b)])
  const pending = runGraph({ ...opts, pauseGate: gate })
  await new Promise((resolve) => setTimeout(resolve, 40))
  gate.pause() // A 正在执行：暂停不得打断半步
  await new Promise((resolve) => setTimeout(resolve, 180))
  assert.equal(attempts.get('test.slow'), 1, '在途节点应完整跑完')
  assert.equal(attempts.get('test.echo'), 0, '后续节点应停在边界上不开始')
  gate.resume()
  const result = await pending
  assert.equal(result.status, 'success')
  assert.equal(attempts.get('test.echo'), 1, 'resume 后从边界继续')
})

await test('暂停门：单节点测试运行暂停后停在收尾处，resume 后才落终态', async () => {
  const a = node('test.slow', 'A') // 编辑器「执行到此」裁剪后只剩目标节点
  const gate = new PauseGate()
  const { opts } = baseOpts([a], [])
  let settled = false
  const pending = runGraph({ ...opts, pauseGate: gate }).then((result) => {
    settled = true
    return result
  })
  await new Promise((resolve) => setTimeout(resolve, 40))
  gate.pause() // 唯一节点正在执行：没有「下一个节点」可以挂起
  await new Promise((resolve) => setTimeout(resolve, 180))
  assert.equal(attempts.get('test.slow'), 1, '在途节点应完整跑完，不做半步打断')
  assert.equal(settled, false, '暂停期间不得落终态（否则编辑器直接显示成功）')
  gate.resume()
  const result = await pending
  assert.equal(settled, true)
  assert.equal(result.status, 'success', 'resume 后正常收尾')
})

/* ---------------- 分支与循环编排 ---------------- */

await test('分支：命中「满足」出口，未命中分支整体剪掉，汇合点只收命中数据', async () => {
  const branch = node('flow.branch', 'BR')
  const yes = node('test.echo', 'YES')
  const no = node('test.echo', 'NO')
  const join = node('test.echo', 'JOIN')
  const { opts, logs } = baseOpts([branch, yes, no, join], [
    edge(branch, yes, 'true'),
    edge(branch, no, 'false'),
    edge(yes, join),
    edge(no, join)
  ])
  const result = await runGraph(opts)
  assert.equal(result.status, 'success', `logs: ${logs.join(' | ')}`)
  assert.equal(result.nodeStatuses[yes.id], 'success')
  assert.equal(result.nodeStatuses[no.id], 'skipped', '未命中分支应被剪掉')
  assert.equal(result.nodeStatuses[join.id], 'success', '汇合点由命中分支驱动')
  // 汇合点的输出链路证明它只收到命中分支的数据：BR 的 value=true → JOIN 的 out = { out: { value: true } }
  assert.deepEqual(result.nodeOutputs[join.id], { out: { out: { value: true } } })
})

await test('分支数据直通：下游兜底 = 分支收到的完整上游，不被出口键包一层', async () => {
  // 这里要真实分支执行器（带 __upstream 旁挂），跑完换回 mock
  registry.register(branchExecutor)
  try {
    const seenFallbacks: unknown[] = []
    registry.register({
      type: 'test.capture-fb',
      run: async (ctx: RunContext) => {
        seenFallbacks.push(ctx.inputFallbacks?.input)
        return { out: ctx.inputs.input }
      }
    })
    const src = node('test.echo', 'SRC')
    const branch = node('flow.branch', 'BR')
    branch.config = { expression: 'true' }
    const down = node('test.capture-fb', 'DOWN')
    const { opts } = baseOpts([src, branch, down], [edge(src, branch), edge(branch, down, 'true')])
    const result = await runGraph(opts)
    assert.equal(result.status, 'success', result.error?.message)
    // 分支输出保持干净：只有命中端口，__upstream 被引擎摘走
    assert.deepEqual(result.nodeOutputs[branch.id], { true: result.nodeOutputs[src.id] })
    // 下游的完整输出兜底 = 分支收到的上游（SRC 完整输出），不是 {true: …} 包层
    assert.deepEqual(seenFallbacks[0], result.nodeOutputs[src.id])
  } finally {
    registerMock('flow.branch', { output: () => ({ value: true, __active: ['true'] }) })
  }
})

await test('循环：对数组逐项执行循环体，完成出口输出汇总', async () => {
  const loop = node('flow.loop', 'LOOP')
  const body = node('test.echo', 'BODY')
  const after = node('test.echo', 'AFTER')
  const { opts, logs } = baseOpts([loop, body, after], [
    edge(loop, body, 'each'),
    // 循环体末端接回循环节点本身（引擎要求），由循环节点经「完成」出口接续外部
    { ...edge(body, loop), target: loop.id },
    edge(loop, after, 'done')
  ])
  const result = await runGraph(opts)
  assert.equal(result.status, 'success', `logs: ${logs.join(' | ')}`)
  const loopOut = result.nodeOutputs[loop.id] as {
    done?: { count: number; items: unknown[]; failures: number }
  }
  assert.equal(loopOut.done?.count, 3, '循环体应执行 3 轮')
  assert.equal(loopOut.done?.failures, 0)
  assert.equal(result.nodeStatuses[body.id], 'success', '循环体节点对外呈现最后一次迭代状态')
  assert.equal(result.nodeStatuses[after.id], 'success')
})

await test('循环单次运行：只跑指定索引，且 $index 保持原序号', async () => {
  registerMock('test.loopProbe', {
    output: (ctx) => ({ index: ctx.itemIndex ?? -1, item: ctx.item ?? null })
  })
  const loop = node('flow.loop', 'LOOP')
  const body = node('test.loopProbe', 'BODY')
  loop.config = { items: 'run', body: { nodes: [body], edges: [] } }
  const { opts } = baseOpts([loop], [])
  const result = await runGraph({ ...opts, loopItem: { nodeKey: loop.id, index: 1 } })
  assert.equal(result.status, 'success', result.error?.message)
  assert.equal(attempts.get('test.loopProbe'), 1, '只执行一次循环体')
  const done = (
    result.nodeOutputs[loop.id] as {
      done?: { count: number; items: Array<{ index?: number; output?: { index?: number } }> }
    }
  ).done
  assert.equal(done?.count, 1)
  assert.equal(done?.items[0]?.index, 1, 'done 汇总保留原始轮次')
  assert.equal(done?.items[0]?.output?.index, 1, '$index 取到的是原始轮次')
})

await test('循环单次运行：未命中的循环节点照常逐项执行', async () => {
  const loop = node('flow.loop', 'LOOP')
  const body = node('test.echo', 'BODY')
  loop.config = { items: 'run', body: { nodes: [body], edges: [] } }
  const { opts } = baseOpts([loop], [])
  const result = await runGraph({
    ...opts,
    loopItem: { nodeKey: '其它循环节点', index: 1 }
  })
  assert.equal(result.status, 'success', result.error?.message)
  assert.equal(attempts.get('test.echo'), 3, '不相关的循环不受单次运行影响')
})

/* ---------------- 循环体引用语义（v2：input 全局 / run 最近 / $item 单条） ---------------- */

await test('循环体：input 保持工作流入参，run 是迭代项，$item 单独可见', async () => {
  const up = node('test.echo', 'UP')
  const loop = node('flow.loop', 'LOOP')
  const bodyFirst = node('probe.body', 'BODY1')
  const bodySecond = node('probe.body2', 'BODY2')
  const after = node('test.echo', 'AFTER')

  // 循环执行器换成对象迭代项：验证 __index 注入与 run/$item 同源
  registry.register({
    type: 'flow.loop',
    run: async () => ({ items: [{ no: 'A' }, { no: 'B' }] })
  })
  // 探针执行器：把两种引用根与迭代项一起输出，断言体内语义
  registry.register({
    type: 'probe.body',
    run: async (ctx) => ({
      input: ctx.runInput ?? null,
      run: ctx.inputs.input ?? null,
      item: ctx.item ?? null,
      tpl: resolveTemplate('{{input.wf}}|{{run.no}}', ctx)
    })
  })
  registry.register({
    type: 'probe.body2',
    run: async (ctx) => ({
      input: ctx.runInput ?? null,
      run: ctx.inputs.input ?? null,
      item: ctx.item ?? null
    })
  })

  const { opts } = baseOpts(
    [up, loop, bodyFirst, bodySecond, after],
    [
      edge(up, loop),
      edge(loop, bodyFirst, 'each'),
      edge(bodyFirst, bodySecond),
      // 循环体末端接回循环节点本身（引擎要求），再由「完成」出口接续外部
      edge(bodySecond, loop),
      edge(loop, after, 'done')
    ]
  )
  const result = await runGraph({ ...opts, initialInput: { wf: 'W' } })
  assert.equal(result.status, 'success', result.error?.message)

  // 循环体节点的输出按「循环节点//内部节点」复合键存放，取最后一轮（第 2 项）的快照
  const first = result.nodeOutputs[`${loop.id}//${bodyFirst.id}`] as Record<string, unknown>
  assert.deepEqual(first.input, { wf: 'W' }, 'input 应始终是工作流入参，不被迭代项顶掉')
  assert.deepEqual(first.run, { no: 'B', __index: 1 }, 'run 应是被注入下标的迭代项')
  assert.deepEqual(first.item, { no: 'B', __index: 1 }, '$item 与 run 同源')
  assert.equal(first.tpl, 'W|B', '模板里 input/run 各取各的（entry 根已移除）')

  const second = result.nodeOutputs[`${loop.id}//${bodySecond.id}`] as Record<string, unknown>
  assert.deepEqual(second.input, { wf: 'W' })
  assert.deepEqual(second.item, { no: 'B', __index: 1 }, '非首节点仍能拿到 $item')
  assert.equal((second.run as Record<string, unknown>).tpl, 'W|B', '非首节点的 run 是上游体内节点输出')
})

await test('引用语义统一：input 恒为工作流入参，run 恒为最近一跳数据', async () => {
  const up = node('probe.up', 'UP')
  const probe = node('probe.refs', 'P')
  registry.register({
    type: 'probe.up',
    run: async () => ({ value: { v: 'UP' } })
  })
  registry.register({
    type: 'probe.refs',
    run: async (ctx) => ({
      // input=工作流入参 / run=上游（最近一跳）
      tpl: resolveTemplate('{{input.v}}|{{run.v}}', ctx)
    })
  })

  const graph = { nodes: [up, probe], edges: [edge(up, probe, 'value')] }
  const { opts } = baseOpts(graph.nodes, graph.edges)

  const result = await runGraph({ ...opts, initialInput: { v: 'WF' } })
  const out = result.nodeOutputs[probe.id] as Record<string, unknown>
  assert.equal(out.tpl, 'WF|UP', 'input 取工作流入参，run 取上游')
})

/* ---------------- 引用根互换迁移 ---------------- */

await test('迁移：模板占位符与沙盒脚本的 input ↔ run 互换', async () => {
  // 模板：只换根名，其他根与字面量原样
  assert.equal(swapTemplateRoots('{{input.orderNo}}/{{vars.a}}/{{env.k}}'), '{{run.orderNo}}/{{vars.a}}/{{env.k}}')
  assert.equal(swapTemplateRoots('{{ run.orderNo }}'), '{{ input.orderNo }}', '保留原有空格')
  assert.equal(swapTemplateRoots('字面量 {{inputX}} 不动'), '字面量 {{inputX}} 不动')

  // 代码：裸标识符互换，属性访问与更长标识符不动
  assert.equal(swapCodeRoots('return input.map((t) => t === input.x)'), 'return run.map((t) => t === run.x)')
  assert.equal(swapCodeRoots('const a = inputs.x; const b = $item; const c = obj.input'), 'const a = inputs.x; const b = $item; const c = obj.input')

  // 图：script.js 走代码、其它字段走模板、循环体子图递归
  const graph = {
    nodes: [
      { id: 'n1', type: 'script.js', config: { code: 'return input.x', note: '{{input.x}}' } },
      {
        id: 'n2',
        type: 'flow.loop',
        config: { items: 'input.rows', body: { nodes: [{ id: 'b1', type: 'browser.click', config: { nth: '{{input.n}}' } }] } }
      }
    ],
    edges: []
  }
  const migrated = migrateWorkflowGraph(JSON.parse(JSON.stringify(graph))) as typeof graph
  assert.equal(migrated.nodes[0].config.code, 'return run.x')
  assert.equal(migrated.nodes[0].config.note, '{{run.x}}')
  assert.equal(migrated.nodes[1].config.items, 'run.rows')
  assert.equal(migrated.nodes[1].config.body.nodes[0].config.nth, '{{run.n}}')

  // 项目控制节点 + 循环体子画布
  const canvas = {
    nodes: [
      { nodeKey: 'p1', kind: 'control', control: { type: 'for', items: 'input.rows', body: { nodes: [{ nodeKey: 'p2', kind: 'control', control: { type: 'if', expression: 'input.ok' } }] } } },
      { nodeKey: 'p3', kind: 'control', control: { type: 'if', expression: 'input.status === 200' } }
    ]
  }
  migrateProjectCanvas(canvas)
  assert.equal(canvas.nodes[0].control.items, 'run.rows')
  assert.equal(canvas.nodes[0].control.body.nodes[0].control.expression, 'run.ok')
  assert.equal(canvas.nodes[1].control.expression, 'run.status === 200')

  // 自定义节点：script 走代码，其余字段走模板
  const def = { id: 'c1', name: 'x', script: 'return input', description: '引用 {{input.a}} 的节点' }
  migrateCustomNodeDef(def)
  assert.equal(def.script, 'return run')
  assert.equal(def.description, '引用 {{run.a}} 的节点')
})

await test('迁移：entry 根改写为 input（v19）、out 根改写为 run（v20）', () => {
  // 循环体模板 {{entry.*}} → {{input.*}}（体内 input = 循环节点收到的完整数据）
  const withEdge = {
    nodes: [
      { id: 'src', type: 'browser.extract', config: { label: '{{entry.src}}' } },
      {
        id: 'loop',
        type: 'flow.loop',
        config: {
          items: 'run.list',
          body: {
            nodes: [
              { id: 'b1', type: 'browser.click', config: { text: '{{entry.title}}', keep: '{{run.keep}}' } },
              { id: 'inner', type: 'flow.loop', config: { items: 'run.sub', body: { nodes: [{ id: 'bb', type: 'browser.click', config: { text: '{{entry.deep}}' } }] } } }
            ],
            edges: [{ id: 'e', source: 'b1', target: 'inner', sourceHandle: 'each', targetHandle: 'input' }]
          }
        }
      }
    ],
    edges: [{ id: 'e0', source: 'src', target: 'loop', sourceHandle: 'result', targetHandle: 'input' }]
  }
  const m1 = dropEntryRoot(JSON.parse(JSON.stringify(withEdge))) as typeof withEdge
  assert.equal(m1.nodes[0].config.label, '{{entry.src}}', '体外 entry 不在改写范围（本就取不到）')
  assert.equal(m1.nodes[1].config.body.nodes[0].config.text, '{{input.title}}')
  assert.equal(m1.nodes[1].config.body.nodes[0].config.keep, '{{run.keep}}', '非 entry 根原样')
  // 嵌套循环：bb 的 entry 一并改写
  assert.equal(m1.nodes[1].config.body.nodes[1].config.body.nodes[0].config.text, '{{input.deep}}')

  // 无入边：循环直接吃运行入参 → {{input.*}}
  const noEdge = {
    nodes: [{ id: 'loop2', type: 'flow.loop', config: { items: 'run.list', body: { nodes: [{ id: 'c1', type: 'browser.click', config: { text: '{{entry}}和{{entry.a.b}}' } }] } } }],
    edges: []
  }
  const m2 = dropEntryRoot(JSON.parse(JSON.stringify(noEdge))) as typeof noEdge
  assert.equal(m2.nodes[0].config.body.nodes[0].config.text, '{{input}}和{{input.a.b}}')

  // v20：循环体内 {{out.<节点key>.<rest>}} → {{run.<rest>}}；体外与非 out 根原样
  const withOut = {
    nodes: [
      { id: 'src', type: 'browser.extract', config: { label: '{{out.src.title}}' } },
      {
        id: 'loop',
        type: 'flow.loop',
        config: {
          items: 'run.list',
          body: {
            nodes: [
              { id: 'b1', type: 'browser.click', config: { file: '{{out.gen.result.img}}', name: '{{out.gen.result.orderNo}}.png', keep: '{{run.keep}}' } },
              { id: 'inner', type: 'flow.loop', config: { items: 'run.sub', body: { nodes: [{ id: 'bb', type: 'browser.click', config: { text: '{{out.b1.deep}}' } }] } } }
            ],
            edges: []
          }
        }
      }
    ],
    edges: []
  }
  const m3 = dropOutRoot(JSON.parse(JSON.stringify(withOut))) as typeof withOut
  assert.equal(m3.nodes[0].config.label, '{{out.src.title}}', '体外 out 不在改写范围')
  assert.equal(m3.nodes[1].config.body.nodes[0].config.file, '{{run.result.img}}', '端口键保留在 run 作用域')
  assert.equal(m3.nodes[1].config.body.nodes[0].config.name, '{{run.result.orderNo}}.png', '字面量后缀原样')
  assert.equal(m3.nodes[1].config.body.nodes[0].config.keep, '{{run.keep}}', '非 out 根原样')
  assert.equal(m3.nodes[1].config.body.nodes[1].config.body.nodes[0].config.text, '{{run.deep}}', '嵌套循环体内一并改写')
})

/* ---------------- 未注册类型与中止 ---------------- */

await test('未注册类型：节点失败并给出最接近类型的建议', async () => {
  const typo = node('brower.mock', 'TYPO')
  const { opts, logs } = baseOpts([typo], [])
  const result = await runGraph(opts)
  assert.equal(result.status, 'failed')
  assert.ok(result.error?.message.includes('browser.mock'), `应建议 browser.mock：${result.error?.message}`)
  assert.ok(logs.some((log) => log.includes('未注册执行器')))
})

await test('外部停止：运行记 stopped，执行中与未执行节点都落 skipped', async () => {
  const a = node('test.slow', 'A')
  const b = node('test.echo', 'B')
  const controller = new AbortController()
  const { opts } = baseOpts([a, b], [edge(a, b)])
  const pending = runGraph({ ...opts, signal: controller.signal })
  await new Promise((resolve) => setTimeout(resolve, 40))
  controller.abort()
  const result = await pending
  assert.equal(result.status, 'stopped', '外部停止记 stopped，不与失败混淆')
  assert.equal(result.nodeStatuses[a.id], 'skipped', '执行中被中止的节点不报假失败')
  assert.equal(result.nodeStatuses[b.id], 'skipped')
  assert.equal(result.error, null)
})

/* ---------------- 数据节点：flow.vars ---------------- */

await test('设置变量：页面提取值穿过多个动作节点后仍可取到，运行输入兜底同时生效', async () => {
  // 真实执行器 + 两个夹具：提取（模拟 browser.extract 的 {value}）与读取（套模板）
  registry.register(setVarsExecutor)
  registry.register({
    type: 'mock.extract',
    run: async () => ({ value: ['待审批', '已完成'] })
  })
  registry.register({
    type: 'mock.readVars',
    run: async (ctx: RunContext) => ({
      statusType: Array.isArray(ctx.vars.status) ? 'array' : typeof ctx.vars.status,
      // input = 工作流入参（全局，动作节点遮不住）；故意与 run 混用验证两套语义
      text: resolveTemplate('{{vars.status}}|{{vars.orderNo}}|{{input.remark}}', ctx),
      // 对照：动作节点的输入里已经没有提取值了，`{{run.value}}` 只能原样保留
      raw: resolveTemplate('{{run.value}}', ctx)
    })
  })

  const extract = node('mock.extract', '提取')
  const setVars = node('flow.vars', '设置变量')
  setVars.config = { payload: 'status={{run.value}}\norderNo={{input.orderNo}}' }
  const action1 = node('test.echo', '点击1')
  const action2 = node('test.echo', '点击2')
  const read = node('mock.readVars', '读取')

  const { opts } = baseOpts(
    [extract, setVars, action1, action2, read],
    [
      // 真实画布连线：sourceHandle = 首端口 value，inputs.input 被收窄成数组本身
      edge(extract, setVars, 'value'),
      edge(setVars, action1, 'values'),
      edge(action1, action2),
      edge(action2, read)
    ]
  )
  const result = await runGraph({ ...opts, initialInput: { orderNo: 'A001', remark: '加急' } })
  assert.equal(result.status, 'success', result.error?.message)

  const out = result.nodeOutputs[read.id] as Record<string, unknown>
  // 整值占位符保留原始类型：数组没有被 JSON.stringify 成字符串
  assert.equal(out.statusType, 'array')
  assert.equal(out.text, '["待审批","已完成"]|A001|加急')
  // run 是作用域变量（局部变量语义）：提取节点的 value 一直在累积环境里，
  // 穿过动作节点后仍可取到（旧语义「只能取最近一跳」已按新规格升级）。
  // resolveTemplate 对取到的值统一字符串化（数组 → JSON 字符串），原值语义见 flow.vars。
  assert.equal(out.raw, '["待审批","已完成"]', 'run 是作用域变量：上游提取值穿过动作节点仍可取到')
})

await test('设置变量：wait 类标量输出（布尔）后仍能取作用域字段（{{run.orderNo}} 兜底）', async () => {
  // 复刻真实故障（上传节点连在 wait 后面取 {{run.orderNo}} / {{run.img}}）：
  // runView 对标量上游退化为该值本身、丢掉作用域累积 —— 模板按字段取值
  // 必须回退 runScope 再查一次；裸 {{run}} 仍保持标量原样（runView 语义不动）。
  registry.register({
    type: 'mock.gen',
    run: async () => ({ orderNo: 'A1', img: 'data:image/png;base64,x' })
  })
  registry.register({
    type: 'mock.scalar',
    run: async () => true
  })
  registry.register({
    type: 'mock.readScope',
    run: async (ctx: RunContext) => ({
      orderNo: resolveTemplate('{{run.orderNo}}', ctx),
      bare: resolveTemplate('{{run}}', ctx)
    })
  })

  const gen = node('mock.gen', '图片生成')
  const wait = node('mock.scalar', '等待')
  const read = node('mock.readScope', '读取')

  const { opts } = baseOpts([gen, wait, read], [edge(gen, wait), edge(wait, read)])
  const result = await runGraph(opts)
  assert.equal(result.status, 'success', result.error?.message)

  const out = result.nodeOutputs[read.id] as Record<string, unknown>
  assert.equal(out.orderNo, 'A1', '标量上游丢弃作用域后，字段取值回退 runScope 命中')
  assert.equal(out.bare, 'true', '裸 {{run}} 保持标量原样，不因兜底改变')
})

await test('设置变量：条件分支的表达式能读到 vars（沙盒按快照注入）', async () => {
  // 这里要的是真实分支执行器（其它用例用的是 mock），跑完再换回 mock
  registry.register(branchExecutor)
  try {
    const setVars = node('flow.vars', '设置变量')
    setVars.config = { payload: 'status=待审批\namount=128' }
    const check = node('flow.branch', '判断状态')
    check.config = { expression: "vars.status === '待审批' && Number(vars.amount) > 100" }
    const yes = node('test.echo', '满足')
    const no = node('test.echo', '不满足')

    const { opts } = baseOpts(
      [setVars, check, yes, no],
      [
        edge(setVars, check),
        edge(check, yes, 'true'),
        edge(check, no, 'false')
      ]
    )
    const result = await runGraph(opts)
    assert.equal(result.status, 'success', result.error?.message)
    assert.ok(result.nodeOutputs[yes.id], '应走「满足」出口')
    assert.equal(result.nodeOutputs[no.id], undefined, '不应走「不满足」出口')
  } finally {
    registerMock('flow.branch', { output: () => ({ value: true, __active: ['true'] }) })
  }
})

await test('设置变量：循环体与外层共用变量表（sharedVars）', async () => {
  const a = node('flow.vars', '外层设置')
  a.config = { payload: 'rounds=0\nlastIndex=-1' }
  const b = node('test.echo', '循环外')
  const { opts } = baseOpts([a, b], [edge(a, b)])
  // 直接把外层 vars 传进去，模拟循环体继承（runner 对循环体走 sharedVars 同一份对象）
  const shared: Record<string, unknown> = {}
  const result = await runGraph({ ...opts, sharedVars: shared })
  assert.equal(result.status, 'success')
  // 行写法的值天然是字符串（要数值请用 JSON 写法），这里只关心写进了共享表
  assert.equal(shared.rounds, '0', '变量写进了共享表而不是节点局部作用域')
  assert.equal(shared.lastIndex, '-1')
})

/* ---------------- 数据节点：ai.chat ---------------- */

await test('AI 调用：提示词模板解析、模型/温度透传、输出端口与下游 run.content', async () => {
  registry.register(aiChatExecutor)
  const calls: Array<{ messages: unknown; opts: Record<string, unknown> }> = []
  globalThis.__flowpilotAiChatMock = async (messages: unknown, opts: Record<string, unknown>) => {
    calls.push({ messages, opts })
    return { content: '今天共有 3 笔待审批订单', model: 'mock-ai', usage: { promptTokens: 12, completionTokens: 8 } }
  }
  try {
    registry.register({
      type: 'mock.aiSource',
      run: async () => ({ body: '订单数据：A、B、C' })
    })
    registry.register({
      type: 'mock.aiRead',
      run: async (ctx: RunContext) => ({ text: resolveTemplate('回答：{{run.content}}（模型 {{run.model}}）', ctx) })
    })

    const gen = node('mock.aiSource', '数据')
    const ai = node('ai.chat', 'AI 总结')
    ai.config = {
      system: '你是数据整理助手。',
      prompt: '总结以下内容：{{run.body}}',
      model: 'mock-ai',
      temperature: 0.1,
      timeoutMs: 9000
    }
    const read = node('mock.aiRead', '读取')
    const { opts } = baseOpts([gen, ai, read], [edge(gen, ai), edge(ai, read, 'content')])
    const result = await runGraph(opts)
    assert.equal(result.status, 'success', result.error?.message)

    assert.equal(calls.length, 1, '只发一次请求')
    const messages = calls[0].messages as Array<{ role: string; content: string }>
    assert.deepEqual(
      messages.map((m) => m.role),
      ['system', 'user'],
      'system 消息在 user 之前'
    )
    assert.equal(messages[0].content, '你是数据整理助手。')
    assert.equal(messages[1].content, '总结以下内容：订单数据：A、B、C', '提示词模板已解析上游数据')
    assert.equal(calls[0].opts.model, 'mock-ai', '模型覆盖传给 chatCompletion')
    assert.equal(calls[0].opts.temperature, 0.1)
    assert.equal(calls[0].opts.timeoutMs, 9000)

    const aiOut = result.nodeOutputs[ai.id] as Record<string, unknown>
    assert.equal(aiOut.content, '今天共有 3 笔待审批订单', 'content 端口承载回答')
    assert.equal(aiOut.model, 'mock-ai')
    assert.deepEqual(aiOut.usage, { promptTokens: 12, completionTokens: 8 })
    const readOut = result.nodeOutputs[read.id] as Record<string, unknown>
    assert.equal(readOut.text, '回答：今天共有 3 笔待审批订单（模型 mock-ai）', '下游经 run.content / run.model 取到')
  } finally {
    delete globalThis.__flowpilotAiChatMock
  }
})

await test('AI 调用：缺提示词被 validate 拦截；未解析引用在运行期报错', async () => {
  registry.register(aiChatExecutor)

  const missing = node('ai.chat', '没写提示词')
  missing.config = {}
  assert.deepEqual(
    aiChatExecutor.validate?.(missing),
    ['缺少提示词（prompt）—— 在节点配置里填写要交给 AI 的问题或任务'],
    'validate 拦截空提示词'
  )

  const ai = node('ai.chat', '引用不存在')
  ai.config = { prompt: '分类：{{run.nothere}}' }
  const { opts } = baseOpts([ai], [])
  const result = await runGraph(opts)
  assert.equal(result.status, 'failed')
  assert.match(result.error?.message ?? '', /未解析的引用/, '运行期模板残留引用要报清楚')
  assert.match(result.error?.message ?? '', /run\.nothere/)
})

/* ---------------- 钉住输出（方案 A） ---------------- */

await test('钉住输出：钉住节点跳过真实执行，下游直接吃钉住数据', async () => {
  const calls: string[] = []
  registry.register({
    type: 'mock.pinUp',
    run: async () => {
      calls.push('up')
      return { body: '真实上游数据' }
    }
  })
  registry.register({
    type: 'mock.pinDown',
    run: async (ctx: RunContext) => {
      calls.push('down')
      return { got: resolveTemplate('{{run.body}}', ctx) }
    }
  })

  const up = node('mock.pinUp', '上游')
  const mid = node('mock.pinDown', '钉住节点')
  const down = node('mock.pinDown', '下游')
  const { opts } = baseOpts([up, mid, down], [edge(up, mid), edge(mid, down)])

  const result = await runGraph({
    ...opts,
    pinnedOutputs: {
      [mid.id]: { output: { body: '钉住的旧数据' }, runId: 'run_pin_1', pinnedAt: '2026-11-23T10:00:00.000Z' }
    }
  })
  assert.equal(result.status, 'success', result.error?.message)
  assert.equal(result.nodeStatuses[mid.id], 'success', '钉住节点以成功态放行')
  const pinnedOut = result.nodeOutputs[mid.id] as Record<string, unknown>
  assert.equal(pinnedOut.body, '钉住的旧数据', '输出直接是钉住数据，不是真实执行结果')
  const downOut = result.nodeOutputs[down.id] as Record<string, unknown>
  assert.equal(downOut.got, '钉住的旧数据', '下游模板从钉住数据取值')
  // mock.pinDown 注册的执行器被 mid 和 down 共用：mid 被钉住不执行，只有 down 真跑
  assert.equal(calls.filter((item) => item === 'down').length, 1, '钉住节点不真实执行，下游正常执行')
  assert.equal(result.nodeStatuses[up.id], 'skipped', '上游只服务钉住节点，被级联剪掉不真实执行')
  assert.deepEqual(calls, ['down'], '整条链只有活下游真实执行')
})

await test('钉住输出：只服务钉住节点的上游链整段 skipped（级联剪枝）', async () => {
  const calls: string[] = []
  const makeType = (tag: string) => {
    registry.register({
      type: `mock.prune.${tag}`,
      run: async () => {
        calls.push(tag)
        return { [tag]: true }
      }
    })
    return `mock.prune.${tag}`
  }
  const typeA = makeType('a')
  const typeB = makeType('b')
  const typeC = makeType('c')
  const typeD = makeType('d')

  // A → B → C(钉住) → D：A、B 的产出只有钉住的 C 消费，整段被剪；D 吃钉住数据
  const a = node(typeA, 'A')
  const b = node(typeB, 'B')
  const c = node(typeC, 'C')
  const d = node(typeD, 'D')
  const { opts } = baseOpts([a, b, c, d], [edge(a, b), edge(b, c), edge(c, d)])

  const result = await runGraph({
    ...opts,
    pinnedOutputs: {
      [c.id]: { output: { c: '钉住数据' }, runId: 'run_pin_2', pinnedAt: null }
    }
  })
  assert.equal(result.status, 'success', result.error?.message)
  assert.equal(result.nodeStatuses[c.id], 'success')
  assert.equal(result.nodeStatuses[a.id], 'skipped', '级联上游 A 被剪成 skipped')
  assert.equal(result.nodeStatuses[b.id], 'skipped', '级联上游 B 被剪成 skipped')
  assert.deepEqual(calls, ['d'], '只有钉住下游的 D 真实执行')
  const dOut = result.nodeOutputs[d.id] as Record<string, unknown>
  assert.ok(dOut, 'D 拿到数据正常执行')
})

await test('钉住输出：上游同时服务钉住与非钉住下游时保留真实执行', async () => {
  const calls: string[] = []
  registry.register({
    type: 'mock.shared',
    run: async () => {
      calls.push('shared')
      return { body: '新鲜数据' }
    }
  })
  registry.register({
    type: 'mock.eat',
    run: async (ctx: RunContext) => ({ got: resolveTemplate('{{run.body}}', ctx) })
  })

  const shared = node('mock.shared', '共享上游')
  const pinned = node('mock.eat', '钉住下游')
  const live = node('mock.eat', '活下游')
  const { opts } = baseOpts([shared, pinned, live], [edge(shared, pinned), edge(shared, live)])

  const result = await runGraph({
    ...opts,
    pinnedOutputs: {
      [pinned.id]: { output: { body: '钉住数据' }, runId: 'run_pin_3', pinnedAt: null }
    }
  })
  assert.equal(result.status, 'success', result.error?.message)
  assert.equal(result.nodeStatuses[shared.id], 'success', '上游有活消费者，不能剪')
  assert.equal(calls.filter((item) => item === 'shared').length, 1, '共享上游真实执行一次')
  const pinnedOut = result.nodeOutputs[pinned.id] as Record<string, unknown>
  assert.equal(pinnedOut.body, '钉住数据', '钉住下游仍吃钉住数据')
  const liveOut = result.nodeOutputs[live.id] as Record<string, unknown>
  assert.equal(liveOut.got, '新鲜数据', '活下游吃真实执行的新鲜数据')
})

await test('钉住输出：钉住数据按真实成功同一套规则并入作用域（run.xxx 可取）', async () => {
  registry.register({
    type: 'mock.scopeRead',
    run: async (ctx: RunContext) => ({ got: resolveTemplate('{{run.orderNo}}', ctx) })
  })
  const pinned = node('mock.scopeRead', '钉住源')
  const read = node('mock.scopeRead', '读取')
  const { opts } = baseOpts([pinned, read], [edge(pinned, read)])
  const result = await runGraph({
    ...opts,
    pinnedOutputs: {
      [pinned.id]: { output: { orderNo: 'A001' }, runId: 'run_pin_4', pinnedAt: null }
    }
  })
  assert.equal(result.status, 'success', result.error?.message)
  const out = result.nodeOutputs[read.id] as Record<string, unknown>
  assert.equal(out.got, 'A001', '钉住数据的字段并入了 runScope，下游 {{run.orderNo}} 可解析')
})

await test('钉住解析：引用→数据就地解析、失效兜底丢弃、剥存储哨兵', async () => {
  const a = node('test.echo', 'A')
  const b = node('test.echo', 'B')
  const gone = node('test.echo', '已删除节点')
  const graph = { nodes: [a, b], edges: [] }
  const record = {
    id: 'run_src_1',
    startedAt: '2026-11-23T09:30:00.000Z',
    context: {
      nodeOutputs: {
        [a.id]: {
          items: [1, 2, { logTruncated: true, omitted: 300 }],
          token: { _truncated: true, text: '***', length: 99999 },
          body: { name: '订单A', __active: ['done'] }
        }
      }
    }
  }
  const loadRecord = (runId: string) => (runId === 'run_src_1' ? (record as never) : null)

  // 正常解析：数据剥掉哨兵、__active 控制键不外泄
  const ok = resolvePinnedOutputs([{ nodeKey: a.id, runId: 'run_src_1' }], graph, loadRecord)
  assert.equal(ok.dropped.length, 0)
  const pinnedOutput = ok.pinnedOutputs[a.id]
  assert.ok(pinnedOutput)
  assert.deepEqual(pinnedOutput.output, {
    items: [1, 2],
    token: null,
    body: { name: '订单A' }
  }, '截断哨兵剔除、截断壳置空、__ 控制键剥离')
  assert.equal(pinnedOutput.runId, 'run_src_1')
  assert.equal(pinnedOutput.pinnedAt, record.startedAt)

  // 失效兜底：来源运行被删 / 节点已不在画布 / 该次运行没产出 → 逐条丢弃并给原因
  // （同一 nodeKey 的多条引用按去重语义只留第一条，用例里用不同 nodeKey 覆盖三种形态）
  const bad = resolvePinnedOutputs(
    [
      { nodeKey: a.id, runId: 'run_gone' },
      { nodeKey: gone.id, runId: 'run_src_1' },
      { nodeKey: b.id, runId: 'run_src_1' }
    ],
    graph,
    loadRecord
  )
  assert.equal(Object.keys(bad.pinnedOutputs).length, 0)
  assert.equal(bad.dropped.length, 3)
  assert.match(bad.dropped[0].reason, /已删除/)
  assert.match(bad.dropped[1].reason, /已无此节点/)
  assert.match(bad.dropped[2].reason, /没有该节点的输出/)

  // 空输出兜底：整条输出是截断壳（剥完为 null）→ 丢弃
  const empty = resolvePinnedOutputs(
    [{ nodeKey: a.id, runId: 'run_src_3' }],
    graph,
    (runId) =>
      runId === 'run_src_3'
        ? ({ id: runId, context: { nodeOutputs: { [a.id]: { _truncated: true } } } } as never)
        : null
  )
  assert.equal(empty.dropped.length, 1)
  assert.match(empty.dropped[0].reason, /为空/)
})

await test('钉住解析：stripStoredSentinels 直接处理各类哨兵形态', async () => {
  assert.deepEqual(stripStoredSentinels([{ logTruncated: true, omitted: 5 }, 1, 2]), [1, 2])
  assert.deepEqual(stripStoredSentinels({ _truncated: true, text: '***' }), null)
  assert.deepEqual(stripStoredSentinels({ a: { _unserializable: true }, b: 'ok' }), { a: null, b: 'ok' })
  assert.deepEqual(stripStoredSentinels({ keep: { x: 1, __private: 2 } }), { keep: { x: 1 } })
  assert.equal(stripStoredSentinels('plain'), 'plain')
  assert.deepEqual(stripStoredSentinels([{ nested: [{ logTruncated: true }] }]), [{ nested: [] }])
})

await test('钉住解析：分支形态钉住重建直通上游（不被 {true:…} 包装截留）', async () => {
  const n1 = node('test.echo', '数据源')
  const br1 = node('flow.branch', '判断一')
  const br2 = node('flow.branch', '判断二')
  const n2 = node('test.echo', '下游')
  const graph = { nodes: [n1, br1, br2, n2], edges: [edge(n1, br1), edge(br1, br2, 'true'), edge(br2, n2, 'false')] }
  const data = { result: { orderNo: 'A1', amount: 128 } }
  const record = {
    id: 'run_br_1',
    startedAt: '2026-11-23T11:00:00.000Z',
    context: {
      nodeOutputs: {
        [n1.id]: data,
        [br1.id]: { true: data },
        [br2.id]: { true: data }
      }
    }
  }
  const loadRecord = (runId: string) => (runId === 'run_br_1' ? (record as never) : null)

  const single = resolvePinnedOutputs([{ nodeKey: br1.id, runId: 'run_br_1' }], graph, loadRecord)
  const pin1 = single.pinnedOutputs[br1.id]
  assert.ok(pin1)
  assert.deepEqual(pin1.output, { true: data }, '输出保持分支包装形态（下游按路由收窄取端口值）')
  assert.deepEqual(pin1.upstream, data, 'upstream 重建为分支前的完整数据（数据直通）')

  const chained = resolvePinnedOutputs([{ nodeKey: br2.id, runId: 'run_br_1' }], graph, loadRecord)
  assert.deepEqual(
    chained.pinnedOutputs[br2.id]?.upstream,
    data,
    '分支链钉住一路穿透到非分支上游（与引擎 passthrough 链一致）'
  )

  const plain = resolvePinnedOutputs([{ nodeKey: n1.id, runId: 'run_br_1' }], graph, loadRecord)
  assert.equal('upstream' in (plain.pinnedOutputs[n1.id] ?? {}), false, '非分支钉住不带 upstream 字段')

  const lonely = resolvePinnedOutputs([{ nodeKey: br1.id, runId: 'run_br_1' }], { nodes: [br1], edges: [] }, loadRecord)
  assert.equal(lonely.pinnedOutputs[br1.id]?.upstream, undefined, '分支是入口（无上游）时不伪造直通数据')
})

await test('钉住输出：分支形态钉住下游的兜底拿到直通上游而非 {true:…} 包装', async () => {
  const calls: string[] = []
  registry.register({
    type: 'mock.pinBranchDown',
    run: async (ctx: RunContext) => {
      calls.push('down')
      const fallback = (ctx.inputFallbacks ?? {}).input
      return { passthrough: fallback ?? null, viaTemplate: resolveTemplate('{{run.result.orderNo}}', ctx) }
    }
  })

  const br = node('flow.branch', '判断')
  const down = node('mock.pinBranchDown', '下游')
  const { opts } = baseOpts([br, down], [edge(br, down, 'true')])
  const data = { result: { orderNo: 'A1' } }

  const result = await runGraph({
    ...opts,
    pinnedOutputs: {
      [br.id]: { output: { true: data }, upstream: data, runId: 'run_pin_br', pinnedAt: null }
    }
  })
  assert.equal(result.status, 'success', result.error?.message)
  const downOut = result.nodeOutputs[down.id] as Record<string, unknown>
  assert.deepEqual(
    downOut.passthrough,
    data,
    '下游 inputFallbacks.input 是直通上游数据，不是 {true:…} 包装'
  )
  assert.equal(downOut.viaTemplate, 'A1', 'run 根模板引用取到直通数据（收窄端口值）')
  assert.deepEqual(calls, ['down'], '只有下游真实执行')
})

/* ---------------- 汇总 ---------------- */

console.log(`\n结果：${results.length - failedCount}/${results.length} 通过\n`)
if (failedCount) process.exit(1)
