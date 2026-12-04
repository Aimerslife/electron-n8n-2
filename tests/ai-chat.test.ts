import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  HISTORY_WINDOW,
  buildHistory,
  serializeResult,
  splitOverflow,
  toIpcMessage,
  turnToProtocolTurn,
  extractCodeBlock,
  type HistoryTurn
} from '../src/renderer/src/lib/ai-chat'
import type { AiWorkflowResult } from '../src/shared/api'

/** 最小工作流结果构造（只带 serializeResult 消费的字段） */
const mkResult = (overrides: Partial<AiWorkflowResult> = {}): AiWorkflowResult =>
  ({
    name: '测试流',
    type: 'script',
    summary: '摘要',
    graph: {
      nodes: [
        { id: 'n1', type: 'script.js', name: '脚本一', config: { code: 'return 1' } },
        { id: 'n2', type: 'script.js', name: '脚本二', config: { code: 'return 2' } }
      ],
      edges: [{ source: 'n1', target: 'n2', sourceHandle: 'result', targetHandle: 'input' }]
    },
    ...overrides
  }) as AiWorkflowResult

test('toIpcMessage：Error 取 message，其余 String 化', () => {
  assert.equal(toIpcMessage(new Error('boom')), 'boom')
  assert.equal(toIpcMessage('raw text'), 'raw text')
  assert.equal(toIpcMessage(42), '42')
})

test('serializeResult：直答轮只保留回答文本，不带工作流 JSON', () => {
  const out = serializeResult(mkResult({ reply: '这个项目用于自动化审批' } as Partial<AiWorkflowResult>))
  assert.equal(out, '这个项目用于自动化审批')
})

test('serializeResult：edges 的 source/target 转成节点下标（AI JSON 协议契约）', () => {
  const out = JSON.parse(serializeResult(mkResult()))
  assert.equal(out.name, '测试流')
  assert.equal(out.edges[0].source, 0)
  assert.equal(out.edges[0].target, 1)
  assert.equal(out.edges[0].sourceHandle, 'result')
})

test('serializeResult：config 紧凑化——短值原样、超长截断', () => {
  const long = 'x'.repeat(900)
  const result = mkResult()
  result.graph.nodes[0].config = { code: long, count: 3, nested: { a: 1 } }
  const out = JSON.parse(serializeResult(result))
  const config = out.nodes[0].config as Record<string, unknown>
  assert.equal(config.code, `${long.slice(0, 800)}…（历史展示截断，实际配置请以画布为准）`)
  assert.equal(config.count, 3) // 短的非字符串值原样保留
  assert.deepEqual(config.nested, { a: 1 }) // 不超长的对象保留原始值（不字符串化）
})

test('serializeResult：config 序列化失败（循环引用）跳过该键不炸', () => {
  const circular: Record<string, unknown> = { k: 1 }
  circular.self = circular
  const result = mkResult()
  result.graph.nodes[0].config = circular
  const out = JSON.parse(serializeResult(result))
  assert.deepEqual((out.nodes[0].config as Record<string, unknown>).k, 1)
  assert.equal('self' in (out.nodes[0].config as object), false)
})

test('splitOverflow：失败轮不进任何一侧，超窗裁出 overflow（最早在前）', () => {
  const turns: HistoryTurn[] = []
  for (let i = 0; i < 35; i += 1) {
    turns.push({ role: 'user', content: `u${i}` })
    turns.push({ role: 'assistant', content: `a${i}` })
  }
  turns.push({ role: 'assistant', content: '失败轮', failed: true })
  const total = turns.length // 71
  const { overflow, recent } = splitOverflow(turns)
  assert.equal(overflow.length + recent.length, total - 1) // 失败轮被剔除
  assert.equal(recent.length, HISTORY_WINDOW)
  assert.equal(overflow[0].content, 'u0')
  assert.equal(overflow[overflow.length - 1].content, 'u20') // 41 项溢出：20 对完整 + u20
  assert.equal(recent[0].content, 'a20') // 窗口从 a20 开始
  // recent 恰好是窗口内最后 29 轮合格轮
  const eligible = turns.filter((t) => !t.failed)
  assert.deepEqual(recent, eligible.slice(eligible.length - HISTORY_WINDOW))
})

test('turnToProtocolTurn：user 原样、assistant 带 result 序列化、单条 15k 截断', () => {
  const user = turnToProtocolTurn({ role: 'user', content: 'u'.repeat(16000) })
  assert.equal(user.role, 'user')
  assert.equal(user.content.length, 15_000)

  const assistant = turnToProtocolTurn({ role: 'assistant', content: '占位', result: mkResult() })
  assert.equal(assistant.role, 'assistant')
  assert.ok(assistant.content.startsWith('{"name"')) // 序列化回紧凑 JSON
})

test('buildHistory：只含窗口内合格轮的协议映射', () => {
  const turns: HistoryTurn[] = [
    { role: 'user', content: '早期', failed: false },
    { role: 'assistant', content: '错误文本', failed: true },
    { role: 'user', content: '最近一问' },
    { role: 'assistant', content: '占位', result: mkResult({ name: '最近答' }) }
  ]
  const history = buildHistory(turns)
  assert.equal(history.length, 4) // 最近一条失败轮压缩成提示保留，其余仍剔除
  assert.equal(history[0].content, '早期')
  assert.ok(history[1].content.includes('【上次生成失败') && history[1].content.includes('错误文本'))
  assert.ok(history[3].content.includes('"name":"最近答"'))
})

test('extractCodeBlock：多块优先 JS/TS，剥掉围栏与末尾换行', () => {
  const answer = [
    '这是改动说明：',
    '```json',
    '{"note": 1}',
    '```',
    '```javascript',
    "return { ok: true },",
    '```',
    '直接复制上面代码即可。'
  ].join('\n')
  assert.equal(extractCodeBlock(answer), 'return { ok: true },')
})

test('extractCodeBlock：无围栏或未闭合围栏不可应用', () => {
  assert.equal(extractCodeBlock('普通文本回答'), null)
  assert.equal(extractCodeBlock('```js\nreturn 1'), null)
})

test('extractCodeBlock：无语言标记取第一块', () => {
  assert.equal(extractCodeBlock('```\nconst a = 1\n```'), 'const a = 1')
})
