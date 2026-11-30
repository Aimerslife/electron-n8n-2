import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createFreshnessGate } from '../src/renderer/src/lib/freshness'

test('首次调用放行，阈值内拦截（KeepAlive 快速切页跳过重拉）', () => {
  const gate = createFreshnessGate(3000)
  assert.equal(gate(), true)
  // 连续两次调用的真实间隔是微秒级，必然落在 3s 阈值内
  assert.equal(gate(), false)
  assert.equal(gate(), false)
})

test('超过阈值后恢复放行，并记录新的放行时间', async () => {
  // node:test 的 mock.timers 在 Node 26 下 Date 从 epoch 0 起步且 setSystemTime/time 均不生效，
  // 因此用真实时钟 + 微小阈值验证同一语义
  const gate = createFreshnessGate(5)
  assert.equal(gate(), true)
  assert.equal(gate(), false)
  await new Promise((resolve) => setTimeout(resolve, 12))
  assert.equal(gate(), true)
  // 上一次放行重新计时：阈值内再调不放行
  assert.equal(gate(), false)
})

test('阈值 0 = 每次都放行（0 属于「不设门槛」语义）', () => {
  const gate = createFreshnessGate(0)
  assert.equal(gate(), true)
  assert.equal(gate(), true)
})
