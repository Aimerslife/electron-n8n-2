/**
 * AI 聊天多模态（附件 → chat/completions 消息）单测：
 *  - turnToChatMessage 的组装路径：纯文本 / 文本附件 / 图片附件 / 混合 / 图片被剥（持久化降级）
 *  - zod 附件 schema 的边界：数量上限、体积上限、字段校验
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { turnToChatMessage } from '../src/main/services/ai-vision'
import { zAiChatAttachment, zAiWorkflowTurn } from '../src/shared/schemas'

const PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg=='

test('无附件：content 保持 string 原文（兼容非多模态端点）', () => {
  const message = turnToChatMessage({ role: 'user', content: '帮我建一个抓取流程' })
  assert.equal(message.role, 'user')
  assert.equal(message.content, '帮我建一个抓取流程')
})

test('文本附件：文件全文拼进文本段并标注附件名', () => {
  const message = turnToChatMessage({
    role: 'user',
    content: '按这个表头建流程',
    attachments: [{ name: 'orders.csv', kind: 'text', text: 'orderNo,status\nA1,待审批' }]
  })
  assert.equal(typeof message.content, 'string')
  const text = message.content as string
  assert.ok(text.includes('按这个表头建流程'))
  assert.ok(text.includes('【附件文件：orders.csv】'))
  assert.ok(text.includes('orderNo,status\nA1,待审批'))
})

test('图片附件：升级为 vision parts（text + image_url/data URL）', () => {
  const message = turnToChatMessage({
    role: 'user',
    content: '照着这张截图建流程',
    attachments: [{ name: 'shot.png', kind: 'image', dataUrl: PNG_DATA_URL }]
  })
  const parts = message.content as Array<{ type: string; [k: string]: unknown }>
  assert.ok(Array.isArray(parts))
  assert.equal(parts.length, 2)
  assert.equal(parts[0].type, 'text')
  assert.equal((parts[0] as { text: string }).text, '照着这张截图建流程')
  assert.equal(parts[1].type, 'image_url')
  assert.deepEqual((parts[1] as { image_url: { url: string } }).image_url, { url: PNG_DATA_URL })
})

test('混合附件（两图一文）：1 个 text part + 2 个 image part', () => {
  const message = turnToChatMessage({
    role: 'user',
    content: '参考截图和数据',
    attachments: [
      { name: 'a.png', kind: 'image', dataUrl: PNG_DATA_URL },
      { name: 'b.txt', kind: 'text', text: 'hello' },
      { name: 'b.png', kind: 'image', dataUrl: 'data:image/jpeg;base64,BBBB' }
    ]
  })
  const parts = message.content as Array<{ type: string; [k: string]: unknown }>
  assert.equal(parts.length, 3)
  assert.equal(parts.filter((p) => p.type === 'image_url').length, 2)
  const text = (parts[0] as { text: string }).text
  assert.ok(text.includes('【附件文件：b.txt】'))
  assert.ok(text.includes('hello'))
})

test('图片被持久化剥掉 dataUrl：降级纯文本，不产生空 parts', () => {
  const message = turnToChatMessage({
    role: 'user',
    content: '[图片: shot.png]',
    attachments: [{ name: 'shot.png', kind: 'image' }]
  })
  assert.equal(message.content, '[图片: shot.png]')
})

test('zod：合法附件轮次通过', () => {
  const parsed = zAiWorkflowTurn.safeParse({
    role: 'user',
    content: '看图',
    attachments: [{ name: 'shot.png', kind: 'image', dataUrl: PNG_DATA_URL }]
  })
  assert.ok(parsed.success)
  assert.ok(zAiChatAttachment.safeParse({ name: 'a.txt', kind: 'text', text: 'x' }).success)
})

test('zod：附件数量上限 6', () => {
  const seven = {
    role: 'user',
    content: '太多附件',
    attachments: Array.from({ length: 7 }, (_, i) => ({ name: `f${i}.txt`, kind: 'text', text: 'x' }))
  }
  assert.ok(!zAiWorkflowTurn.safeParse(seven).success)
  const six = { ...seven, attachments: seven.attachments.slice(0, 6) }
  assert.ok(zAiWorkflowTurn.safeParse(six).success)
})

test('zod：dataUrl 超 8M 字符拒绝、kind 非法拒绝', () => {
  assert.ok(!zAiChatAttachment.safeParse({ name: 'big.png', kind: 'image', dataUrl: 'x'.repeat(8_000_001) }).success)
  assert.ok(!zAiChatAttachment.safeParse({ name: 'a.bin', kind: 'binary', dataUrl: PNG_DATA_URL }).success)
  assert.ok(!zAiChatAttachment.safeParse({ name: '', kind: 'image', dataUrl: PNG_DATA_URL }).success)
})
