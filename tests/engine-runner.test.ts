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
import { pruneGraphToAncestors } from '../src/main/engine/prune'
import { PauseGate, runGraph } from '../src/main/engine/runner'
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

/* ---------------- 汇总 ---------------- */

console.log(`\n结果：${results.length - failedCount}/${results.length} 通过\n`)
if (failedCount) process.exit(1)
