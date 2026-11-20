import assert from 'node:assert/strict'
import { test } from 'node:test'
import { unwrapJsonForDisplay } from '../src/renderer/src/lib/preview'

test('完整标记串解包为对象（转义消失）', () => {
  const inner = JSON.stringify({ SKU: { text: ['CAC-GY23602US'] } })
  const value = { detail: `…[层级过深，保留前 600 字符预览] ${inner}` }
  const out = unwrapJsonForDisplay(value) as {
    detail: { '…[层级过深，保留前 600 字符预览]': { SKU: { text: string[] } } }
  }
  const unwrapped = out.detail['…[层级过深，保留前 600 字符预览]']
  assert.deepEqual(unwrapped.SKU.text, ['CAC-GY23602US'])
})

test('截断残缺的标记串容错修复解包', () => {
  // 外层预览被截断：fields 值的内层 JSON 切在半路（真实场景：外层 clip 边界切在内层文本中间）
  const broken =
    '…[层级过深，保留前 600 字符预览] {"fields":"…[层级过深，保留前 600 字符预览] {\\"SKU\\":{\\"text\\":[\\"CAC-GY23602US\\"],\\"type\\":\\"text\\"},\\"内-长\\":{\\"text\\":\\"8'
  const out = unwrapJsonForDisplay({ detail: broken }) as {
    detail: Record<string, unknown>
  }
  const unwrapped = out.detail['…[层级过深，保留前 600 字符预览]']
  assert.notEqual(unwrapped, null)
  assert.equal(typeof unwrapped, 'object')
  const fields = (unwrapped as Record<string, unknown>).fields as Record<string, unknown>
  assert.notEqual(fields, null)
  assert.equal(typeof fields, 'object')
  // 展示文本里不再有整段转义
  assert.ok(!JSON.stringify(out).includes('\\\\"fields\\\\"'))
})

test('叶子截断串剥标记后修复解包', () => {
  const broken = `{"SKU":{"text":["A1"]},"desc":"…[已截断，原 9000 字符]`
  const out = unwrapJsonForDisplay({ body: broken }) as { body: Record<string, unknown> }
  assert.equal(typeof out.body, 'object')
  assert.deepEqual((out.body as Record<string, unknown>).SKU, { text: ['A1'] })
})

test('嵌套标记串（JSON 文本里又套标记串）递归解包', () => {
  const innermost = JSON.stringify({ SKU: 'X1' })
  const midStr = `…[层级过深，保留前 600 字符预览] ${innermost}`
  const mid = JSON.stringify({ fields: midStr })
  const value = { detail: `…[层级过深，保留前 600 字符预览] ${mid}` }
  const out = unwrapJsonForDisplay(value) as {
    detail: { '…[层级过深，保留前 600 字符预览]': { fields: Record<string, unknown> } }
  }
  const fields = out.detail['…[层级过深，保留前 600 字符预览]'].fields
  assert.equal(typeof fields, 'object')
  assert.deepEqual((fields as Record<string, unknown>)['…[层级过深，保留前 600 字符预览]'], { SKU: 'X1' })
})

test('普通文本与非法 JSON 原样保留', () => {
  const value = { a: '普通文本', b: '{not-json', c: 1, d: 'data:image/png;base64,AAAA' }
  assert.deepEqual(unwrapJsonForDisplay(value), value)
})

test('循环引用不炸（展示端防御）', () => {
  const node: Record<string, unknown> = { name: 'a' }
  node.self = node
  const out = unwrapJsonForDisplay(node) as Record<string, unknown>
  assert.equal(out.name, 'a')
  // 环被 seen 挡住：self 保持原引用，不再递归
  assert.equal(typeof out.self, 'object')
})
