/**
 * SYSTEM_PROMPT 单测（清单第 10 项「SYSTEM_PROMPT 裁剪」的防回涨护栏）：
 *  - buildNodeCatalogue：紧凑序列化的结构正确性（可解析 / 20 节点 / 端口格式 / 无 UI 提示词泄漏）
 *  - SYSTEM_PROMPT：关键规则锚点齐全 + 体积阈值（防止再次把 hint 全文或缩进 JSON 塞回去）
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { NODE_SPECS } from '../src/shared/node-spec'
import { SYSTEM_PROMPT, buildNodeCatalogue } from '../src/main/services/ai-prompt'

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
    '无环'
  ]
  for (const anchor of anchors) {
    assert.ok(SYSTEM_PROMPT.includes(anchor), `缺少锚点：${anchor}`)
  }
})

test('SYSTEM_PROMPT：体积防回涨阈值（裁剪后 ~9k 字符，回涨超 12k 即失败）', () => {
  assert.ok(SYSTEM_PROMPT.length > 4_000, 'SYSTEM_PROMPT 短得可疑，内容可能丢失')
  assert.ok(
    SYSTEM_PROMPT.length < 12_000,
    `SYSTEM_PROMPT 体积回涨到 ${SYSTEM_PROMPT.length} 字符（阈值 12000）——检查是否把 hint 全文或缩进 JSON 塞回了节点清单`
  )
})
