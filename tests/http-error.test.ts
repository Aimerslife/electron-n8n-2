/**
 * HTTP 失败信息单测：错误文本会进运行日志、运行记录和 AI 诊断上下文，
 * 不能只有「HTTP 405（空响应体）」这种既无地址也无下一步线索的文案。
 */
import assert from 'node:assert/strict'
import { httpFailureMessage } from '../src/shared/http-config'

const API_URL = 'https://api.mingdao.com/open/worksheet/getWorksheetInfo'

{
  const msg = httpFailureMessage({
    status: 405,
    method: 'POST',
    url: API_URL,
    responseText: '{"error_msg":"worksheetId不存在","error_code":430022,"success":false}'
  })
  assert.ok(msg.startsWith(`HTTP 405 POST ${API_URL}`), '带状态码、方法与完整 URL')
  assert.ok(msg.includes('worksheetId不存在'), '带服务端真实响应摘要')
  assert.ok(msg.includes('库内同类成功工作流'), '带比对提示，指向库内同类成功流程')
}

{
  const msg = httpFailureMessage({ status: 405, method: 'POST', url: API_URL, responseText: '' })
  assert.ok(msg.includes('（空响应体）'), '空响应体明确标记')
  assert.ok(msg.includes('POST') && msg.includes(API_URL), '空体也带方法与地址')
}

{
  const msg = httpFailureMessage({
    status: 500,
    method: 'GET',
    url: API_URL,
    responseText: 'x'.repeat(700)
  })
  assert.ok(msg.includes('x'.repeat(500) + '…'), '响应摘要截断到 500 字符并留省略号')
  assert.equal(msg.includes('x'.repeat(501)), false, '超出部分不进错误信息')
}

{
  const msg = httpFailureMessage({
    status: 404,
    method: 'GET',
    url: API_URL,
    responseText: '{"a":1}\n{"b":2}',
    savedFilePath: 'downloads/error.bin'
  })
  assert.ok(msg.includes('响应已保存到 downloads/error.bin'), '落盘场景给出文件路径')
  assert.equal(msg.includes('{"a":1}'), false, '落盘场景不重复贴响应体')
}

{
  const msg = httpFailureMessage({
    status: 400,
    method: 'POST',
    url: API_URL,
    responseText: 'line1\n  line2\tline3'
  })
  assert.equal(msg.includes('\n'), false, '响应摘要压成单行，不撑破日志与错误卡')
  assert.ok(msg.includes('line1 line2 line3'), '空白归一后仍保留内容')
}

console.log('http-error.test: all assertions passed')
