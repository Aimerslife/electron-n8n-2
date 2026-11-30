import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compactJsonForDisplay, unwrapJsonForDisplay } from '../src/renderer/src/lib/preview'

test('JSON 文本字符串解包成对象（转义消失）', () => {
  const out = unwrapJsonForDisplay('{"a":1,"b":"文本"}')
  assert.deepEqual(out, { a: 1, b: '文本' })
})

test('嵌套对象里的 JSON 文本字段递归解包，非文本字段原样', () => {
  const input = { body: '{"k":[1,2]}', note: '普通文本', count: 3, flag: null }
  const out = unwrapJsonForDisplay(input) as typeof input
  assert.deepEqual(out.body, { k: [1, 2] })
  assert.equal(out.note, '普通文本')
  assert.equal(out.count, 3)
  assert.equal(out.flag, null)
})

test('非法 JSON 字符串原样保留', () => {
  assert.equal(unwrapJsonForDisplay('这不是JSON'), '这不是JSON')
  assert.equal(unwrapJsonForDisplay('{坏数据}'), '{坏数据}')
})

test('深层预览标记串「…[层级过深…] {json}」→ 标记降为键名 + 内层解包', () => {
  const marked = '…[层级过深，保留前 12 字符预览] {"inner":{"x":1}}'
  const out = unwrapJsonForDisplay(marked) as Record<string, unknown>
  assert.deepEqual(out, { '…[层级过深，保留前 12 字符预览]': { inner: { x: 1 } } })
})

test('叶子截断串「…[已截断，原 N 字符]」→ 剥标记补闭合修复出对象', () => {
  // 原文 {"a":1,"big":"xxxxx…"} 被叶子截断后带标记尾巴
  const text = '{"a":1,"big":"xxxx…[已截断，原 16401 字符]'
  const out = unwrapJsonForDisplay(text)
  assert.deepEqual(out, { a: 1, big: 'xxxx' })
})

test('无标记的残缺半串 → 容错补闭合（截断点前内容保住）', () => {
  assert.deepEqual(unwrapJsonForDisplay('{"a":1,"b":"he'), { a: 1, b: 'he' }) // 字符串中途截断
  assert.deepEqual(unwrapJsonForDisplay('{"a":1,"b":'), { a: 1 }) // 键名闭合不算值边界，回退到上一完整值
  assert.deepEqual(unwrapJsonForDisplay('[1,2,'), [1, 2])
})

test('截断的标记串 → 标记解析失败走容错修复', () => {
  const text = '…[层级过深，保留前 8 字符预览] {"rows":[1,2'
  const out = unwrapJsonForDisplay(text) as Record<string, unknown>
  const keys = Object.keys(out)
  assert.equal(keys.length, 1)
  assert.ok(keys[0].startsWith('…['))
  assert.deepEqual(out[keys[0]], { rows: [1, 2] })
})

test('超过 1MB 的字符串不解包（防病态数据拖垮展示）', () => {
  const big = JSON.stringify({ a: 'y'.repeat(1_100_000) })
  assert.equal(unwrapJsonForDisplay(big), big)
})

test('深度上限：超过 24 层的嵌套 JSON 文本不再解包，浅层照常', () => {
  const deepObj = (levels: number): Record<string, unknown> => {
    let cur: unknown = '{"x":1}'
    for (let i = 0; i < levels; i += 1) cur = { a: cur }
    return cur as Record<string, unknown>
  }
  const shallow = unwrapJsonForDisplay(deepObj(10))
  // 10 层：最内层 JSON 文本已解包（不再是一整段字符串）
  let node: unknown = shallow
  while (node && typeof node === 'object' && 'a' in (node as object)) node = (node as Record<string, unknown>).a
  assert.deepEqual(node, { x: 1 })

  // 30 层：超过深度 24，最内层保留原始字符串
  const deep = unwrapJsonForDisplay(deepObj(30))
  let dnode: unknown = deep
  while (dnode && typeof dnode === 'object' && 'a' in (dnode as object)) dnode = (dnode as Record<string, unknown>).a
  assert.equal(dnode, '{"x":1}')
})

test('环引用不炸：自引用处返回原值并保留结构', () => {
  const o: Record<string, unknown> = { a: 1 }
  o.self = o
  const out = unwrapJsonForDisplay(o) as Record<string, unknown>
  assert.equal(out.a, 1)
  assert.equal(out.self, o) // seen 命中，直接返回原引用
})

test('不 mutate 入参（返回新结构）', () => {
  const input = { body: '{"k":1}' }
  const snapshot = JSON.stringify(input)
  unwrapJsonForDisplay(input)
  assert.equal(JSON.stringify(input), snapshot)
})

test('compactJsonForDisplay：data URI 与裸 base64 长串截成占位，短串不动', () => {
  const uri = `data:image/png;base64,${'A'.repeat(400)}`
  const out1 = compactJsonForDisplay(JSON.stringify({ img: uri }))
  assert.ok(out1.includes('…[base64'))
  assert.ok(!out1.includes('A'.repeat(400)))

  const bare = `"${'B'.repeat(3000)}"`
  const out2 = compactJsonForDisplay(`{"raw":${bare}}`)
  assert.ok(out2.includes('…[base64'))

  const plain = '{"normal":"短文本"}'
  assert.equal(compactJsonForDisplay(plain), plain)
})
