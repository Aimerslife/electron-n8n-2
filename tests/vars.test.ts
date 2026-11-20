/**
 * 「设置变量」节点（flow.vars）单测。
 *
 * 这个节点的价值是「让页面数据活过多跳」，所以测试重点不在 happy path，
 * 而在几个会静默出事的边界：
 *  1. 整值只有一个占位符时必须保留原始类型（多列提取的数组不能被字符串化）；
 *  2. 两套引用根同时可用：`{{run.x}}`（本节点最近的数据，端口 → 上游完整输出两级兜底）
 *     与 `{{input.x}}`（工作流入参，全局），否则「前序工作流数据 + 页面数据」共存就落空了；
 *  3. 变量名必须能用 `{{vars.xxx}}` 引到（带 -、$、数字开头都要在配置阶段拦下）；
 *  4. 引擎内部键（`__browserSessionId`）既不外泄也不被覆盖。
 *
 * 与其它引擎单测一样不碰 Electron / 数据库 / 真浏览器。
 */
import assert from 'node:assert/strict'
import os from 'node:os'
import type { RunContext } from '../src/main/engine/registry'
import { setVarsExecutor } from '../src/main/engine/executors/vars'
import type { WorkflowNode } from '../src/shared/types'

const results: Array<{ name: string; error?: string }> = []

async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn()
    results.push({ name })
  } catch (error) {
    results.push({ name, error: error instanceof Error ? error.message : String(error) })
  }
}

interface CtxOptions {
  inputs?: Record<string, unknown>
  inputFallbacks?: Record<string, unknown>
  runInput?: unknown
  vars?: Record<string, unknown>
}

function makeCtx(opts: CtxOptions = {}): { ctx: RunContext; logs: string[] } {
  const logs: string[] = []
  const ctx = {
    runId: 'run-vars-test',
    workflowId: null,
    projectId: null,
    vars: opts.vars ? { ...opts.vars } : {},
    inputs: opts.inputs ?? {},
    inputFallbacks: opts.inputFallbacks,
    runInput: opts.runInput ?? null,
    logger: (message: string, payload?: unknown) => {
      const level =
        payload && typeof payload === 'object' && 'level' in payload
          ? String((payload as { level?: unknown }).level)
          : 'info'
      logs.push(`${level}:${message}`)
    },
    signal: new AbortController().signal,
    waitIfPaused: async () => {},
    defaultTimeoutMs: 5000,
    workspaceDir: os.tmpdir(),
    downloadDir: os.tmpdir(),
    headless: true
  } as unknown as RunContext
  return { ctx, logs }
}

function makeNode(payload: string): WorkflowNode {
  return {
    id: 'node-vars',
    type: 'flow.vars',
    name: '设置变量',
    config: { payload },
    position: { x: 0, y: 0 }
  } as unknown as WorkflowNode
}

async function run(payload: string, opts: CtxOptions = {}) {
  const { ctx, logs } = makeCtx(opts)
  const output = (await setVarsExecutor.run(ctx, makeNode(payload))) as Record<string, unknown>
  return { ctx, logs, output }
}

/* ---------------- 行写法 ---------------- */

await test('行写法：{{input.x}} 取工作流入参，{{run.x}} 取本节点上游', async () => {
  const { ctx, output } = await run(
    '# 页面状态与订单号\norderNo={{input.orderNo}}\nnote=状态：{{run.value}}\n\n',
    { inputs: { input: { value: '待审批' } }, runInput: { orderNo: 'A001' } }
  )
  // 两个根各取各的：input = 工作流入参（全局），run = 本节点最近的数据
  assert.equal(ctx.vars.orderNo, 'A001')
  assert.equal(ctx.vars.note, '状态：待审批')
  assert.deepEqual((output.values as Record<string, unknown>).orderNo, 'A001')
})

await test('行写法：值里可以出现等号、引号、花括号以外的任意字符', async () => {
  const { ctx } = await run('expr=a=b\nquoted=他说"可以"\n', {})
  assert.equal(ctx.vars.expr, 'a=b')
  assert.equal(ctx.vars.quoted, '他说"可以"')
})

await test('行写法：空值与重复键', async () => {
  const { ctx } = await run('empty=\n', {})
  assert.equal(ctx.vars.empty, '')
  await assert.rejects(() => run('a=1\na=2\n', {}), /重复定义/)
})

/* ---------------- 类型保真 ---------------- */

await test('整值只有一个占位符时保留原始类型（数组不被字符串化）', async () => {
  const rows = [{ col: '待审批' }, { col: '已完成' }]
  const { ctx } = await run('rows={{run.value}}\n', {
    inputs: { input: { value: rows } }
  })
  assert.deepEqual(ctx.vars.rows, rows)
  assert.equal(typeof ctx.vars.rows, 'object')
})

await test('普通插值仍按字符串拼接', async () => {
  const { ctx } = await run('label=共{{run.count}}条\n', {
    inputs: { input: { count: 3 } }
  })
  assert.equal(ctx.vars.label, '共3条')
})

/* ---------------- 合并语义 ---------------- */

await test('合并：未提及的变量保留，同名键覆盖', async () => {
  const { ctx, output } = await run('dup={{run.value}}\nfresh=1\n', {
    vars: { keep: 'x', dup: 'old', __browserSessionId: 'sess-1' },
    inputs: { input: { value: 'new' } }
  })
  assert.equal(ctx.vars.keep, 'x')
  assert.equal(ctx.vars.dup, 'new')
  assert.equal(ctx.vars.fresh, '1')
  // 内部键既不外泄也不被覆盖
  assert.equal(ctx.vars.__browserSessionId, 'sess-1')
  assert.equal('__browserSessionId' in (output.vars as Record<string, unknown>), false)
})

await test('同一节点内可以引用前面刚写进变量表的值', async () => {
  // 先经一次运行写入，再在 payload 里用 {{vars.x}} 读回来（模板取值走 ctx.vars）
  const { ctx } = await run('copy={{vars.origin}}\n', { vars: { origin: 'from-vars' } })
  assert.equal(ctx.vars.copy, 'from-vars')
})

/* ---------------- JSON 写法 ---------------- */

await test('JSON 写法：嵌套对象与数组递归替换，数字保持数字', async () => {
  const { ctx } = await run(
    '{"row":{"status":"{{run.value}}","n":3},"tags":["a","{{run.value}}"],"ok":true}',
    { inputs: { input: { value: '通过' } } }
  )
  assert.deepEqual(ctx.vars.row, { status: '通过', n: 3 })
  assert.deepEqual(ctx.vars.tags, ['a', '通过'])
  assert.equal(ctx.vars.ok, true)
})

await test('JSON 写法：非法 JSON / 非对象都给出可读错误', async () => {
  await assert.rejects(() => run('{"a":1,}', {}), /不是合法 JSON/)
  await assert.rejects(() => run('[1,2]', {}), /必须是一个对象/)
})

/* ---------------- 变量名校验 ---------------- */

await test('变量名校验：数字开头 / 带横线 / $ / __ 前缀都拒绝', async () => {
  await assert.rejects(() => run('1abc=1\n', {}), /不合法/)
  await assert.rejects(() => run('order-no=1\n', {}), /不合法/)
  await assert.rejects(() => run('price$=1\n', {}), /不合法/)
  await assert.rejects(() => run('__secret=1\n', {}), /保留前缀/)
})

await test('行写法：缺等号报出行号', async () => {
  await assert.rejects(() => run('a=1\nbroken\n', {}), /第 2 行/)
})

/* ---------------- 未解析引用 ---------------- */

await test('引用取不到时按原文保留并告警（便于排查）', async () => {
  const { ctx, logs } = await run('missing={{input.nope}}\n', {})
  assert.equal(ctx.vars.missing, '{{input.nope}}')
  assert.ok(
    logs.some((line) => line.startsWith('warn:') && line.includes('input.nope')),
    `应输出 warn 日志，实际：${logs.join(' | ')}`
  )
})

/* ---------------- 空内容 ---------------- */

await test('空内容：执行报错，validate 也给提示', async () => {
  await assert.rejects(() => run('   \n  ', {}), /不能为空/)
  assert.ok(setVarsExecutor.validate!(makeNode('  ')).length > 0)
  assert.deepEqual(setVarsExecutor.validate!(makeNode('a=1')), [])
})

/* ---------------- 汇总 ---------------- */

const failed = results.filter((item) => item.error)
for (const item of results) {
  console.log(`${item.error ? '✗' : '✓'} ${item.name}${item.error ? `\n    ${item.error}` : ''}`)
}
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
if (failed.length) process.exit(1)