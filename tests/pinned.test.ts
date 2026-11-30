/**
 * pinned.ts 专项（第五批 e3）：engine-runner.test.ts 已覆盖 resolvePinnedOutputs
 * 主链路（解析/三种丢弃原因/哨兵剥离/分支链穿透），这里补边角：
 * isBranchOutput 形态判定、残缺引用静默跳过、同节点重复引用去重、
 * 分支上游多入边取末条、全分支环的 depth 防线。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isBranchOutput, resolvePinnedOutputs } from '../src/main/engine/pinned'
import type { RunRecord, WorkflowGraph, WorkflowNode } from '../src/shared/types'

const node = (id: string): WorkflowNode =>
  ({ id, name: id, type: 'mock.eat', config: {}, position: { x: 0, y: 0 } }) as WorkflowNode

const rec = (context: unknown): RunRecord =>
  ({ id: 'r', startedAt: '2026-11-26T00:00:00.000Z', context }) as unknown as RunRecord

test('isBranchOutput：按输出形态判定（单键 true/false 包装），不认数组/标量/普通对象', () => {
  assert.equal(isBranchOutput({ true: 'x' }), true)
  assert.equal(isBranchOutput({ false: { a: 1 } }), true)
  assert.equal(isBranchOutput({ true: 'x', result: 'y' }), true)
  assert.equal(isBranchOutput({ result: 'x' }), false)
  assert.equal(isBranchOutput([1, 2]), false)
  assert.equal(isBranchOutput(null), false)
  assert.equal(isBranchOutput('str'), false)
})

test('resolvePinnedOutputs：残缺引用静默跳过（不进 dropped），同节点重复引用只取首条', () => {
  const a = node('a')
  const graph: WorkflowGraph = { nodes: [a], edges: [] }
  const records: Record<string, RunRecord> = {
    run_1: rec({ nodeOutputs: { a: { v: 'first' } } }),
    run_2: rec({ nodeOutputs: { a: { v: 'second' } } })
  }
  const res = resolvePinnedOutputs(
    [
      { nodeKey: '', runId: 'run_1' }, // 缺 nodeKey
      { nodeKey: 'a', runId: '' }, // 缺 runId
      { nodeKey: 'a', runId: 'run_1' },
      { nodeKey: 'a', runId: 'run_2' } // 重复引用 → seen 跳过
    ],
    graph,
    (id) => records[id] ?? null
  )
  assert.equal(res.dropped.length, 0, '残缺与重复引用静默跳过，不产生丢弃提示')
  assert.deepEqual(res.pinnedOutputs.a?.output, { v: 'first' })
})

test('resolvePinnedOutputs：分支钉住的上游重建——多入边取末条非分支，全分支环走 depth 防线', () => {
  const graph: WorkflowGraph = {
    nodes: [node('up1'), node('up2'), node('br'), node('r1'), node('r2')],
    edges: [
      { id: 'e1', source: 'up1', target: 'br' },
      { id: 'e2', source: 'up2', target: 'br' },
      { id: 'e3', source: 'r1', target: 'r2' },
      { id: 'e4', source: 'r2', target: 'r1' }
    ]
  }
  const record = rec({
    nodeOutputs: {
      up1: { v: '旧' },
      up2: { v: '新' },
      br: { true: { payload: 1 } },
      r1: { true: 1 },
      r2: { false: 2 }
    }
  })
  const res = resolvePinnedOutputs(
    [
      { nodeKey: 'br', runId: 'run_br' },
      { nodeKey: 'r1', runId: 'run_br' }
    ],
    graph,
    () => record
  )
  assert.deepEqual(res.pinnedOutputs.br?.upstream, { v: '新' }, '多入边取最后一条非分支上游（覆盖语义）')
  assert.equal(
    res.pinnedOutputs.r1?.upstream,
    undefined,
    '上游全是分支包装且成环时 depth 防线兜底返回 undefined，不炸不伪造直通数据'
  )
})
