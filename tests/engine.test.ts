/**
 * 引擎层单测（第 9 章：引擎层覆盖率欠账补齐）。
 *
 * 覆盖两块「改错就会静默出事」的纯逻辑：
 *  1. JS 沙盒（子进程模式）：返回值归一化、宿主对象隔离、语法错误、
 *     同步/异步超时、console 回传、堆内存超限 —— 全走真实子进程；
 *  2. CSV 解析：引号转义、CRLF、无表头、分隔符探测。
 * 与 smoke.test.ts 一样不碰 Electron / 数据库 / 浏览器。
 * 沙盒测试串行执行（每个都要 spawn 子进程，并发会互相拖慢）。
 */
import assert from 'node:assert/strict'
import { runInSandbox } from '../src/main/engine/sandbox'
import { parseCsv } from '../src/main/services/csv'

const results: Array<{ name: string; error?: string }> = []

async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn()
    results.push({ name })
  } catch (error) {
    results.push({ name, error: error instanceof Error ? error.message : String(error) })
  }
}

/* ---------------- 沙盒：执行与隔离 ---------------- */

await test('沙盒：return 值即输出，input / source 可访问', async () => {
  const result = await runInSandbox({
    code: 'return { count: input.length, first: source[0], tag: "ok" }',
    input: [1, 2, 3],
    source: [{ id: 'a' }],
    timeoutMs: 5000,
    onLog: () => {}
  })
  assert.equal(result.ok, true)
  assert.deepEqual(result.value, { count: 3, first: { id: 'a' }, tag: 'ok' })
})

await test('沙盒：不注入宿主对象（require / process / global 不存在）', async () => {
  const result = await runInSandbox({
    code: 'return { req: typeof require, proc: typeof process, glob: typeof global }',
    input: null,
    timeoutMs: 5000,
    onLog: () => {}
  })
  assert.equal(result.ok, true)
  assert.deepEqual(result.value, { req: 'undefined', proc: 'undefined', glob: 'undefined' })
})

await test('沙盒：语法错误返回 ok:false 且带错误信息', async () => {
  const result = await runInSandbox({
    code: 'return ((((',
    input: null,
    timeoutMs: 5000,
    onLog: () => {}
  })
  assert.equal(result.ok, false)
  assert.ok(result.error && result.error.length > 0)
})

await test('沙盒：console.log 回传到 onLog', async () => {
  const logs: string[] = []
  const result = await runInSandbox({
    code: 'console.log("你好", { a: 1 }); console.warn("注意"); return 1',
    input: null,
    timeoutMs: 5000,
    onLog: (level, message) => logs.push(`${level}:${message}`)
  })
  assert.equal(result.ok, true)
  assert.deepEqual(logs, ['log:你好 {"a":1}', 'warn:注意'])
})

await test('沙盒：同步死循环被超时中止', async () => {
  const result = await runInSandbox({
    code: 'while (true) {}',
    input: null,
    timeoutMs: 600,
    onLog: () => {}
  })
  assert.equal(result.ok, false)
  assert.ok(result.error && result.error.length > 0)
})

await test('沙盒：异步挂起被父进程总闸中止', async () => {
  const result = await runInSandbox({
    code: 'await new Promise(() => {})',
    input: null,
    timeoutMs: 600,
    onLog: () => {}
  })
  assert.equal(result.ok, false)
  assert.match(result.error ?? '', /超过 600ms 被中止/)
})

await test('沙盒：堆内存超限返回内存错误（memoryMb 硬限）', async () => {
  const result = await runInSandbox({
    code: 'const chunks = []; while (true) { chunks.push(new Array(4096).fill("xxxxxxxx")) }',
    input: null,
    timeoutMs: 30000,
    memoryMb: 64,
    onLog: () => {}
  })
  assert.equal(result.ok, false)
  assert.match(result.error ?? '', /内存超限/)
})

await test('沙盒：await 后抛错返回错误信息', async () => {
  const result = await runInSandbox({
    code: 'await Promise.resolve(); throw new Error("业务失败:42")',
    input: null,
    timeoutMs: 5000,
    onLog: () => {}
  })
  assert.equal(result.ok, false)
  assert.match(result.error ?? '', /业务失败:42/)
})

/* ---------------- CSV 解析 ---------------- */

await test('parseCsv：引号内逗号与双引号转义', () => {
  const parsed = parseCsv('name,note\r\n"张三","说""你好"""\r\n"李,四",plain\r\n')
  assert.deepEqual(parsed.columns, ['name', 'note'])
  assert.deepEqual(parsed.rows, [
    { name: '张三', note: '说"你好"' },
    { name: '李,四', note: 'plain' }
  ])
})

await test('parseCsv：引号内换行保留为一个字段', () => {
  const parsed = parseCsv('a,b\n"x\ny",2\n')
  assert.deepEqual(parsed.rows, [{ a: 'x\ny', b: '2' }])
})

await test('parseCsv：无表头生成列名，分隔符探测分号与制表符', () => {
  const noHeader = parseCsv('1;2\n3;4\n', { header: false })
  assert.deepEqual(noHeader.columns, ['列1', '列2'])
  assert.deepEqual(noHeader.rows, [
    { 列1: '1', 列2: '2' },
    { 列1: '3', 列2: '4' }
  ])
  assert.deepEqual(parseCsv('a\tb\n1\t2\n').columns, ['a', 'b'])
})

await test('parseCsv：空输入返回空列与空行', () => {
  assert.deepEqual(parseCsv(''), { columns: [], rows: [] })
  assert.deepEqual(parseCsv('\r\n\r\n'), { columns: [], rows: [] })
})

/* ---------------- 汇总 ---------------- */

const failed = results.filter((item) => item.error)
for (const item of results) {
  console.log(`${item.error ? '✗' : '✓'} ${item.name}${item.error ? `\n    ${item.error}` : ''}`)
}
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
if (failed.length) process.exit(1)
