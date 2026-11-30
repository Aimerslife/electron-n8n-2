/**
 * P1-1 滚动摘要单测：
 *  1) ai-chat 的窗口切分纯函数（splitOverflow / turnToProtocolTurn / HISTORY_WINDOW）
 *  2) summarizeHistory 的消息组装与三级护栏（单轮 3k / 整体 80k / 输出 3k 截断）
 *  3) generateWorkflowFromChat 的 digest 注入位置（system 后、history 前）
 * ai.service / dao / electron 均走 build-tests.mjs 的内存 stub，
 * 直答分支（{"reply": ...}）让生成主流程单请求短路，聚焦消息组装断言。
 */
import assert from 'node:assert/strict'
import { generateWorkflowFromChat, summarizeHistory } from '../src/main/services/ai-workflow.service'
import { HISTORY_WINDOW, splitOverflow, turnToProtocolTurn } from '../src/renderer/src/lib/ai-chat'
import type { AiWorkflowTurn } from '../src/shared/api'

/* ---------- mock：捕获 (messages, opts) 并按用例切换应答 ---------- */

type ChatCall = { messages: Array<{ role: string; content: string }>; opts: Record<string, unknown> }
const calls: ChatCall[] = []
let responder: () => { content: string; usage?: unknown } = () => ({ content: '{"reply":"好的"}' })

const g = globalThis as unknown as {
  __flowpilotAiChatMock?: unknown
  __flowpilotAiConfigured?: unknown
}
g.__flowpilotAiChatMock = async (messages: unknown, opts: unknown) => {
  calls.push({
    messages: messages as ChatCall['messages'],
    opts: (opts ?? {}) as Record<string, unknown>
  })
  return responder()
}

function reset(clearConfigured = true): void {
  calls.length = 0
  responder = () => ({ content: '{"reply":"好的"}' })
  if (clearConfigured) delete g.__flowpilotAiConfigured
}

const turn = (role: 'user' | 'assistant', content: string, failed = false) => ({ role, content, failed })

/* ---------- A. 窗口切分纯函数 ---------- */

// A1 窗口数契约：协议 history 上限 30，留 1 条余量给注入消息
assert.equal(HISTORY_WINDOW, 29, 'A1')

// A2 少于窗口：全部进 recent
{
  const { overflow, recent } = splitOverflow([turn('user', 'm1'), turn('assistant', 'm2')])
  assert.equal(overflow.length, 0, 'A2 overflow')
  assert.equal(recent.length, 2, 'A2 recent')
}

// A3 超窗口：最早合格轮进 overflow（最早在前），recent 恰好窗口数
{
  const turns = Array.from({ length: 32 }, (_, i) => turn('user', `t${i}`))
  const { overflow, recent } = splitOverflow(turns)
  assert.equal(overflow.length, 3, 'A3 overflow')
  assert.equal(overflow[0].content, 't0', 'A3 overflow 最早在前')
  assert.equal(overflow[2].content, 't2', 'A3 overflow 连续')
  assert.equal(recent.length, 29, 'A3 recent 窗口数')
  assert.equal(recent[0].content, 't3', 'A3 recent 起点')
  assert.equal(recent[28].content, 't31', 'A3 recent 终点')
}

// A4 失败轮不进任何一侧
{
  const turns = [
    ...Array.from({ length: 30 }, (_, i) => turn('user', `ok${i}`)),
    turn('assistant', '出错了', true),
    turn('user', '再试失败', true)
  ]
  const { overflow, recent } = splitOverflow(turns)
  assert.equal(overflow.length, 1, 'A4 overflow 排除失败轮')
  assert.equal(overflow[0].content, 'ok0', 'A4')
  assert.equal(recent.length, 29, 'A4 recent 窗口数')
  const all = [...overflow, ...recent]
  assert.equal(all.some((t) => t.failed), false, 'A4 失败轮不进任何侧')
}

// A5 空数组
{
  const { overflow, recent } = splitOverflow([])
  assert.equal(overflow.length, 0, 'A5')
  assert.equal(recent.length, 0, 'A5')
}

/* ---------- B. 轮次转协议轮次 ---------- */

// B1 user 轮原样
{
  const p = turnToProtocolTurn(turn('user', '你好'))
  assert.deepEqual(p, { role: 'user', content: '你好' }, 'B1')
}

// B2 assistant 无 result：保留文本
{
  const p = turnToProtocolTurn(turn('assistant', '已生成'))
  assert.equal(p.content, '已生成', 'B2')
}

// B3 assistant result：序列化回紧凑 JSON（含结构字段，不含 reply）
{
  const p = turnToProtocolTurn({
    role: 'assistant',
    content: '',
    result: {
      name: '测试流',
      type: 'script',
      summary: '摘要',
      graph: { nodes: [], edges: [] }
    }
  })
  const parsed = JSON.parse(p.content) as { name?: string; type?: string; nodes?: unknown[] }
  assert.equal(parsed.name, '测试流', 'B3 name')
  assert.equal(parsed.type, 'script', 'B3 type')
  assert.deepEqual(parsed.nodes, [], 'B3 nodes')
}

// B4 直答 result.reply：历史只保留回答文本
{
  const p = turnToProtocolTurn({
    role: 'assistant',
    content: '',
    result: { name: '', type: 'script', summary: '', graph: { nodes: [], edges: [] }, reply: '这是直答' }
  })
  assert.equal(p.content, '这是直答', 'B4')
}

// B5 超长截断 15000
{
  const long = '长'.repeat(20_000)
  const p = turnToProtocolTurn(turn('user', long))
  assert.equal(p.content.length, 15_000, 'B5')
}

/* ---------- C. summarizeHistory ---------- */

// C1 消息组装：system 首位（摘要器指令），user body 含基数与旧对话行；参数固定
{
  reset()
  responder = () => ({ content: '要点清单摘要' })
  const digest = await summarizeHistory({
    turns: [turn('user', '建一个亚马逊上传流程'), turn('assistant', '已创建 abc 流')] as AiWorkflowTurn[],
    previousDigest: '更早的目标：数据同步'
  })
  assert.equal(calls.length, 1, 'C1 单次请求')
  const [sys, user] = calls[0].messages
  assert.equal(sys.role, 'system', 'C1 system 首位')
  assert.ok(sys.content.includes('会话摘要器'), 'C1 摘要指令')
  assert.equal(user.role, 'user', 'C1 user 次位')
  assert.ok(user.content.includes('【上一份摘要】'), 'C1 基数段')
  assert.ok(user.content.includes('更早的目标：数据同步'), 'C1 基数内容')
  assert.ok(user.content.includes('【旧对话（最早在前）】'), 'C1 旧对话段')
  assert.ok(user.content.includes('用户：建一个亚马逊上传流程'), 'C1 用户行')
  assert.ok(user.content.includes('助手：已创建 abc 流'), 'C1 助手行')
  assert.ok(user.content.includes('请输出更新后的摘要'), 'C1 尾部指令')
  assert.equal(calls[0].opts.temperature, 0.2, 'C1 temperature')
  assert.equal(calls[0].opts.timeoutMs, 300_000, 'C1 timeout')
  assert.equal(digest, '要点清单摘要', 'C1 返回 mock 文本')
}

// C2 model 透传（trim 生效）/ 缺省不透传
{
  reset()
  await summarizeHistory({ turns: [turn('user', 'x')], model: ' mock-m ' })
  assert.equal(calls[0].opts.model, 'mock-m', 'C2 透传')
  reset()
  await summarizeHistory({ turns: [turn('user', 'x')] })
  assert.equal(calls[0].opts.model, undefined, 'C2 缺省')
}

// C3 previousDigest 空白：不出现基数段
{
  reset()
  await summarizeHistory({ turns: [turn('user', 'x')] })
  const body = calls[0].messages[1].content
  assert.ok(!body.includes('【上一份摘要】'), 'C3 无基数段')
  reset()
  await summarizeHistory({ turns: [turn('user', 'x')], previousDigest: '   ' })
  assert.ok(!calls[0].messages[1].content.includes('【上一份摘要】'), 'C3 空白等同缺省')
}

// C4 单轮预截 3000（长工作流 JSON 先截，结构事实在其后轮次沉淀）
{
  reset()
  const long = 'A'.repeat(3000) + 'TURN_TAIL_MARKER'
  await summarizeHistory({ turns: [turn('user', long)] })
  const body = calls[0].messages[1].content
  assert.ok(body.includes('A'.repeat(3000)), 'C4 保留 3000')
  assert.ok(!body.includes('TURN_TAIL_MARKER'), 'C4 超出部分截掉')
}

// C5 输出护栏：trim + 3000 硬截断
{
  reset()
  responder = () => ({ content: '  ' + 'S'.repeat(5000) + '  ' })
  const digest = await summarizeHistory({ turns: [turn('user', 'x')] })
  assert.equal(digest, 'S'.repeat(3000), 'C5')
}

// C6 整体输入护栏 80k：从尾部保留（近端轮次优先完整）
{
  reset()
  const turns = Array.from({ length: 40 }, (_, i) => ({
    role: 'user' as const,
    content:
      `轮次${i} ` +
      (i === 0 ? 'HEADMARKER' : '') +
      'x'.repeat(2400) +
      (i === 39 ? ' TAILMARKER' : '')
  }))
  await summarizeHistory({ turns: turns as AiWorkflowTurn[] })
  const body = calls[0].messages[1].content as string
  assert.ok(body.length <= 80_000, `C6 整体截断（实际 ${body.length}）`)
  assert.ok(body.includes('TAILMARKER'), 'C6 近端保留')
  assert.ok(!body.includes('HEADMARKER'), 'C6 远端丢弃')
}

// C7 aiConfigured=false：拒绝且不发请求
{
  reset(false)
  g.__flowpilotAiConfigured = () => false
  await assert.rejects(
    summarizeHistory({ turns: [turn('user', 'x')] }),
    /尚未配置 AI 服务/,
    'C7'
  )
  assert.equal(calls.length, 0, 'C7 不发请求')
  delete g.__flowpilotAiConfigured
}

/* ---------- D. generateWorkflowFromChat 的 digest 注入 ---------- */

// D1 有 digest：插在 system 后、history 前
{
  reset()
  const reply = await generateWorkflowFromChat({
    prompt: '再加一个节点',
    history: [turn('user', '上一轮：建了个脚本流')] as AiWorkflowTurn[],
    digest: '早期目标：亚马逊图片批量上传'
  })
  assert.equal(reply.result.reply, '好的', 'D1 直答返回')
  assert.equal(calls.length, 1, 'D1 单请求')
  const msgs = calls[0].messages
  assert.equal(msgs[0].role, 'system', 'D1 system 首位')
  const digestIdx = msgs.findIndex((m) => m.content.includes('【历史摘要】'))
  const historyIdx = msgs.findIndex((m) => m.content === '上一轮：建了个脚本流')
  assert.equal(historyIdx, 1, 'D1 history 紧跟 system（前缀缓存稳定）')
  assert.equal(digestIdx, 2, 'D1 digest 在 history 之后（摘要变化不击穿历史缓存）')
  const digestMsg = msgs[digestIdx]
  assert.ok(digestMsg.content.includes('早期目标：亚马逊图片批量上传'), 'D1 digest 内容')
  assert.ok(digestMsg.content.includes('早期对话已压缩'), 'D1 digest 说明')
}

// D2 无 digest：不出现注入消息
{
  reset()
  await generateWorkflowFromChat({ prompt: '建流程', history: [] })
  assert.equal(calls.length, 1, 'D2')
  assert.equal(calls[0].messages.some((m) => m.content.includes('【历史摘要】')), false, 'D2 无注入')
}

// D3 digest 为空白：等同缺省
{
  reset()
  await generateWorkflowFromChat({ prompt: '建流程', history: [], digest: '   ' })
  assert.equal(calls[0].messages.some((m) => m.content.includes('【历史摘要】')), false, 'D3')
}

// D4 多轮历史 + digest：相对顺序恒为 system → history… → digest（历史段在前保住前缀缓存）
{
  reset()
  await generateWorkflowFromChat({
    prompt: '继续调整',
    history: [turn('user', '第一轮'), turn('assistant', '第一轮回复'), turn('user', '第二轮')] as AiWorkflowTurn[],
    digest: '旧上下文摘要'
  })
  const msgs = calls[0].messages
  assert.equal(msgs[0].role, 'system', 'D4')
  assert.equal(msgs[1].content, '第一轮', 'D4 history 起点')
  assert.equal(msgs[3].content, '第二轮', 'D4 history 终点')
  assert.ok(msgs[4].content.includes('【历史摘要】'), 'D4 digest 在历史之后')
}

reset()
console.log('PASS ai-digest 21 用例（A5 + B5 + C7 + D4）')
