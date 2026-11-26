/**
 * 冒烟测试（S6）：只覆盖「纯逻辑」——不碰 Electron、不碰数据库、不碰浏览器。
 *
 * 为什么用 esbuild 打包后再跑：项目没有测试框架，而这些模块是 TS + `@shared` 别名，
 * 直接用 node 跑不了。esbuild 是 vite 已有的依赖，走 `yarn test` 时零额外安装。
 * 覆盖面刻意选「改错就会静默出事」的地方：端口契约、模板解析、节点默认配置、版本比较。
 */
import assert from 'node:assert/strict'
import { readHttpConfig, applyQuery, effectiveRows } from '../src/shared/http-config'
import {
  checkConnection,
  findCyclicNodes,
  isPortCompatible,
  terminalNodes,
  deriveWorkflowPorts,
  findPort
} from '../src/shared/port'
import { createNodeFromSpec, NODE_SPECS, getNodeSpec } from '../src/shared/node-spec'
import { compareVersions } from '../src/shared/version'
import { activeEnvVars, createDefaultEnvironment, normalizeEnvironment } from '../src/shared/env'
import { resolveTemplate } from '../src/main/engine/template'
import type { PortDef, WorkflowGraph, WorkflowNode } from '../src/shared/types'
import type { RunContext } from '../src/main/engine/registry'

const results: Array<{ name: string; error?: string }> = []

function test(name: string, fn: () => void): void {
  try {
    fn()
    results.push({ name })
  } catch (error) {
    results.push({ name, error: error instanceof Error ? error.message : String(error) })
  }
}

/* ---------------- HTTP 请求配置 ---------------- */

test('readHttpConfig：缺省值补齐（含缓存字段）', () => {
  const config = readHttpConfig({})
  assert.equal(config.method, 'GET')
  assert.equal(config.bodyType, 'json')
  assert.equal(config.cacheEnabled, false)
  assert.equal(config.cacheTtlSec, 300)
  assert.equal(config.cacheKey, '')
})

test('readHttpConfig：缓存有效期 0=永不过期，负数/非法回退默认，取整且封顶 30 天', () => {
  assert.equal(readHttpConfig({ cacheTtlSec: 0 }).cacheTtlSec, 0)
  assert.equal(readHttpConfig({ cacheTtlSec: -5 }).cacheTtlSec, 300)
  assert.equal(readHttpConfig({ cacheTtlSec: 12.9 }).cacheTtlSec, 12)
  assert.equal(readHttpConfig({ cacheTtlSec: Number.NaN }).cacheTtlSec, 300)
  assert.equal(readHttpConfig({ cacheTtlSec: 99_999_999 }).cacheTtlSec, 60 * 60 * 24 * 30)
})

test('applyQuery：同名参数保留用户写死的值', () => {
  const url = applyQuery('https://a.com/x?page=1', [
    { key: 'page', value: '2' },
    { key: 'q', value: '中文' }
  ])
  assert.ok(url.startsWith('https://a.com/x?page=1&'))
  assert.ok(url.includes(`q=${encodeURIComponent('中文')}`))
})

test('effectiveRows：停用行与空 key 不生效', () => {
  const rows = effectiveRows([
    { key: 'a', value: '1' },
    { key: 'b', value: '2', enabled: false },
    { key: ' ', value: '3' }
  ])
  assert.deepEqual(rows.map((row) => row.key), ['a'])
})

/* ---------------- 端口契约 ---------------- */

const port = (key: string, dataType: PortDef['dataType']): PortDef => ({ key, label: key, dataType })

test('isPortCompatible：any 互通、object/array 同族、其余严格同型', () => {
  assert.equal(isPortCompatible('any', 'file'), true)
  assert.equal(isPortCompatible('object', 'array'), true)
  assert.equal(isPortCompatible('string', 'number'), false)
})

test('checkConnection：拒绝自环、重复、类型不匹配', () => {
  const outPort = (node: string, key?: string | null) => (key ? port(key, 'number') : undefined)
  const inPort = (node: string, key?: string | null) => (key ? port(key, 'string') : undefined)

  assert.equal(checkConnection({ source: 'a', target: 'a' }, [], outPort, inPort).ok, false)
  assert.equal(
    checkConnection(
      { source: 'a', target: 'b', sourceHandle: 'x', targetHandle: 'y' },
      [{ id: 'e1', source: 'a', target: 'b', sourceHandle: 'x', targetHandle: 'y' }],
      outPort,
      inPort
    ).ok,
    false
  )
  const mismatch = checkConnection(
    { source: 'a', target: 'b', sourceHandle: 'x', targetHandle: 'y' },
    [],
    outPort,
    inPort
  )
  assert.equal(mismatch.ok, false)
  assert.match(mismatch.ok === false ? mismatch.reason : '', /端口类型不匹配/)
})

test('findCyclicNodes：检测出环', () => {
  const edges = [
    { id: 'e1', source: 'a', target: 'b' },
    { id: 'e2', source: 'b', target: 'c' },
    { id: 'e3', source: 'c', target: 'a' }
  ]
  assert.deepEqual(findCyclicNodes(edges, ['a', 'b', 'c']).sort(), ['a', 'b', 'c'])
  assert.deepEqual(findCyclicNodes(edges.slice(0, 2), ['a', 'b', 'c']), [])
})

test('terminalNodes / deriveWorkflowPorts：出口节点输出并集', () => {
  const script = createNodeFromSpec('script.js', { x: 0, y: 0 }) as WorkflowNode
  const http = createNodeFromSpec('http.request', { x: 0, y: 0 }) as WorkflowNode
  const graph: WorkflowGraph = {
    nodes: [script, http],
    edges: [{ id: 'e', source: script.id, target: http.id }]
  }
  const terminals = terminalNodes(graph)
  assert.deepEqual(terminals.map((node) => node.id), [http.id])

  const ports = deriveWorkflowPorts({ draft: graph } as never)
  assert.deepEqual(ports.inputs.map((p) => p.key), ['input'])
  assert.ok(ports.outputs.some((p) => p.key === 'status'))
  assert.ok(findPort(ports.outputs, 'raw'))
})

/* ---------------- 节点规范 ---------------- */

test('createNodeFromSpec：script.js 带内存上限与数据源字段', () => {
  const node = createNodeFromSpec('script.js', { x: 1, y: 2 }) as WorkflowNode
  assert.equal(node.type, 'script.js')
  assert.equal(node.config.memoryMb, 512)
  assert.equal(node.config.dataSourceId, '')
  assert.equal(node.config.maxRows, 0)
  assert.equal(node.position.x, 1)
})

test('NODE_SPECS：类型唯一，且每个 spec 的默认配置能读出来', () => {
  const types = NODE_SPECS.map((spec) => spec.type)
  assert.equal(new Set(types).size, types.length)
  for (const spec of NODE_SPECS) {
    assert.ok(getNodeSpec(spec.type), `${spec.type} 取不到`)
    assert.ok(spec.outputs.length > 0, `${spec.type} 没有输出端口`)
  }
})

/* ---------------- 模板解析 ---------------- */

function ctxOf(partial: Partial<RunContext>): RunContext {
  return {
    inputs: {},
    inputFallbacks: {},
    vars: {},
    env: {},
    ...partial
  } as unknown as RunContext
}

test('resolveTemplate：主路径取不到时回退到上游完整输出', () => {
  const ctx = ctxOf({
    inputs: { input: 200 },
    inputFallbacks: { input: { status: 200, body: { data: [{ id: 1 }] } } }
  })
  const text = resolveTemplate('{{run.body.data}}', ctx)
  assert.equal(text, JSON.stringify([{ id: 1 }]))
})

test('resolveTemplate：env / vars 分支与未解析占位符', () => {
  const ctx = ctxOf({ env: { BASE: 'https://a.com' }, vars: { token: 't1' } })
  assert.equal(resolveTemplate('{{env.BASE}}/{{vars.token}}', ctx), 'https://a.com/t1')
  assert.equal(resolveTemplate('{{input.missing}}', ctx), '{{input.missing}}')
})

test('resolveTemplate：工作流内部 input 恒为图级入参，run 是本节点最近的数据', () => {
  const ctx = ctxOf({
    inputs: { input: 200 },
    inputFallbacks: { input: { status: 200 } },
    runInput: { orderNo: 'A001' }
  })
  // input 恒为工作流入参，不回落上游端口
  assert.equal(resolveTemplate('{{input}}', ctx), JSON.stringify({ orderNo: 'A001' }))
  // run 是端口值 → 上游完整输出兜底（不越级回退到入参）
  assert.equal(resolveTemplate('{{run}}', ctx), '200')
  assert.equal(resolveTemplate('{{run.status}}', ctx), '200')
  assert.equal(resolveTemplate('{{run.orderNo}}', ctx), '{{run.orderNo}}')
})

test('resolveTemplate：画布顶层 input = 全局数据（上游完整输出优先，端口兜底，入参终兜）', () => {
  const ctx = ctxOf({
    topLevelCanvas: true,
    inputs: { input: { orderNo: 'A1' } },
    inputFallbacks: { input: { result: { orderNo: 'FULL', order_list: [1, 2] } } },
    runInput: { orderNo: 'RUN-IN' }
  })
  // 上游完整输出优先：不随连线收窄变化
  assert.equal(resolveTemplate('{{input.result.orderNo}}', ctx), 'FULL')
  assert.equal(resolveTemplate('{{input.result.order_list}}', ctx), JSON.stringify([1, 2]))
  // 裸 input = 上游完整输出本体
  assert.equal(resolveTemplate('{{input}}', ctx), JSON.stringify({ result: { orderNo: 'FULL', order_list: [1, 2] } }))
  // 完整输出里没有的字段落到端口收窄值
  assert.equal(resolveTemplate('{{input.orderNo}}', ctx), 'A1')
  // 两处都没有时兜图级入参；仍没有则保留原文
  assert.equal(resolveTemplate('{{input.missing}}', ctx), '{{input.missing}}')
})

/* ---------------- 环境变量 ---------------- */

test('activeEnvVars：按当前环境取启用项', () => {
  const env = normalizeEnvironment({
    active: 'prod',
    variables: {
      dev: [{ key: 'A', value: 'dev-a' }],
      staging: [],
      prod: [
        { key: 'A', value: 'prod-a' },
        { key: 'B', value: 'prod-b', enabled: false }
      ]
    }
  })
  assert.deepEqual(activeEnvVars(env), { A: 'prod-a' })
})

test('createDefaultEnvironment：三个环境齐全且 dev 为默认', () => {
  const env = createDefaultEnvironment()
  assert.equal(env.active, 'dev')
  assert.deepEqual(Object.keys(env.variables).sort(), ['dev', 'prod', 'staging'])
})

/* ---------------- 版本比较 ---------------- */

test('compareVersions：数字段比较、忽略 v 前缀与预发布后缀', () => {
  assert.equal(compareVersions('1.2.10', '1.2.9'), 1)
  assert.equal(compareVersions('v2.0.0', '2.0.0'), 0)
  assert.equal(compareVersions('1.0.0-beta.1', '1.0.0'), 0)
  assert.equal(compareVersions('0.9.9', '1.0.0'), -1)
})

/* ---------------- 汇总 ---------------- */

const failed = results.filter((item) => item.error)
for (const item of results) {
  console.log(`${item.error ? '✗' : '✓'} ${item.name}${item.error ? `\n    ${item.error}` : ''}`)
}
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
if (failed.length) process.exit(1)
