import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  LOG_DEPTH_PREVIEW_CHARS,
  LOG_LEAF_LIMIT,
  LOG_MAX_DEPTH,
  LOG_MAX_ITEMS,
  LOG_WHOLE_LIMIT,
  redactForLogSafe,
  truncateForLog,
  truncateForLogSafe
} from '../src/main/engine/log-truncate'

test('长字符串叶子截断并保留原长标记', () => {
  const long = 'x'.repeat(LOG_LEAF_LIMIT + 500)
  const out = truncateForLog({ a: long }) as { a: string }
  assert.ok(out.a.length < long.length)
  assert.ok(out.a.includes(`原 ${long.length} 字符`))
  assert.equal(out.a.startsWith('x'), true)
})

test('短字符串与基础类型原样保留', () => {
  assert.deepEqual(truncateForLog({ a: '短', b: 1, c: true, d: null }), {
    a: '短',
    b: 1,
    c: true,
    d: null
  })
})

test('深层结构保留 —— 拖引用依赖的字段路径不丢', () => {
  const input = {
    input: {
      body: {
        data: {
          order_list: [
            { orderNo: 'A1', img: 'data:image/png;base64,' + 'z'.repeat(LOG_LEAF_LIMIT + 500) }
          ]
        }
      }
    }
  }
  const out = truncateForLog(input) as typeof input
  const leaf = out.input.body.data.order_list[0]
  assert.equal(leaf.orderNo, 'A1')
  // base64 长值被截断但键仍在，路径可解析
  assert.ok(leaf.img.includes('已截断'))
})

test('数组只留前 N 项并附加省略哨兵', () => {
  const out = truncateForLog({ rows: Array.from({ length: 250 }, (_, i) => `r${i}`) }) as {
    rows: string[]
  }
  assert.equal(out.rows.length, LOG_MAX_ITEMS + 1)
  assert.equal(out.rows[0], 'r0')
  assert.ok(out.rows[LOG_MAX_ITEMS].includes('50 项已省略'))
})

test('21 项数组不再截断 —— 真机事故规模（飞书表）必须完整保留', () => {
  const rows = Array.from({ length: 21 }, (_, i) => ({ fields: { SKU: [`S${i}`] } }))
  const out = truncateForLog({ items: rows }) as { items: typeof rows }
  assert.equal(out.items.length, 21)
  assert.equal(out.items[20].fields.SKU[0], 'S20')
})

test('循环引用不炸并给标记', () => {
  const node: Record<string, unknown> = { name: 'a' }
  node.self = node
  const out = truncateForLogSafe(node) as { name: string; self: string }
  assert.equal(out.name, 'a')
  assert.ok(String(out.self).includes('循环引用'))
})

test('重复引用正常展开 —— 透传共享对象不被误判为循环引用', () => {
  // 用户实际场景：输出映射 response 透传上游数组，compose 层 __steps 又引用同一对象，
  // 旧实现（贯穿全树的 seen）把后出现的那个打成「…[循环引用已省略]」，结构在落库时丢失
  const res = [
    { rowId: 'r1', sku: 'A-GY13609US-2', weight: 218 },
    { rowId: 'r2', sku: 'CAC-GY23602US', weight: 314 }
  ]
  const out = truncateForLog({
    accessToken: 'tok',
    response: res,
    __steps: [{ output: { result: { res } } }]
  }) as {
    response: Array<Record<string, unknown>>
    __steps: Array<{ output: { result: { res: Array<Record<string, unknown>> } } }>
  }
  assert.deepEqual(out.response, res)
  assert.deepEqual(out.__steps[0].output.result.res, res)
})

test('共享对象与真环混合 —— 非环引用完整保留，环仍占位', () => {
  const shared = { x: 1, list: ['a', 'b'] }
  const node: Record<string, unknown> = { shared, mirror: shared }
  node.self = node
  const out = truncateForLogSafe(node) as {
    shared: { x: number; list: string[] }
    mirror: { x: number; list: string[] }
    self: string
  }
  assert.deepEqual(out.shared, { x: 1, list: ['a', 'b'] })
  assert.deepEqual(out.mirror, { x: 1, list: ['a', 'b'] })
  assert.ok(String(out.self).includes('循环引用'))
})

/** 从顶层结果沿 nested 走 LOG_MAX_DEPTH 层，取到深度分支替换出的标记串 */
function deepMark(out: unknown): string {
  let cur = out as Record<string, unknown>
  for (let i = 0; i < LOG_MAX_DEPTH; i += 1) cur = cur.nested as Record<string, unknown>
  return cur as unknown as string
}

/** 构造 LOG_MAX_DEPTH + extra 层嵌套，保证触发深度退化分支 */
function nest(extra: number, leaf: unknown): unknown {
  let deep: unknown = leaf
  for (let i = 0; i < LOG_MAX_DEPTH + extra; i += 1) deep = { nested: deep }
  return deep
}

test('层级超深保留紧凑预览且深层内容可见', () => {
  const out = truncateForLog(nest(2, 'leaf-value-可读')) as { nested: unknown }
  const marked = deepMark(out)
  // 深度分支仍生效（带标记），但深层叶子值进入预览，不再只给省略标记
  assert.ok(marked.includes('层级过深'))
  assert.ok(marked.includes('leaf-value-可读'))
})

test('深层预览限长（LOG_DEPTH_PREVIEW_CHARS）', () => {
  const marked = deepMark(truncateForLog(nest(2, 'y'.repeat(20_000))))
  assert.ok(marked.length < LOG_DEPTH_PREVIEW_CHARS + 120)
})

test('截断的深层预览被修复成合法 JSON（展示端可解包，无转义残留）', () => {
  const leaf = { list: Array.from({ length: 50 }, (_, i) => ({ idx: i, note: `n-${i}` })) }
  const marked = deepMark(truncateForLog(nest(2, leaf)))
  // 标记串形态：…[标记] {修复后的 JSON 文本}
  const match = marked.match(/^(…\[[^\]]+\])\s*([\[{][\s\S]*)$/)
  assert.ok(match, '预览串应为「标记 + JSON 文本」形态')
  const parsed: unknown = JSON.parse(match![2])
  assert.equal(typeof parsed, 'object')
  assert.notEqual(parsed, null)
})

test('深层预览里 JSON 文本字段被对象化（转义从源头消失）', () => {
  // 用户实际场景：深层子树里 fields 字段的值本身是一大段 JSON 文本
  const fieldsJson = JSON.stringify({
    SKU: { text: ['CAC-GY23602US'], type: 'text' },
    产品类别: { text: ['夜灯-亚马逊'], type: 'text' },
    '内-长': { text: ['8'], type: 'text' }
  })
  let deep: unknown = { fields: fieldsJson, other: 'keep' }
  for (let i = 0; i < LOG_MAX_DEPTH + 2; i += 1) deep = { nested: deep }
  const marked = deepMark(truncateForLog(deep))
  // fields 进预览时已是对象形态（\"fields\":{...}），不是 \"fields\":\"{\\\"SKU\\\"...}\" 转义串
  assert.ok(marked.includes('"fields":{"SKU"'), 'fields 应为对象形态进预览')
  assert.ok(!marked.includes('\\\\"'), '预览串不应出现嵌套转义引号')
  assert.ok(marked.includes('CAC-GY23602US'))
  assert.ok(marked.includes('keep'))
})

test('深层预览敏感键打码', () => {
  const marked = deepMark(truncateForLog(nest(2, { token: 'sk-secret-value', keep: 'visible' })))
  assert.ok(marked.includes('***[已脱敏]'))
  assert.ok(!marked.includes('sk-secret-value'))
  assert.ok(marked.includes('visible'))
})

test('深层子树内部循环引用退回省略标记', () => {
  const deep = nest(2, { leaf: true }) as Record<string, unknown>
  // 环只放在触发深度退化的那层对象内部：递归被深度挡住看不见它，stringify 会抛错
  let cursor = deep
  for (let i = 0; i < LOG_MAX_DEPTH; i += 1) cursor = cursor.nested as Record<string, unknown>
  cursor.self = cursor
  const marked = deepMark(truncateForLog(deep))
  assert.ok(marked.includes('层级过深'))
  assert.ok(marked.includes('已省略'))
})

test('海量小字段形态整体兜底为 preview', () => {
  const big: Record<string, string> = {}
  // 20000 键 × 500 字符 ≈ 10MB，超过 LOG_WHOLE_LIMIT(4MB) 触发整体兜底
  for (let i = 0; i < 20_000; i += 1) big[`k${i}`] = 'v'.repeat(500)
  const out = truncateForLogSafe(big) as { _truncated: boolean; bytes: number; preview: string }
  assert.equal(out._truncated, true)
  assert.ok(out.bytes > LOG_WHOLE_LIMIT)
  assert.ok(out.preview.length <= 4000)
})

test('普通对象整体兜底不触发', () => {
  const out = truncateForLogSafe({ a: 1 })
  assert.deepEqual(out, { a: 1 })
})

test('敏感键名打码（写入/读取侧防凭据明文落库）', () => {
  const out = redactForLogSafe({
    token: 'sk-abcdef123456',
    access_token: 'at-xxx',
    password: 'p@ss',
    apiKey: 'key-123',
    Authorization: 'Bearer t0',
    headers: { authorization: 'Bearer t2', 'x-api-key': 'k', 'content-type': 'json' },
    list: [{ cookie: 'sid=1', name: 'n' }],
    normal: 'keep',
    count: 5,
    nullToken: null
  }) as {
    token: string
    headers: Record<string, string>
    list: Array<Record<string, string>>
    normal: string
    count: number
    nullToken: null
  }
  const json = JSON.stringify(out)
  assert.ok(json.includes('***[已脱敏]'))
  assert.ok(!json.includes('sk-abcdef'))
  assert.ok(!json.includes('at-xxx'))
  assert.ok(!json.includes('p@ss'))
  assert.ok(!json.includes('key-123'))
  assert.ok(!json.includes('Bearer'))
  assert.ok(!json.includes('sid=1'))
  assert.equal(out.normal, 'keep')
  assert.equal(out.count, 5)
  assert.equal(out.nullToken, null)
  assert.equal(out.headers['content-type'], 'json')
})

test('truncateForLogSafe 不脱敏（截断与脱敏语义分离）', () => {
  const out = truncateForLogSafe({ token: 'sk-1' }) as { token: string }
  assert.equal(out.token, 'sk-1')
})

test('函数值给占位标记不炸序列化', () => {
  const out = truncateForLog({ fn: () => 1, sym: Symbol('s') })
  const json = JSON.stringify(out)
  assert.ok(json.includes('[function]'))
  assert.ok(json.includes('[symbol]'))
})
