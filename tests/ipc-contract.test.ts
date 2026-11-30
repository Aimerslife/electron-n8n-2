/**
 * IPC 契约层单测：zod schema 的「字段保留」与 handle 分发。
 *
 * 背景：schemas.ts 多处注释记录过「新增字段漏声明 → zod 默认剥键 → 功能静默失效」
 * （inputFallback / pins / projectId / attachments），而测试基建此前把这些全部 stub 掉，
 * 零覆盖。这里直接对 schema.parse 断言关键字段原样保留，并用 electron stub 的
 * ipcMain mock 验证 handle 的校验 / 异常折叠 / 重复注册拦截。
 */
import assert from 'node:assert/strict'
import { ipcMain } from 'electron'
import { z } from 'zod'
import { handle } from '../src/main/ipc/handle'
import { CH } from '../src/shared/channels'
import {
  zAiGenerateWorkflow,
  zKeyPayload,
  zPathPayload,
  zStartRun,
  zUrlPayload
} from '../src/shared/schemas'
import { isSafeExternalUrl, redactCacheOutput } from '../src/shared/http-config'
import { publicSettings } from '../src/main/services/config.service'

/* ---------- zod 字段保留（剥键回归） ---------- */

{
  const parsed = zStartRun.parse({
    workflowId: 'wf_1',
    input: { a: 1 },
    inputFallback: { b: 2 },
    pins: [{ nodeKey: 'n1', runId: 'run_1' }],
    headless: true
  })
  assert.deepEqual(parsed.inputFallback, { b: 2 }, 'inputFallback 不能被 zod 剥掉')
  assert.deepEqual(parsed.pins, [{ nodeKey: 'n1', runId: 'run_1' }], 'pins 不能被 zod 剥掉')
  assert.equal(parsed.headless, true, 'headless 透传')
}

{
  const parsed = zAiGenerateWorkflow.parse({
    requestId: 'req_12345678',
    projectId: 'proj_1',
    history: [{ role: 'user', content: '帮我搭个流程' }],
    currentGraph: { nodes: [], edges: [] }
  })
  assert.equal(parsed.projectId, 'proj_1', '关联项目 id 不能被 zod 剥掉（聚焦知识注入依赖它）')
}

{
  const parsed = zAiGenerateWorkflow.parse({
    history: [
      {
        role: 'user',
        content: '带附件',
        attachments: [{ name: 'a.png', kind: 'image', dataUrl: 'data:image/png;base64,AA' }]
      }
    ]
  })
  const first = parsed.history[0]
  assert.ok(first && 'attachments' in first && Array.isArray(first.attachments), 'attachments 不能被 zod 剥掉')
}

/* ---------- 外链协议白名单 ---------- */

{
  const cases: Array<[string, boolean]> = [
    ['https://example.com/a', true],
    ['http://example.com', true],
    ['file:///C:/Windows/win.ini', false],
    ['javascript:alert(1)', false],
    ['smb://host/share', false],
    ['not a url', false]
  ]
  for (const [url, expected] of cases) {
    assert.equal(isSafeExternalUrl(url), expected, `协议判定 ${url}`)
  }
}

/* ---------- handle 分发契约 ---------- */

{
  const channel = CH.app.info
  const handler = (payload: { url: string }) => {
    if (payload.url.startsWith('ftp:')) throw new Error('只允许 http(s)')
    return { echoed: payload }
  }
  handle(channel, handler as never, zUrlPayload)

  const invoke = ipcMain.handlers.get(channel) as (event: unknown, raw: unknown) => Promise<unknown>
  assert.ok(invoke, 'handle 必须把 handler 注册到 ipcMain')

  const ok = (await invoke({}, { url: 'https://example.com' })) as { ok: boolean; data: unknown }
  assert.deepEqual(ok, { ok: true, data: { echoed: { url: 'https://example.com' } } }, '合法入参 → ok:true + data')

  const bad = (await invoke({}, { url: 123 })) as { ok: boolean; error: string }
  assert.equal(bad.ok, false, 'schema 校验失败 → ok:false')
  assert.ok(bad.error.includes('url'), '错误信息带上出错字段')

  const thrown = (await invoke({}, { url: 'ftp://x' })) as { ok: boolean; error: string }
  assert.equal(thrown.ok, false, 'handler 抛错 → ok:false')
  assert.ok(thrown.error.includes('只允许'), '错误 message 原样回传（不外泄堆栈）')
}

{
  // 上面的 handler 已抛错路径覆盖；这里只断言「重复注册」前置拦截，不依赖具体通道
  assert.throws(() => handle(CH.app.info, (() => null) as never, zPathPayload), /重复注册/)
}

/* ---------- 缓存脱敏 ---------- */

{
  const original = {
    status: 200,
    body: { orderId: 'A1' },
    headers: { 'set-cookie': 'token=secret', authorization: 'Bearer x' },
    cookies: [{ name: 'session', value: 'secret' }]
  }
  const redacted = redactCacheOutput(original) as Record<string, unknown>
  assert.deepEqual(redacted.body, { orderId: 'A1' }, '业务数据原样保留')
  assert.deepEqual(redacted.cookies, [], 'Cookie 值被剥掉')
  assert.ok(JSON.stringify(redacted.headers).includes('已脱敏'), '响应头被脱敏')
  assert.ok(JSON.stringify(original.headers).includes('secret'), '不 mutate 入参')
  assert.equal(redactCacheOutput('text'), 'text', '非对象原样返回')
}

{
  assert.ok(zKeyPayload.safeParse({ key: 'abc' }).success, 'zKeyPayload 合法 key')
  assert.equal(zKeyPayload.safeParse({ key: ['a', 'b'] }).success, false, '数组 key 被 zod 拒绝')
}

/* ---------- 设置广播脱敏 ---------- */

{
  const full = {
    theme: 'light',
    ai: { apiKeyEnc: 'SECRET', apiKeyEncByModel: { m1: 'SECRET2' } },
    mcp: { enabled: true, token: 'MCP_TOKEN' }
  }
  const safe = publicSettings(full as never) as Record<string, Record<string, unknown>>
  assert.equal(safe.mcp.token, '', '广播不带 MCP 令牌')
  assert.equal(safe.ai.apiKeyEnc, '', '广播不带密钥密文')
  assert.deepEqual(safe.ai.apiKeyEncByModel, {}, '广播不带按模型密钥')
  assert.equal(full.mcp.token, 'MCP_TOKEN', '不 mutate 原设置')
}

/* ---------- 通道常量存在性 ---------- */

assert.equal(typeof CH.app.openExternal, 'string', '外链通道常量存在')
assert.ok(z.object({ url: z.string() }).safeParse({ url: 'x' }).success, 'zod 依赖可用')

console.log('ipc-contract.test: all assertions passed')
