/**
 * AI 失败自愈链路单测：修复重试（含非法 JSON 死分支回归）、失败上下文注入、runId 精确取运行。
 * dao / ai.service 走 build-tests.mjs 的内存 stub，不碰真实 SQLite 或网络。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ChatMessage } from '../src/main/services/ai.service'
import { diagnoseRun, repairWorkflow } from '../src/main/services/ai-workflow.service'
import type { RunRecord } from '../src/shared/types'

const DRAFT = {
  nodes: [
    {
      id: 'n1',
      type: 'script.js',
      name: '脚本',
      config: { code: 'return input.rows' },
      position: { x: 0, y: 0 },
      inputs: [],
      outputs: []
    }
  ],
  edges: []
}

function makeRun(id: string, error: string): RunRecord {
  return {
    id,
    workflowId: 'wf_repair',
    workflowName: '修复测试工作流',
    projectId: null,
    projectName: null,
    trigger: 'manual',
    status: 'failed',
    isTest: true,
    startedAt: `2026-11-27T08:0${id.slice(-1)}:00.000Z`,
    endedAt: `2026-11-27T08:0${id.slice(-1)}:05.000Z`,
    durationMs: 5000,
    error: { message: error },
    context: { nodeOutputs: { n1: { result: 'partial' } }, nodeStatuses: { n1: 'failed', n2: 'skipped' } }
  } as unknown as RunRecord
}

const RUN_A = makeRun('run_a', '脚本第 5 行出错：rows.map is not a function')
const RUN_B = makeRun('run_b', '另一条运行的错误')

const EVENTS: Record<string, unknown[]> = {
  run_a: [
    {
      id: 1,
      runId: 'run_a',
      nodeKey: 'n1',
      nodeName: '脚本',
      event: 'failed',
      status: 'failed',
      message: '脚本第 5 行出错：rows.map is not a function',
      payload: { inputs: { input: { rows: 'not-an-array' }, run: { ok: true } }, screenshotPath: null },
      ts: '2026-11-27T08:01:00.000Z'
    }
  ],
  run_b: []
}

;(globalThis as unknown as Record<string, unknown>).__flowpilotDaoMock = {
  workflow: {
    summaries: () => [],
    get: (id: string) =>
      id === 'wf_repair'
        ? { id, name: '修复测试工作流', type: 'script', draft: DRAFT }
        : null
  },
  run: {
    query: () => ({ items: [RUN_A, RUN_B], total: 2 }),
    get: (id: string) => (id === RUN_A.id ? RUN_A : id === RUN_B.id ? RUN_B : null),
    events: (id: string) => EVENTS[id] ?? []
  },
  project: { all: () => [] }
}

const VALID_REPAIR = JSON.stringify({
  name: '修复后的工作流',
  type: 'script',
  summary: '把 rows 强制转成数组后再处理',
  nodes: [{ type: 'script.js', name: '脚本', config: { code: 'const rows = Array.isArray(input.rows) ? input.rows : []; return rows.map((r) => r)' } }],
  edges: []
})

function setChatMock(contents: string[], sink?: ChatMessage[][]): void {
  let i = 0
  ;(globalThis as unknown as Record<string, unknown>).__flowpilotAiChatMock = (
    messages: ChatMessage[]
  ) => {
    sink?.push(messages)
    const content = contents[Math.min(i, contents.length - 1)]
    i++
    return Promise.resolve({ content })
  }
}

test('repairWorkflow：非法 JSON 也进入反馈重试（死分支回归）', async () => {
  const calls: ChatMessage[][] = []
  setChatMock(['这不是 JSON', VALID_REPAIR], calls)
  const result = await repairWorkflow({ workflowId: 'wf_repair' })
  assert.equal(result.name, '修复后的工作流')
  assert.equal(calls.length, 2)
  assert.ok(
    calls[1].some((m) => m.role === 'user' && m.content.includes('输出不是合法 JSON')),
    '第二轮必须带上一轮的错误反馈'
  )
})

test('repairWorkflow：模型只回文字时强制重新输出完整图', async () => {
  const calls: ChatMessage[][] = []
  setChatMock([JSON.stringify({ reply: '这个流程应该用的是 run.list' }), VALID_REPAIR], calls)
  const result = await repairWorkflow({ workflowId: 'wf_repair' })
  assert.equal(result.name, '修复后的工作流')
  assert.equal(calls.length, 2)
  assert.ok(calls[1].some((m) => m.content.includes('不能只输出')))
})

test('repairWorkflow：失败时输入快照与节点状态进入 prompt', async () => {
  const calls: ChatMessage[][] = []
  setChatMock([VALID_REPAIR], calls)
  await repairWorkflow({ workflowId: 'wf_repair' })
  const task = calls[0].map((m) => m.content).join('\n')
  assert.ok(task.includes('【失败时输入快照】'), '缺少失败输入快照段落')
  assert.ok(task.includes('not-an-array'), '模型看不到它是拿着什么数据失败的')
  assert.ok(task.includes('【非成功节点状态】'), '缺少节点状态段落')
  assert.ok(task.includes('n2: skipped'), '模型应知道哪些节点根本没执行')
})

test('diagnoseRun：指定 runId 时按该次运行取上下文', async () => {
  const calls: ChatMessage[][] = []
  setChatMock(['这是诊断结论'], calls)
  const answer = await diagnoseRun({ workflowId: 'wf_repair', runId: 'run_b' })
  assert.equal(answer, '这是诊断结论')
  const task = calls[0].map((m) => m.content).join('\n')
  assert.ok(task.includes('run_b'), 'prompt 应指向指定的运行')
  assert.ok(task.includes('另一条运行的错误'), '不应拿最近一次失败冒充指定运行')
  assert.ok(!task.includes('not-an-array'), '指定 runId 时不应混入另一次运行的输入快照')
})

test('repairWorkflow：runId 不属于该工作流时明确报错', async () => {
  setChatMock([VALID_REPAIR])
  await assert.rejects(
    () => repairWorkflow({ workflowId: 'wf_repair', runId: 'run_missing' }),
    /不属于这条工作流/
  )
})
