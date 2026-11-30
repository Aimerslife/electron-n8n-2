/**
 * template.ts 专项（第五批 e2）：smoke.test.ts 已覆盖 input/run 的基础兜底语义，
 * 这里补它没碰的三块——`$Global` 运行级全局根、runScope 作用域视图、端口名根，
 * 以及 hasTemplate / unresolvedTemplates 两个校验辅助与值类型处理边角。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { lookup, resolveTemplate, hasTemplate, unresolvedTemplates } from '../src/main/engine/template'
import type { RunContext } from '../src/main/engine/registry'

function ctxOf(partial: Partial<RunContext>): RunContext {
  return {
    inputs: {},
    vars: {},
    env: {},
    ...partial
  } as unknown as RunContext
}

test('$Global 根：读取 HTTP 输出映射暴露的运行级全局变量，根名大小写不敏感', () => {
  const ctx = ctxOf({ globals: { jj_token: 'TK-1' } })
  assert.equal(lookup('$Global.jj_token', ctx), 'TK-1')
  assert.equal(lookup('$global.jj_token', ctx), 'TK-1')
  assert.equal(resolveTemplate('Bearer {{$GLOBAL.jj_token}}', ctx), 'Bearer TK-1')
  // 未命中保留原文（下钻键精确匹配，不做大小写折叠）
  assert.equal(resolveTemplate('{{$Global.other}}', ctx), '{{$Global.other}}')
})

test('run 根：runScope 作用域合并——累积可见，直接上游输出覆盖同名字段', () => {
  const ctx = ctxOf({
    runScope: { a: 1, x: 'old' },
    inputs: { input: { x: 'new' } }
  })
  assert.equal(lookup('run.a', ctx), 1) // 作用域里先前节点的输出可见
  assert.equal(lookup('run.x', ctx), 'new') // 直接上游是最近一次写入，覆盖累积
})

test('run 根：非对象上游（数组/标量）退化时按字段回退作用域累积再查，最终回上游完整输出', () => {
  const arrCtx = ctxOf({
    runScope: { orderNo: 'A1', img: 'b64' },
    inputs: { input: ['row1', 'row2'] } // extract 输出行数组
  })
  assert.equal(lookup('run', arrCtx), arrCtx.inputs.input) // 裸 run = 数组本身（items:'run' 旧用法）
  assert.equal(lookup('run.orderNo', arrCtx), 'A1') // 数组上按字段取落空 → 回作用域

  const scalarCtx = ctxOf({
    runScope: { a: 1 },
    inputs: { input: 'scalar' },
    inputFallbacks: { input: { deep: 'FB' } }
  })
  assert.equal(lookup('run.deep', scalarCtx), 'FB') // 作用域也没有 → 上游完整输出兜底
})

test('端口名根：{{status}} 从端口值取，取不到沿上游完整输出下钻', () => {
  const ctx = ctxOf({
    inputs: { input: 'x', status: 500 },
    inputFallbacks: { raw: { body: { data: 'D' } } }
  })
  assert.equal(lookup('status', ctx), 500)
  assert.equal(resolveTemplate('{{status}}', ctx), '500')
  assert.equal(lookup('raw.body.data', ctx), 'D')
  assert.equal(lookup('nope', ctx), undefined)
})

test('hasTemplate：识别占位（含 $ 根与两侧空格），中文/空体/纯文本不误报', () => {
  assert.equal(hasTemplate('{{input.a}}'), true)
  assert.equal(hasTemplate('前缀 {{ run.x }} 后缀'), true)
  assert.equal(hasTemplate('{{$Global.t}}'), true)
  assert.equal(hasTemplate('{{input.a.b.c}}'), true)
  assert.equal(hasTemplate('{{}}'), false)
  assert.equal(hasTemplate('{{中文}}'), false)
  assert.equal(hasTemplate('普通文本'), false)
})

test('unresolvedTemplates：返回未解析占位符清单（发送前拦截用）', () => {
  assert.deepEqual(unresolvedTemplates('https://a.com/{{env.BASE}}/{{input.p}}?x={{vars.k}}'), [
    'env.BASE',
    'input.p',
    'vars.k'
  ])
  assert.deepEqual(unresolvedTemplates('{{ run.a }}{{run.b}}'), ['run.a', 'run.b'])
  assert.deepEqual(unresolvedTemplates('已全部解析的文本'), [])
})

test('resolveTemplate：null 不替换保留原文，数字/对象按 JSON 文本替换', () => {
  const ctx = ctxOf({ inputs: { input: null, num: 42, obj: { k: [1, 2] } } })
  assert.equal(resolveTemplate('{{input}}', ctx), '{{input}}') // null 视为取不到
  assert.equal(resolveTemplate('{{num}}', ctx), '42')
  assert.equal(resolveTemplate('{{obj}}', ctx), '{"k":[1,2]}')
})

test('lookup：路径中途遇到非对象即视为取不到（宽松语义不抛错）', () => {
  const ctx = ctxOf({ inputs: { input: { a: 'str' } } })
  assert.equal(lookup('input.a.b', ctx), undefined)
  assert.equal(resolveTemplate('x={{input.a.b}}', ctx), 'x={{input.a.b}}')
})
