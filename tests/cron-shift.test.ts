import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseShiftableCron, shiftCron } from '../src/renderer/src/lib/cron-shift'

// ---------- parseShiftableCron ----------

test('step 形态：*/30 → 相位 0、周期 30', () => {
  assert.deepEqual(parseShiftableCron('*/30 * * * *'), { phase: 0, period: 30, tail: '* * * *' })
})

test('step 带相位：5/30 → 相位 5；范围 5-59/30 相位取起点', () => {
  assert.deepEqual(parseShiftableCron('5/30 * * * *'), { phase: 5, period: 30, tail: '* * * *' })
  assert.deepEqual(parseShiftableCron('5-59/30 * * * *'), { phase: 5, period: 30, tail: '* * * *' })
})

test('list 等差环绕：5,35 → 周期 30；0,10,...,50 → 周期 10', () => {
  assert.deepEqual(parseShiftableCron('5,35 * * * *'), { phase: 5, period: 30, tail: '* * * *' })
  assert.deepEqual(parseShiftableCron('0,10,20,30,40,50 * * * *'), {
    phase: 0,
    period: 10,
    tail: '* * * *'
  })
})

test('单值 list 视为每小时：0 * * * * → 周期 60', () => {
  assert.deepEqual(parseShiftableCron('0 * * * *'), { phase: 0, period: 60, tail: '* * * *' })
  assert.deepEqual(parseShiftableCron('17 * * * *'), { phase: 17, period: 60, tail: '* * * *' })
})

test('tail 原样保留（日/月/周域）', () => {
  assert.deepEqual(parseShiftableCron('*/30 * 1 1 1'), { phase: 0, period: 30, tail: '* 1 1 1' })
})

test('不可平移形态返回 null', () => {
  assert.equal(parseShiftableCron('* * * * *'), null) // 每分钟：没有可错开相位
  assert.equal(parseShiftableCron('0 9 * * *'), null) // 小时域非通配：平移分钟无意义
  assert.equal(parseShiftableCron('*/30 * * *'), null) // 非 5 段
  assert.equal(parseShiftableCron('5,20,50 * * * *'), null) // 间隔不均（15/30/15）
  assert.equal(parseShiftableCron('5,20 * * * *'), null) // 等差但首尾不环绕闭合
  assert.equal(parseShiftableCron('3,13,23 * * * *'), null) // 等差但缺 33/43/53，不是完整周期
  assert.equal(parseShiftableCron('*/1 * * * *'), null) // step<2
  assert.equal(parseShiftableCron('60 * * * *'), null) // 分钟越界
  assert.equal(parseShiftableCron('5,35'), null) // 段数不足
})

// ---------- shiftCron ----------

test('平移 +7：*/30 → 7,37（显式列表形态输出）', () => {
  assert.equal(shiftCron('*/30 * * * *', 7), '7,37 * * * *')
})

test('平移 -3：5,35 → 2,32', () => {
  assert.equal(shiftCron('5,35 * * * *', -3), '2,32 * * * *')
})

test('每小时形态平移：0 * * * * +15 → 15 * * * *', () => {
  assert.equal(shiftCron('0 * * * *', 15), '15 * * * *')
})

test('负回绕：0,30 -7 → 23,53（环绕取模后升序输出）', () => {
  assert.equal(shiftCron('0,30 * * * *', -7), '23,53 * * * *')
})

test('tail 在平移后原样保留', () => {
  assert.equal(shiftCron('*/30 * 1 1 1', 5), '5,35 * 1 1 1')
})

test('delta=0 / 不可平移表达式返回 null', () => {
  assert.equal(shiftCron('*/30 * * * *', 0), null)
  assert.equal(shiftCron('0 9 * * *', 5), null)
})

test('小数 delta 四舍五入：+1.4 → +1 分钟', () => {
  assert.equal(shiftCron('*/30 * * * *', 1.4), '1,31 * * * *')
})

test('平移后表达式与原式语义同构（仅相位不同）：round-trip', () => {
  const shifted = shiftCron('0,10,20,30,40,50 * * * *', 4)
  assert.equal(shifted, '4,14,24,34,44,54 * * * *')
  assert.deepEqual(parseShiftableCron(shifted!), { phase: 4, period: 10, tail: '* * * *' })
})
