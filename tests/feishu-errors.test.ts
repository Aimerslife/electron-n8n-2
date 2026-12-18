/**
 * 飞书错误翻译单测：权限类错误必须给出可操作指引。
 *
 * 真实故障：报告选了 HTML 推送，飞书却收到 markdown 卡片 —— 根因是
 * im/v1/files 上传返回 HTTP 400 + code=99991672（缺少 im:resource:upload），
 * 旧实现把整段 JSON 截断塞进提示，用户看不出该怎么修。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { describeHttpFailure, friendlyFeishuError } from '../src/main/services/feishu-errors'

test('99991672：缺少上传素材权限 → 指向 im:resource:upload 与发布版本', () => {
  const text = friendlyFeishuError(99991672, 'Access denied.')
  assert.match(text, /im:resource:upload/)
  assert.match(text, /权限/)
  assert.doesNotMatch(text, /Access denied/)
})

test('HTTP 400 + JSON body：解析 code 翻译，不再透传整段 JSON', () => {
  const body = JSON.stringify({
    code: 99991672,
    msg: 'Access denied. One of the following scopes is required: [im:resource:upload, im:resource]'
  })
  const text = describeHttpFailure(400, body)
  assert.match(text, /飞书错误 code=99991672/)
  assert.match(text, /im:resource:upload/)
  assert.doesNotMatch(text, /[{}]/)
})

test('HTTP 4xx 非 JSON 响应：退回状态码 + 响应片段', () => {
  const text = describeHttpFailure(502, '<html>bad gateway</html>')
  assert.match(text, /HTTP 502/)
  assert.match(text, /bad gateway/)
})

test('其它常见错误码仍按原语义翻译', () => {
  assert.match(friendlyFeishuError(230013, 'user not in scope'), /可用范围/)
  assert.match(friendlyFeishuError(99991663, 'token invalid'), /访问令牌已失效/)
  assert.match(friendlyFeishuError(99991400, 'too many'), /请求过于频繁/)
  // 未知码原样带上飞书 msg（截断到 200 字符）
  assert.equal(friendlyFeishuError(123, 'weird'), 'weird')
})
