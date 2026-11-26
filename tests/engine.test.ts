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
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { runInSandbox } from '../src/main/engine/sandbox'
import { formatScriptError, locateScriptError, SCRIPT_PREAMBLE_LINES } from '../src/main/engine/script-error'
import { EXPOSE_NAME_PATTERN, readHttpConfig } from '../src/shared/http-config'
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

/* ---------------- 沙盒：内建 fetch（RPC 桥，主进程 undici 执行） ---------------- */

/** 本地 HTTP 靶子：127.0.0.1 随机端口，handler 完全接管回包（挂起用例不 end） */
function startFetchServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void
): Promise<{ base: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => handler(req, Buffer.concat(chunks).toString('utf8'), res))
    })
    server.listen(0, '127.0.0.1', () => {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      resolve({
        base,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.()
            server.close(() => done())
          })
      })
    })
  })
}

await test('fetch：GET 返回 status/ok/headers，json() 解析响应体', async () => {
  const { base, close } = await startFetchServer((_req, _body, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ name: 'a', n: 2 }))
  })
  try {
    const result = await runInSandbox({
      code: 'const res = await fetch(input.url)\nreturn { status: res.status, ok: res.ok, type: res.headers["content-type"], data: await res.json() }',
      input: { url: `${base}/data` },
      timeoutMs: 5000,
      onLog: () => {}
    })
    assert.equal(result.ok, true)
    assert.deepEqual(result.value, { status: 200, ok: true, type: 'application/json', data: { name: 'a', n: 2 } })
  } finally {
    await close()
  }
})

await test('fetch：POST 请求体与自定义头到达服务端', async () => {
  const { base, close } = await startFetchServer((req, body, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ method: req.method, got: body, tag: req.headers['x-tag'] ?? '' }))
  })
  try {
    const result = await runInSandbox({
      code: 'const res = await fetch(input.url, { method: "POST", headers: { "content-type": "application/json", "x-tag": "t1" }, body: JSON.stringify({ q: 7 }) })\nreturn await res.json()',
      input: { url: `${base}/echo` },
      timeoutMs: 5000,
      onLog: () => {}
    })
    assert.equal(result.ok, true)
    assert.deepEqual(result.value, { method: 'POST', got: '{"q":7}', tag: 't1' })
  } finally {
    await close()
  }
})

await test('fetch：text() 读取纯文本响应', async () => {
  const { base, close } = await startFetchServer((_req, _body, res) => {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('hello 沙箱')
  })
  try {
    const result = await runInSandbox({
      code: 'const res = await fetch(input.url)\nreturn { text: await res.text(), ok: res.ok }',
      input: { url: `${base}/txt` },
      timeoutMs: 5000,
      onLog: () => {}
    })
    assert.equal(result.ok, true)
    assert.deepEqual(result.value, { text: 'hello 沙箱', ok: true })
  } finally {
    await close()
  }
})

await test('fetch：非文本类型响应被拒绝并提示改用 http.request', async () => {
  const { base, close } = await startFetchServer((_req, _body, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream' })
    res.end('binary')
  })
  try {
    const result = await runInSandbox({
      code: 'const res = await fetch(input.url)\nreturn await res.text()',
      input: { url: `${base}/bin` },
      timeoutMs: 5000,
      onLog: () => {}
    })
    assert.equal(result.ok, false)
    assert.match(result.error ?? '', /不是文本类型/)
  } finally {
    await close()
  }
})

await test('fetch：单请求超时被中止（受节点 timeoutMs 约束）', async () => {
  const { base, close } = await startFetchServer((_req, _body, res) => {
    setTimeout(() => res.end('late'), 2000)
  })
  try {
    const result = await runInSandbox({
      code: 'const res = await fetch(input.url)\nreturn await res.text()',
      input: { url: `${base}/slow` },
      timeoutMs: 500,
      onLog: () => {}
    })
    assert.equal(result.ok, false)
    assert.match(result.error ?? '', /请求超过 500ms 被中止/)
  } finally {
    await close()
  }
})

await test('fetch：非 http(s) URL 直接拒绝（不发网络）', async () => {
  const result = await runInSandbox({
    code: 'return await fetch("ftp://example.com/x")',
    input: null,
    timeoutMs: 5000,
    onLog: () => {}
  })
  assert.equal(result.ok, false)
  assert.match(result.error ?? '', /http\(s\)/)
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

await test('沙盒：运行期错误带行号定位与代码片段', async () => {
  const result = await runInSandbox({
    code: 'const a = 1\nthrow new Error("boom")',
    input: null,
    timeoutMs: 5000,
    onLog: () => {}
  })
  assert.equal(result.ok, false)
  assert.match(result.error ?? '', /脚本第 2 行出错：boom/)
  assert.match(result.error ?? '', /> 2 \| throw new Error\("boom"\)/)
  // 定位指示符 ^ 对准出错列（大致在 Error 关键字处）
  assert.match(result.error ?? '', /\^/)
})

await test('沙盒：await 之后的异步错误同样定位行号', async () => {
  const result = await runInSandbox({
    code: 'await Promise.resolve()\nthrow new Error("async boom")',
    input: null,
    timeoutMs: 5000,
    onLog: () => {}
  })
  assert.equal(result.ok, false)
  assert.match(result.error ?? '', /脚本第 2 行出错：async boom/)
})

await test('沙盒：语法错误定位到出错行', async () => {
  const result = await runInSandbox({
    code: 'const a = 1\nconst b = ;',
    input: null,
    timeoutMs: 5000,
    onLog: () => {}
  })
  assert.equal(result.ok, false)
  assert.match(result.error ?? '', /脚本第 2 行出错/)
})

await test('脚本定位：栈帧行号映射（preamble 扣除）', () => {
  const code = 'const a = 1\nconst b = 2\nconst c = 3'
  // V8 行号 = preamble(9) + 用户行：第 11 行即用户第 2 行
  const stack = 'ReferenceError: nope\n    at workflow-script.js:11:7\n    at process.processTicksAndRejections'
  const msg = formatScriptError('ReferenceError: nope', stack, code)
  assert.match(msg, /脚本第 2 行出错：ReferenceError: nope/)
  assert.match(msg, /> 2 \| const b = 2/)
  // 落在 preamble（<9）或 wrapped 收尾（越界）的帧不误报
  assert.equal(locateScriptError('at workflow-script.js:8:1', 3), null)
  assert.equal(locateScriptError('at workflow-script.js:13:1', 3), null)
  assert.equal(locateScriptError(undefined, 3), null)
  // 无栈帧的错误原样返回（超时/内存超限等合成错误）
  assert.equal(formatScriptError('脚本执行超过 600ms 被中止', undefined, code), '脚本执行超过 600ms 被中止')
  // 编译期格式（displayErrors 头部）：行号 + ^ 指示行反推列
  const syntaxStack = 'workflow-script.js:10\nconst b = ;\n          ^\n\nSyntaxError: Unexpected token \';\''
  const syntaxMsg = formatScriptError("Unexpected token ';'", syntaxStack, 'const a = 1\nconst b = ;')
  assert.match(syntaxMsg, /脚本第 1 行出错：Unexpected token ';'/)
  assert.match(syntaxMsg, /\^/)
  assert.equal(SCRIPT_PREAMBLE_LINES, 9)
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

/* ---------------- 沙盒：$Global 运行级全局变量 ---------------- */

await test('沙盒：$Global 注入只读快照，嵌套字段可下钻', async () => {
  const result = await runInSandbox({
    code: 'return { v: $Global.token, n: $Global.order.items[1], keys: Object.keys($Global).length }',
    input: null,
    global: { token: 'T-9', order: { items: ['x', 'y'] } },
    timeoutMs: 5000,
    onLog: () => {}
  })
  assert.equal(result.ok, true)
  const output = result.value as { v: string; n: string; keys: number }
  assert.equal(output.v, 'T-9')
  assert.equal(output.n, 'y')
  assert.equal(output.keys, 2)
})

await test('沙盒：未传 global 时 $Global 为 null（不炸引用）', async () => {
  const result = await runInSandbox({
    code: 'return { g: $Global }',
    input: null,
    timeoutMs: 5000,
    onLog: () => {}
  })
  assert.equal(result.ok, true)
  assert.equal((result.value as { g: unknown }).g, null)
})

/* ---------------- HTTP 配置：输出映射暴露名归一化 ---------------- */

await test('readHttpConfig：expose 字段 trim、空串归一为 undefined', async () => {
  const cfg = readHttpConfig({
    outputMappings: [
      { key: ' token ', path: '$.data.token', expose: '  accessToken  ' },
      { key: 'plain', path: '$.x', expose: '' },
      { key: 'blank2', path: '$.y', expose: '   ' },
      { key: 'keep', path: '$.z' }
    ]
  })
  assert.equal(cfg.outputMappings[0].expose, 'accessToken', '前后空白去除')
  assert.equal(cfg.outputMappings[1].expose, undefined, '空串 = 不暴露')
  assert.equal(cfg.outputMappings[2].expose, undefined, '纯空白 = 不暴露')
  assert.equal(cfg.outputMappings[3].expose, undefined, '未写 expose 字段 = 不暴露')
  assert.ok(EXPOSE_NAME_PATTERN.test('accessToken'))
  assert.ok(!EXPOSE_NAME_PATTERN.test('2bad'), '数字开头不合法')
  assert.ok(!EXPOSE_NAME_PATTERN.test('has-dash'), '连字符不合法')
})

/* ---------------- 汇总 ---------------- */

const failed = results.filter((item) => item.error)
for (const item of results) {
  console.log(`${item.error ? '✗' : '✓'} ${item.name}${item.error ? `\n    ${item.error}` : ''}`)
}
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
if (failed.length) process.exit(1)
