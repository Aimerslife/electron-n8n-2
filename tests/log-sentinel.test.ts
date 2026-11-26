import assert from 'node:assert/strict'
import { test } from 'node:test'
import { stripLogSentinels } from '../src/renderer/src/lib/log-sentinel'

test('剔除数组中的「其余 N 项已省略」哨兵', () => {
  const input = { items: [{ a: 1 }, '…[其余 1 项已省略]', { a: 2 }] }
  const out = stripLogSentinels(input) as typeof input
  assert.equal(out.items.length, 2)
  assert.deepEqual(out.items[0], { a: 1 })
  assert.deepEqual(out.items[1], { a: 2 })
})

test('剔除循环引用 / 层级过深 / 脱敏 / 深层预览哨兵', () => {
  const input = [
    '…[循环引用已省略]',
    '…[层级过深已省略]',
    '***[已脱敏]',
    '…[层级过深，保留前 600 字符预览] {"a":1}',
    'keep'
  ]
  const out = stripLogSentinels(input) as string[]
  assert.deepEqual(out, ['keep'])
})

test('正常数据不动 —— 含省略号开头的普通文本', () => {
  const input = { list: ['…[这不是哨兵的普通文本', '正常', 123, null, true] }
  const out = stripLogSentinels(input) as typeof input
  assert.deepEqual(out, input)
})

test('叶子「已截断」文本保留 —— 它拼接在原文尾部，不是独立哨兵', () => {
  const input = { raw: 'xx…[已截断，原 16401 字符]' }
  const out = stripLogSentinels(input) as typeof input
  assert.equal(out.raw, input.raw)
})

test('嵌套结构下钻清洗，且不 mutate 入参', () => {
  const inner = [{ v: 1 }, '…[其余 3 项已省略]']
  const input = { body: { data: { items: inner } } }
  const snapshot = JSON.stringify(input)
  const out = stripLogSentinels(input) as typeof input
  assert.equal(out.body.data.items.length, 1)
  assert.equal(JSON.stringify(input), snapshot)
  assert.equal(inner.length, 2)
})

test('真实事故形态：21 项里第 21 项是哨兵 → 清洗后 map 不再遇到假元素', () => {
  const rows = Array.from({ length: 20 }, (_, i) => ({ fields: { SKU: [`S${i}`] } }))
  rows.push('…[其余 1 项已省略]')
  const out = stripLogSentinels({ body: { data: { items: rows } } }) as {
    body: { data: { items: Array<{ fields?: { SKU: string[] } }> } }
  }
  assert.equal(out.body.data.items.length, 20)
  for (const item of out.body.data.items) {
    // 每一项都是真记录 —— item.fields 取子键不会再 undefined
    assert.ok(item.fields && item.fields.SKU[0].startsWith('S'))
  }
})
