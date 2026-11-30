/**
 * ai-tools 单测：P0 工具循环的探测触发、决策解析与 4 个只读工具执行。
 * dao 走 build-tests.mjs 的内存 stub（globalThis.__flowpilotDaoMock），
 * 不碰真实 SQLite 库。
 */
import assert from 'node:assert/strict'
import {
  AI_TOOL_DEFS,
  MAX_TOOL_ROUNDS,
  TOOLS_PROMPT,
  executeAiTool,
  extractToolDecision,
  shouldProbeTools
} from '../src/main/services/ai-tools'
import type { RunRecord, WorkflowSummary } from '../src/shared/types'

/* ---------- 内存 dao 数据（经 stub 注入 ai-tools 内的 dao 调用） ---------- */

const WORKFLOW_SUMMARIES = [
  {
    id: 'wf_1',
    name: '亚马逊图片上传',
    type: 'browser',
    tags: ['电商'],
    folder: null,
    targetUrl: 'https://seller.example',
    nodeCount: 4,
    updatedAt: '2026-11-20T01:00:00.000Z',
    archived: false,
    card: { version: 1, goal: '亚马逊后台批量上传图片', steps: [], docs: [] }
  },
  {
    id: 'wf_2',
    name: 'Feishu表格同步',
    type: 'http',
    tags: [],
    folder: '数据',
    targetUrl: null,
    nodeCount: 2,
    updatedAt: '2026-11-21T02:00:00.000Z',
    archived: false,
    card: null
  }
] as unknown as WorkflowSummary[]

const WORKFLOW_DETAILS: Record<string, unknown> = {
  wf_1: {
    id: 'wf_1',
    name: '亚马逊图片上传',
    type: 'browser',
    description: '上传主流程',
    tags: ['电商'],
    draft: { nodes: [1, 2, 3, 4], edges: [] }
  },
  wf_2: {
    id: 'wf_2',
    name: 'Feishu表格同步',
    type: 'http',
    description: '表格同步',
    tags: [],
    draft: { nodes: [1, 2], edges: [] }
  }
}

const RUN_RECORDS = [
  {
    id: 'run_1',
    workflowId: 'wf_1',
    workflowName: '亚马逊图片上传',
    projectId: null,
    projectName: null,
    trigger: 'manual',
    status: 'failed',
    isTest: true,
    startedAt: '2026-11-23T08:00:00.000Z',
    endedAt: '2026-11-23T08:00:05.000Z',
    durationMs: 5000,
    error: '第 3 行出错：boom',
    context: { nodeOutputs: { n1: { result: 'ok' } }, nodeStatuses: { n1: 'success' } }
  },
  {
    id: 'run_2',
    workflowId: 'wf_2',
    workflowName: 'Feishu表格同步',
    projectId: 'proj_1',
    projectName: 'B2B 加工流',
    trigger: 'cron',
    status: 'success',
    isTest: false,
    startedAt: '2026-11-23T09:00:00.000Z',
    endedAt: '2026-11-23T09:00:30.000Z',
    durationMs: 30000,
    error: null,
    context: null
  }
] as unknown as RunRecord[]

;(globalThis as unknown as Record<string, unknown>).__flowpilotDaoMock = {
  workflow: {
    summaries: () => WORKFLOW_SUMMARIES,
    get: (id: string) => WORKFLOW_DETAILS[id] ?? null
  },
  run: {
    query: (q: { workflowId?: string; projectId?: string; onlyFailures?: boolean }) => {
      let items = RUN_RECORDS
      if (q.workflowId) items = items.filter((r) => r.workflowId === q.workflowId)
      if (q.projectId) items = items.filter((r) => r.projectId === q.projectId)
      if (q.onlyFailures) items = items.filter((r) => r.status === 'failed')
      return { items, total: items.length }
    },
    get: (id: string) => RUN_RECORDS.find((r) => r.id === id) ?? null
  },
  project: { all: () => [] }
}

/* ---------- 探测触发 ---------- */

assert.equal(shouldProbeTools({}), false, '全新生成（无历史无项目无草稿）不进探测')
assert.equal(shouldProbeTools({ history: [{}, {}] }), true, '多轮对话（history>=2）进探测')
assert.equal(shouldProbeTools({ projectId: 'proj_1' }), true, '关联项目进探测')
assert.equal(
  shouldProbeTools({ currentGraph: { nodes: [{ id: 'n1' }] } }),
  true,
  '选中已有草稿进探测'
)
assert.equal(shouldProbeTools({ currentGraph: { nodes: [] } }), false, '空草稿不算选中目标')
assert.equal(
  shouldProbeTools({ question: '我那条亚马逊工作流为什么失败？' }),
  true,
  '首轮诊断类问题也进探测（否则模型没有运行历史依据）'
)
assert.equal(shouldProbeTools({ question: '帮我做一个抓取订单的流程' }), true, '点名外部数据抓取也进探测（查库内同类接口）')
assert.equal(
  shouldProbeTools({ question: '使用数据请求卡片获取 https://www.mingdao.com/app/xxx 的表列信息' }),
  true,
  '首轮给了 URL 的数据请求必须进探测，否则只能编造接口'
)
assert.equal(shouldProbeTools({ question: '帮我写一个 JS 脚本把数组去重' }), false, '纯本地加工首轮不开工具')
assert.equal(
  shouldProbeTools({ question: '参考我库里那个亚马逊流程改一下' }),
  true,
  '点名复用已有流程也必须进探测，否则硬规则空转'
)
assert.equal(shouldProbeTools({ question: '照抄现有的飞书表格流程' }), true, '「照抄现有流程」进探测')
assert.equal(shouldProbeTools({ question: '帮我做个数独游戏' }), false, '无关的本地小工具仍不进探测')

/* ---------- 决策解析 ---------- */

assert.deepEqual(
  extractToolDecision({ tool: 'list_workflows', args: { query: '亚马逊' } }),
  { name: 'list_workflows', args: { query: '亚马逊' } },
  '合法工具决策原样解析'
)
assert.deepEqual(extractToolDecision({ tool: 'get_run' }), { name: 'get_run', args: {} }, '缺省 args 视为空对象')
assert.equal(extractToolDecision({ tool: 'not_a_tool' }), null, '未知工具名不算决策（宽容降级进生成）')
assert.equal(extractToolDecision({ reply: '你好' }), null, '直答形态不算决策')
assert.equal(extractToolDecision({ name: '一个完整工作流', nodes: [] }), null, '工作流 JSON 不含 tool 键不算决策')
assert.deepEqual(extractToolDecision({ tool: 'get_workflow', args: 'oops' }), { name: 'get_workflow', args: {} }, 'args 非对象时兜底空对象')

/* ---------- list_workflows ---------- */

{
  const r = await executeAiTool('list_workflows', {})
  assert.equal(r.ok, true)
  const out = r.result as { total: number; workflows: unknown[] }
  assert.equal(out.total, 2, '全量列出 2 个工作流')
}
{
  const r = await executeAiTool('list_workflows', { query: '亚马逊' })
  const out = r.result as { total: number; workflows: Array<{ id: string }> }
  assert.equal(out.total, 1, '按名称关键词过滤命中 1 个')
  assert.equal(out.workflows[0]?.id, 'wf_1')
}
{
  const r = await executeAiTool('list_workflows', { query: '上传' })
  const out = r.result as { total: number }
  assert.equal(out.total, 1, '按卡片 goal 关键词过滤命中（goal=亚马逊后台批量上传图片）')
}
{
  const r = await executeAiTool('list_workflows', { query: 'feishu' })
  const out = r.result as { total: number }
  assert.equal(out.total, 1, '过滤词不区分大小写（feishu 命中 Feishu表格同步）')
}
{
  const r = await executeAiTool('list_workflows', { query: '不存在关键词' })
  const out = r.result as { total: number }
  assert.equal(out.total, 0, '无命中返回 0（不报错）')
}

/* ---------- get_workflow ---------- */

{
  const r = await executeAiTool('get_workflow', { workflowId: 'wf_1' })
  assert.equal(r.ok, true)
  const out = r.result as { id: string; draft: unknown; draftTruncated: boolean }
  assert.equal(out.id, 'wf_1', '按 id 读取详情')
  assert.ok(out.draft, '携带画布 draft')
  assert.equal(out.draftTruncated, false, '小 draft 不截断')
}
{
  const r = await executeAiTool('get_workflow', { name: '亚马逊图片上传' })
  assert.equal((r.result as { id: string }).id, 'wf_1', '按名称精确匹配')
}
{
  const r = await executeAiTool('get_workflow', { name: 'feishu表格同步' })
  assert.equal((r.result as { id: string }).id, 'wf_2', '名称忽略大小写匹配')
}
{
  const r = await executeAiTool('get_workflow', { name: '表格' })
  assert.equal((r.result as { id: string }).id, 'wf_2', '名称唯一包含匹配')
}
{
  const r = await executeAiTool('get_workflow', { name: '没有这个工作流' })
  assert.equal(r.ok, false, '不存在的工作流报错不抛异常')
  assert.ok((r.result as { error: string }).error.includes('list_workflows'), '错误提示引导先用 list_workflows')
}
{
  const r = await executeAiTool('get_workflow', {})
  assert.equal(r.ok, false, 'workflowId 与 name 都缺时报错')
}

/* ---------- list_runs / get_run ---------- */

{
  const r = await executeAiTool('list_runs', { workflowId: 'wf_1' })
  const out = r.result as { total: number; runs: Array<{ runId: string; status: string }> }
  assert.equal(out.total, 1, '按工作流过滤运行')
  assert.equal(out.runs[0]?.runId, 'run_1')
}
{
  const r = await executeAiTool('list_runs', { onlyFailures: true })
  const out = r.result as { total: number }
  assert.equal(out.total, 1, '仅失败过滤')
}
{
  const r = await executeAiTool('list_runs', { limit: 999 })
  const out = r.result as { total: number }
  assert.equal(out.total, 2, 'limit 上限收敛到 20（此处 2 条全返回）')
}
{
  const r = await executeAiTool('get_run', { runId: 'run_1' })
  assert.equal(r.ok, true)
  const out = r.result as { status: string; nodeOutputs: Record<string, unknown> }
  assert.equal(out.status, 'failed')
  assert.deepEqual(out.nodeOutputs, { n1: { result: 'ok' } }, 'get_run 携带节点输出')
}
{
  const r = await executeAiTool('get_run', { runId: 'run_missing' })
  assert.equal(r.ok, false, '不存在的 runId 报错不抛异常')
}

/* ---------- 协议文本与常量 ---------- */

assert.equal(MAX_TOOL_ROUNDS, 4, '工具轮次上限 4')
assert.equal(AI_TOOL_DEFS.length, 4, '工具清单 4 个（与 prompt/执行分发对齐）')
for (const def of AI_TOOL_DEFS) {
  assert.ok(TOOLS_PROMPT.includes(def.name), 'TOOLS_PROMPT 含工具名 ' + def.name)
}
assert.ok(TOOLS_PROMPT.includes('"tool"'), 'TOOLS_PROMPT 含决策格式示例')
assert.ok(TOOLS_PROMPT.includes('workflowId'), 'TOOLS_PROMPT 说明 id 优先')
assert.ok(TOOLS_PROMPT.includes('4 轮'), 'TOOLS_PROMPT 说明轮次上限')
assert.ok(TOOLS_PROMPT.includes('必须先 list_workflows'), '外部 API 请求必须先查库内同类工作流')
assert.ok(TOOLS_PROMPT.includes('禁止凭记忆'), '明确禁止编造接口地址/方法/请求头')
assert.ok(TOOLS_PROMPT.includes('需与实际接口文档核对'), '无同类工作流时必须声明接口是推断的')

console.log('ai-tools.test: all assertions passed')
