import assert from 'node:assert/strict'
import { test } from 'node:test'
import { distinctValues, inferColumnTypes, inferColumnType } from '../src/shared/column-type'

type Row = Record<string, unknown>

test('numeric：数值占比 >80% 判数值（含千分位/货币符号/百分号/字符串数字）', () => {
  const rows: Row[] = [
    { 金额: '1,200', 单价: '￥9.9', 折扣: '85%', 数量: 10 },
    { 金额: 800, 单价: 12, 折扣: '90%', 数量: 4 },
    { 金额: 300, 单价: '5.5', 折扣: 0.8, 数量: 2 },
    { 金额: '', 单价: null, 折扣: '', 数量: 1 }
  ]
  assert.equal(inferColumnType('金额', rows), 'numeric')
  assert.equal(inferColumnType('单价', rows), 'numeric')
  assert.equal(inferColumnType('折扣', rows), 'numeric')
  assert.equal(inferColumnType('数量', rows), 'numeric')
})

test('temporal：列名命中时间词 / 值全为日期形态', () => {
  const rows: Row[] = [
    { 下单日期: '2025-01-05', day: '2025/03/12', 备注: 'x' },
    { 下单日期: '2025年2月1日', day: '2025-03-13', 备注: 'y' },
    { 下单日期: '2025-03-08', day: '2025/03/14', 备注: 'z' }
  ]
  // 列名兜底：'20250105' 纯数字形态也判 temporal（列名含「日期」）
  assert.equal(inferColumnType('下单日期', rows), 'temporal')
  assert.equal(inferColumnType('day', rows), 'temporal')
  // 值形态兜底：列名无关但值全是日期
  const byValue: Row[] = [{ v: '2025-01-05' }, { v: '2025/02/01' }]
  assert.equal(inferColumnType('v', byValue), 'temporal')
})

test('boolean：≤2 基数且全落布尔词表', () => {
  const rows: Row[] = [
    { ok: 'true', 状态: '是' },
    { ok: 'false', 状态: '否' },
    { ok: 'true', 状态: '是' }
  ]
  assert.equal(inferColumnType('ok', rows), 'boolean')
  assert.equal(inferColumnType('状态', rows), 'boolean')
})

test('text：高基数或非数值形态', () => {
  const rows: Row[] = [{ 品类: 'A' }, { 品类: 'B' }, { 品类: 'C' }]
  assert.equal(inferColumnType('品类', rows), 'text')
  // 80% 线：数值占比不足按文本
  const mixed: Row[] = [{ v: '1' }, { v: '2' }, { v: '3' }, { v: 'abc' }, { v: '5' }]
  assert.equal(inferColumnType('v', mixed), 'text')
})

test('空列（全空值）判 text 不炸', () => {
  const rows: Row[] = [{ a: '' }, { a: null }]
  assert.equal(inferColumnType('a', rows), 'text')
  assert.equal(inferColumnType('不存在的列', rows), 'text')
})

test('inferColumnTypes：整表一次推断', () => {
  const rows: Row[] = [
    { id: 1, name: '甲', price: '9.9', ok: '是', at: '2025-01-01' },
    { id: 2, name: '乙', price: '12', ok: '否', at: '2025-01-02' }
  ]
  const types = inferColumnTypes(['id', 'name', 'price', 'ok', 'at'], rows)
  assert.equal(types.id, 'numeric')
  assert.equal(types.name, 'text')
  assert.equal(types.price, 'numeric')
  assert.equal(types.ok, 'boolean')
  assert.equal(types.at, 'temporal')
})

test('distinctValues：≤上限回 distinct 列表，超上限回 null', () => {
  const few: Row[] = [{ c: 'x' }, { c: 'y' }, { c: '' }]
  assert.deepEqual(distinctValues('c', few), ['x', 'y'])
  const many: Row[] = Array.from({ length: 60 }, (_, i) => ({ c: `v${i}` }))
  assert.equal(distinctValues('c', many), null)
})
