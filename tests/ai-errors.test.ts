/**
 * AI 请求两层容错的判定函数单测：
 *  - isFailoverable：故障转移（换模型）的错误分类
 *  - isRetryableNetwork：网络层重试（同模型重发）的错误分类
 *  - sleepMs：退避等待响应停止信号提前返回
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isFailoverable, isRetryableNetwork, sleepMs } from '../src/main/services/ai-errors'

const aborted = AbortSignal.abort()

test('故障转移判定：400/402/413 不转移，其余 HTTP 与网络错误都转移', () => {
  assert.equal(isFailoverable(new Error('AI 服务返回 400：bad request')), false)
  assert.equal(isFailoverable(new Error('AI 服务返回 402：quota exceeded')), false)
  assert.equal(isFailoverable(new Error('AI 服务返回 413：context too large')), false)
  assert.equal(isFailoverable(new Error('AI 服务返回 500：boom')), true)
  assert.equal(isFailoverable(new Error('AI 服务返回 401：unauthorized')), true)
  assert.equal(isFailoverable(new Error('AI 服务返回 429：rate limited')), true)
  assert.equal(isFailoverable(new Error('net::ERR_CONNECTION_REFUSED at http://x')), true)
  assert.equal(isFailoverable(new Error('AI 服务返回了空内容')), true)
})

test('故障转移判定：用户停止与流式已出增量绝不转移', () => {
  assert.equal(isFailoverable(new Error('net::ERR_CONNECTION_REFUSED'), { signal: aborted }), false)
  assert.equal(isFailoverable(new Error('AI 服务返回 500：boom'), undefined, true), false)
})

test('网络重试判定：408/429/5xx 与连接类错误重试', () => {
  assert.equal(isRetryableNetwork(new Error('AI 服务返回 429：rate limited')), true)
  assert.equal(isRetryableNetwork(new Error('AI 服务返回 408：request timeout')), true)
  assert.equal(isRetryableNetwork(new Error('AI 服务返回 500：boom')), true)
  assert.equal(isRetryableNetwork(new Error('AI 服务返回 502：bad gateway')), true)
  assert.equal(isRetryableNetwork(new Error('net::ERR_CONNECTION_REFUSED at http://x')), true)
  assert.equal(isRetryableNetwork(new Error('fetch failed')), true)
  assert.equal(isRetryableNetwork(new Error('socket hang up')), true)
})

test('网络重试判定：确定性 4xx、整体超时与空内容不重试', () => {
  assert.equal(isRetryableNetwork(new Error('AI 服务返回 400：bad request')), false)
  assert.equal(isRetryableNetwork(new Error('AI 服务返回 401：unauthorized')), false)
  assert.equal(isRetryableNetwork(new Error('AI 服务返回 404：model not found')), false)
  assert.equal(isRetryableNetwork(new Error('The operation was aborted due to timeout')), false)
  assert.equal(isRetryableNetwork(new Error('TimeoutError: signal timed out')), false)
  assert.equal(isRetryableNetwork(new Error('AI 服务返回了空内容')), false)
})

test('网络重试判定：用户停止与流式已出增量绝不重试', () => {
  assert.equal(isRetryableNetwork(new Error('net::ERR_CONNECTION_REFUSED'), { signal: aborted }), false)
  assert.equal(isRetryableNetwork(new Error('AI 服务返回 429：rate limited'), undefined, true), false)
})

test('sleepMs：停止信号提前返回，不等满时长', async () => {
  const ctrl = new AbortController()
  const t0 = Date.now()
  const waiting = sleepMs(5_000, ctrl.signal)
  setTimeout(() => ctrl.abort(), 30)
  await waiting
  assert.ok(Date.now() - t0 < 1_000)
})

test('sleepMs：无信号时等满时长（误差容忍）', async () => {
  const t0 = Date.now()
  await sleepMs(40)
  assert.ok(Date.now() - t0 >= 30)
})
