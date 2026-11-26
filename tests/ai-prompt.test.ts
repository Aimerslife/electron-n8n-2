/**
 * SYSTEM_PROMPT 单测（清单第 10 项「SYSTEM_PROMPT 裁剪」的防回涨护栏）：
 *  - buildNodeCatalogue：紧凑序列化的结构正确性（可解析 / 20 节点 / 端口格式 / 无 UI 提示词泄漏）
 *  - SYSTEM_PROMPT：关键规则锚点齐全 + 体积阈值（防止再次把 hint 全文或缩进 JSON 塞回去）
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { NODE_SPECS } from '../src/shared/node-spec'
import { SYSTEM_PROMPT, buildNodeCatalogue, extractDirectReply } from '../src/main/services/ai-prompt'

test('节点清单：可解析、节点数与内置 spec 一致、基本字段齐全', () => {
  const catalogue = JSON.parse(buildNodeCatalogue()) as Array<Record<string, unknown>>
  assert.equal(catalogue.length, NODE_SPECS.length)
  for (const node of catalogue) {
    assert.equal(typeof node.type, 'string')
    assert.equal(typeof node.label, 'string')
    assert.equal(typeof node.group, 'string')
    assert.ok(Array.isArray(node.inputs))
    assert.ok(Array.isArray(node.outputs))
    assert.ok(Array.isArray(node.fields))
  }
})

test('节点清单：端口压成 "key:dataType" 字符串，与 spec 对应', () => {
  const catalogue = JSON.parse(buildNodeCatalogue()) as Array<{
    type: string
    inputs: string[]
    outputs: string[]
  }>
  const byType = new Map(catalogue.map((n) => [n.type, n]))
  const loop = byType.get('flow.loop')
  assert.ok(loop)
  assert.ok(loop.inputs.includes('input:any'))
  assert.ok(loop.outputs.includes('each:any'))
  assert.ok(loop.outputs.includes('done:any'))
  const http = byType.get('http.request')
  assert.ok(http)
  assert.ok(http.outputs.includes('status:number'))
  assert.ok(http.outputs.includes('body:any'))
})

test('节点清单：无 placeholder / hint 泄漏，required 仅在 true 时输出', () => {
  const raw = buildNodeCatalogue()
  assert.equal(raw.includes('placeholder'), false)
  assert.equal(raw.includes('"hint"'), false)
  // required 只以 {"required":true} 形态出现，不允许 required:false
  assert.equal(raw.includes('"required":false'), false)
  const catalogue = JSON.parse(raw) as Array<{ fields: Array<Record<string, unknown>> }>
  for (const node of catalogue) {
    for (const field of node.fields) {
      if ('required' in field) assert.equal(field.required, true)
    }
  }
})

test('节点清单：select 字段只留选项值列表（去 label），关键节点保留 options', () => {
  const catalogue = JSON.parse(buildNodeCatalogue()) as Array<{
    type: string
    fields: Array<{ key: string; options?: unknown[] }>
  }>
  const http = catalogue.find((n) => n.type === 'http.request')
  assert.ok(http)
  const method = http.fields.find((f) => f.key === 'method')
  assert.ok(method)
  assert.ok(Array.isArray(method.options))
  assert.deepEqual(method.options, ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])
})

test('SYSTEM_PROMPT：关键规则锚点齐全（输出格式 / 卡片 / 多轮对话 / 模板引用 / 分支）', () => {
  const anchors = [
    '可用节点清单：',
    '只输出一个 JSON 对象',
    '可用 ```json 包裹',
    '【工作流卡片】',
    '多轮对话规则',
    '延续修改',
    '严禁复刻历史工作流',
    '{{run.',
    '{{input.',
    '{{env.',
    'flow.loop',
    'flow.branch',
    'sourceHandle: "true"',
    'required: true 的字段必须给值',
    '0 基下标',
    '无环',
    // 直答规则（轻问轻答）：纯提问只回极简 reply JSON
    '直答规则',
    '{"reply": '
  ]
  for (const anchor of anchors) {
    assert.ok(SYSTEM_PROMPT.includes(anchor), `缺少锚点：${anchor}`)
  }
})

test('extractDirectReply：reply 非空字符串才算直答，其余一律返回 null', () => {
  // 有效直答（可被 ```json 包裹后 parse 出的裸对象）
  assert.equal(extractDirectReply({ reply: ' 这个流程是定时抓取亚马逊订单的。 ' }), '这个流程是定时抓取亚马逊订单的。')
  // 带工作流字段的混合输出：只要 reply 合法就按直答处理（模型偶尔多给字段不炸）
  assert.equal(extractDirectReply({ reply: '你好', name: 'x' }), '你好')
  // 非法形态全部拒绝
  assert.equal(extractDirectReply({ reply: '   ' }), null)
  assert.equal(extractDirectReply({ reply: '' }), null)
  assert.equal(extractDirectReply({ reply: 42 }), null)
  assert.equal(extractDirectReply({}), null)
  assert.equal(extractDirectReply(null), null)
  assert.equal(extractDirectReply('一个普通工作流 JSON 字符串'), null)
  // 超长护栏
  assert.equal(extractDirectReply({ reply: 'a'.repeat(9_000) })?.length, 8_000)
})

test('extractDirectReply：带 nodes 的纯工作流输出不受影响（不会被误判成直答）', () => {
  // reply 缺失 + 工作流字段齐全 → 返回 null，调用方继续走 normalizeWorkflow
  const workflowOut = { name: '抓取订单', type: 'page', summary: 's', nodes: [], edges: [] }
  assert.equal(extractDirectReply(workflowOut), null)
})

test('SYSTEM_PROMPT：体积防回涨阈值（裁剪后 ~9k 字符，回涨超 12k 即失败）', () => {
  assert.ok(SYSTEM_PROMPT.length > 4_000, 'SYSTEM_PROMPT 短得可疑，内容可能丢失')
  assert.ok(
    SYSTEM_PROMPT.length < 12_000,
    `SYSTEM_PROMPT 体积回涨到 ${SYSTEM_PROMPT.length} 字符（阈值 12000）——检查是否把 hint 全文或缩进 JSON 塞回了节点清单`
  )
})
