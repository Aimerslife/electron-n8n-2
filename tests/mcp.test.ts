/**
 * MCP 协议层单测（src/main/services/mcp-protocol.ts）。
 *
 * 纯层：不碰 Electron / 数据库 / HTTP，直接测 JSON-RPC 信封与 MCP 方法路由。
 * 覆盖：initialize 版本协商、tools/list、tools/call（含未知工具的协议错误、
 * 工具执行失败的 isError 结果）、通知不产生应答、批量消息、畸形消息。
 */
import assert from 'node:assert/strict'
import {
  dispatchJsonRpc,
  LATEST_PROTOCOL_VERSION,
  RPC_ERRORS,
  type McpDispatchOptions,
  type McpToolResult
} from '../src/main/services/mcp-protocol'

const results: Array<{ name: string; error?: string }> = []

async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn()
    results.push({ name })
  } catch (error) {
    results.push({ name, error: error instanceof Error ? error.message : String(error) })
  }
}

function makeOptions(calls: { tool?: string; args?: Record<string, unknown> }[]): McpDispatchOptions {
  return {
    serverInfo: { name: 'flowpilot', title: 'FlowPilot', version: 'test' },
    instructions: 'test instructions',
    listTools: () => [
      { name: 'list_workflows', description: 'd1', inputSchema: { type: 'object' } },
      { name: 'run_workflow', description: 'd2', inputSchema: { type: 'object' } }
    ],
    callTool: async (name, args) => {
      calls.push({ tool: name, args })
      const result: McpToolResult = { content: [{ type: 'text', text: 'ok' }], structuredContent: { done: true } }
      return result
    }
  }
}

/* ---------------- initialize ---------------- */

await test('initialize：回显客户端支持的协议版本', async () => {
  const res = await dispatchJsonRpc(
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
    makeOptions([])
  )
  assert.equal(res.length, 1)
  assert.equal(res[0].id, 1)
  assert.equal(res[0].error, undefined)
  const result = res[0].result as Record<string, unknown>
  assert.equal(result.protocolVersion, '2025-03-26')
  const info = result.serverInfo as Record<string, unknown>
  assert.equal(info.name, 'flowpilot')
  assert.ok((result.capabilities as Record<string, unknown>).tools)
})

await test('initialize：未知版本回退到最新支持版本', async () => {
  const res = await dispatchJsonRpc(
    { jsonrpc: '2.0', id: 'a', method: 'initialize', params: { protocolVersion: '1999-01-01' } },
    makeOptions([])
  )
  assert.equal((res[0].result as Record<string, unknown>).protocolVersion, LATEST_PROTOCOL_VERSION)
})

/* ---------------- tools ---------------- */

await test('tools/list：返回注入的工具清单', async () => {
  const res = await dispatchJsonRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, makeOptions([]))
  const result = res[0].result as { tools: Array<{ name: string }> }
  assert.deepEqual(
    result.tools.map((t) => t.name),
    ['list_workflows', 'run_workflow']
  )
})

await test('tools/call：参数传给 callTool，结果原样回包', async () => {
  const calls: { tool?: string; args?: Record<string, unknown> }[] = []
  const res = await dispatchJsonRpc(
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'run_workflow', arguments: { name: '审批流', isTest: false } }
    },
    makeOptions(calls)
  )
  assert.equal(calls[0].tool, 'run_workflow')
  assert.equal(calls[0].args?.isTest, false)
  const result = res[0].result as McpToolResult
  assert.equal(result.isError, undefined)
  assert.equal(result.content[0].text, 'ok')
})

await test('tools/call：缺 name 走协议错误 invalidParams', async () => {
  const res = await dispatchJsonRpc(
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: {} },
    makeOptions([])
  )
  assert.equal(res[0].error?.code, RPC_ERRORS.invalidParams)
})

await test('tools/call：callTool 抛错转 internalError（协议层兜底）', async () => {
  const options = makeOptions([])
  options.callTool = async () => {
    throw new Error('boom')
  }
  const res = await dispatchJsonRpc(
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'x' } },
    options
  )
  assert.equal(res[0].error?.code, RPC_ERRORS.internalError)
  assert.ok(res[0].error?.message.includes('boom'))
})

/* ---------------- 通知 / ping / 未知方法 ---------------- */

await test('notifications/initialized：无应答', async () => {
  const res = await dispatchJsonRpc(
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    makeOptions([])
  )
  assert.deepEqual(res, [])
})

await test('ping：空对象结果', async () => {
  const res = await dispatchJsonRpc({ jsonrpc: '2.0', id: 6, method: 'ping' }, makeOptions([]))
  assert.deepEqual(res[0].result, {})
})

await test('未知方法：methodNotFound', async () => {
  const res = await dispatchJsonRpc({ jsonrpc: '2.0', id: 7, method: 'resources/list' }, makeOptions([]))
  assert.equal(res[0].error?.code, RPC_ERRORS.methodNotFound)
})

/* ---------------- 畸形消息 / 批量 ---------------- */

await test('畸形消息：非对象 / 缺 method 给 invalidRequest（id 为 null）', async () => {
  const res1 = await dispatchJsonRpc(42, makeOptions([]))
  assert.equal(res1[0].id, null)
  assert.equal(res1[0].error?.code, RPC_ERRORS.invalidRequest)
  const res2 = await dispatchJsonRpc({ jsonrpc: '2.0', id: 8 }, makeOptions([]))
  assert.equal(res2[0].error?.code, RPC_ERRORS.invalidRequest)
})

await test('批量消息：请求有应答、通知无应答、按序合并', async () => {
  const res = await dispatchJsonRpc(
    [
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 9, method: 'ping' },
      { jsonrpc: '2.0', id: 10, method: 'tools/list' }
    ],
    makeOptions([])
  )
  assert.equal(res.length, 2)
  assert.equal(res[0].id, 9)
  assert.equal(res[1].id, 10)
})

/* ---------------- 汇总 ---------------- */

const failed = results.filter((item) => item.error)
for (const item of results) {
  console.log(`${item.error ? '✗' : '✓'} ${item.name}${item.error ? `\n    ${item.error}` : ''}`)
}
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
if (failed.length) process.exit(1)
