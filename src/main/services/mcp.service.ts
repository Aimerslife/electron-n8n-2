/**
 * MCP 服务器：把 FlowPilot 的能力暴露为 MCP 工具，供外部 AI 客户端
 * （Claude Desktop / Cursor 等支持「连接器 / Streamable HTTP」的客户端）调用。
 *
 * 设计要点：
 *  - 传输用 node:http 实现 Streamable HTTP 的最小兼容子集（POST JSON → JSON 应答、
 *    通知 202、GET 405），不引入 @modelcontextprotocol/sdk 依赖；
 *  - 只监听 127.0.0.1，Bearer 令牌鉴权（设置页可复制/重新生成）；
 *  - 协议信封在 mcp-protocol.ts（纯层，tests/mcp.test.ts 直测）；
 *  - stdio-only 客户端走 userData 下生成的 mcp-stdio-bridge.mjs 桥接脚本。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import type { McpSettings, McpStatus, Project, RunRecord, RunStatus, WorkflowSummary } from '@shared/types'
import { dispatchJsonRpc, type McpToolDef, type McpToolResult } from './mcp-protocol'
import { getSettings, updateSettings } from './config.service'
import { workflowDao } from '../store/dao/workflow.dao'
import { projectDao } from '../store/dao/project.dao'
import { runDao } from '../store/dao/run.dao'
import { runService } from './run.service'
import { mainLog } from '../utils/logger'

/* ---------------- 工具结果压紧 ---------------- */

/** 上下文可能巨大（历史数据有 20MB+ 级别的 nodeOutputs）：超限只回前缀预览 */
const MAX_FIELD_CHARS = 24_000

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? 'null'
  } catch {
    return String(value)
  }
}

/** 值序列化后超限则降级为「前缀 + 截断标记」的字符串，保证工具结果体积可控 */
function compactValue(value: unknown, maxChars = MAX_FIELD_CHARS): { value: unknown; truncated: boolean } {
  const json = safeStringify(value)
  if (json.length <= maxChars) return { value, truncated: false }
  return { value: json.slice(0, maxChars) + '…（已截断，原始 ' + json.length + ' 字符）', truncated: true }
}

function textResult(data: unknown, isError = false): McpToolResult {
  const text = safeStringify(data)
  const result: McpToolResult = {
    content: [{ type: 'text', text }],
    structuredContent: text.length <= MAX_FIELD_CHARS ? data : undefined
  }
  if (isError) result.isError = true
  return result
}

/* ---------------- 工具定义 ---------------- */

const TOOL_DEFS: McpToolDef[] = [
  {
    name: 'list_workflows',
    title: '列出工作流',
    description:
      '列出 FlowPilot 里的工作流（id / 名称 / 类型 / 描述 / 标签 / 节点数）。调用 run_workflow 前先用它拿到 workflowId。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '可选过滤词：匹配名称、描述或标签（不区分大小写）' }
      }
    }
  },
  {
    name: 'run_workflow',
    title: '运行工作流',
    description:
      '运行一个 FlowPilot 工作流并等待结束。默认按测试运行执行（isTest=true，不参与正式统计、不点亮定时调度）；需要正式运行时显式传 isTest=false。input 是喂给工作流的输入数据（对象）。浏览器类工作流默认无头（headless=true）。',
    inputSchema: {
      type: 'object',
      properties: {
        workflowId: { type: 'string', description: '工作流 id（与 name 二选一，优先 workflowId）' },
        name: { type: 'string', description: '工作流名称（先精确匹配，再唯一包含匹配）' },
        input: { type: 'object', description: '输入数据（对象，可为空）' },
        isTest: { type: 'boolean', description: '默认 true = 测试运行', default: true },
        headless: { type: 'boolean', description: '默认 true = 无头浏览器', default: true },
        timeoutMs: {
          type: 'number',
          description: '等待运行结束的超时（毫秒），默认 300000（5 分钟）',
          default: 300000
        }
      }
    }
  },
  {
    name: 'get_workflow',
    title: '查看工作流',
    description:
      '按 id 或名称读取一个工作流的详情：元数据 + 画布结构（节点与连线的 JSON）。用于理解现有流程再决定运行或修改方向（本工具只读；修改工作流请在 FlowPilot 应用内进行）。',
    inputSchema: {
      type: 'object',
      properties: {
        workflowId: { type: 'string', description: '工作流 id（与 name 二选一，优先 workflowId）' },
        name: { type: 'string', description: '工作流名称（先精确匹配，再唯一包含匹配）' }
      }
    }
  },
  {
    name: 'get_run',
    title: '查询运行',
    description: '按 runId 查询一次运行的最终状态、耗时、错误与各节点输出。',
    inputSchema: {
      type: 'object',
      properties: { runId: { type: 'string', description: 'run_workflow 返回的运行 id' } },
      required: ['runId']
    }
  },
  {
    name: 'list_runs',
    title: '列出运行',
    description:
      '按工作流或项目过滤运行历史（最近在前），用于排查「最近几次为什么失败」。不返回节点输出明细，需要明细用 get_run。',
    inputSchema: {
      type: 'object',
      properties: {
        workflowId: { type: 'string', description: '只看该工作流的运行' },
        projectId: { type: 'string', description: '只看该项目的运行' },
        status: {
          type: 'string',
          enum: ['running', 'queued', 'paused', 'success', 'failed', 'stopped'],
          description: '按状态过滤'
        },
        onlyFailures: { type: 'boolean', description: 'true = 只看失败的运行', default: false },
        limit: { type: 'number', description: '最多返回条数（1-20，默认 10）', default: 10 }
      }
    }
  },
  {
    name: 'list_projects',
    title: '列出项目',
    description: '列出 FlowPilot 的项目（画布编排）：id、名称、发布状态、定时调度信息。',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'run_project',
    title: '运行项目',
    description:
      '运行一个 FlowPilot 项目（画布编排：多个工作流按连线串联）并等待结束。默认按测试运行执行（isTest=true）；正式运行会点亮定时调度（若该项目配置了 cron）。input 是测试运行的输入数据。注意：项目画布的节点输出以节点键（nodeKey）为键，见 get_run。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目 id（与 name 二选一，优先 projectId）' },
        name: { type: 'string', description: '项目名称（先精确匹配，再唯一包含匹配）' },
        input: { type: 'object', description: '测试运行的输入数据（对象，可为空）' },
        isTest: { type: 'boolean', description: '默认 true = 测试运行', default: true },
        headless: { type: 'boolean', description: '默认 true = 无头浏览器', default: true },
        timeoutMs: {
          type: 'number',
          description: '等待运行结束的超时（毫秒），默认 300000（5 分钟）',
          default: 300000
        }
      }
    }
  },
  {
    name: 'stop_run',
    title: '停止运行',
    description: '停止一次进行中的运行。ok=false 且 reason=already-finished 表示它早已结束。',
    inputSchema: {
      type: 'object',
      properties: { runId: { type: 'string' } },
      required: ['runId']
    }
  }
]

/* ---------------- 工具执行 ---------------- */

const TERMINAL_STATUSES: RunStatus[] = ['success', 'failed', 'stopped']
const RUN_POLL_MS = 400

interface WorkflowSlim {
  id: string
  name: string
  type: string
  /** 业务目标来自工作流卡片（列表没有独立 description 字段） */
  goal: string | null
  targetUrl: string | null
  tags: string[]
  folder: string | null
  nodeCount: number
  updatedAt: string
}

function slimWorkflows(): WorkflowSlim[] {
  return (workflowDao.summaries(false, 'all') as WorkflowSummary[]).map((s) => ({
    id: s.id,
    name: s.name,
    type: s.type,
    goal: s.card?.goal ?? null,
    targetUrl: s.targetUrl,
    tags: s.tags,
    folder: s.folder,
    nodeCount: s.nodeCount,
    updatedAt: s.updatedAt
  }))
}

function slimProjects(): Array<
  Pick<Project, 'id' | 'name' | 'status' | 'scheduleArmed' | 'nextRunAt' | 'lastRunAt' | 'updatedAt'>
> {
  return projectDao.all().map((p) => ({
    id: p.id,
    name: p.name,
    status: p.status,
    scheduleArmed: p.scheduleArmed,
    nextRunAt: p.nextRunAt,
    lastRunAt: p.lastRunAt,
    updatedAt: p.updatedAt
  }))
}

/** 按名称解析工作流：精确 → 不区分大小写相等 → 唯一包含；歧义直接报错并列出候选 */
function resolveWorkflowByName(name: string): WorkflowSlim {
  const list = slimWorkflows()
  const exact = list.filter((w) => w.name === name)
  const fold = (s: string) => s.trim().toLowerCase()
  const ci = exact.length ? exact : list.filter((w) => fold(w.name) === fold(name))
  const hit = ci.length ? ci : list.filter((w) => fold(w.name).includes(fold(name)))
  if (hit.length === 1) return hit[0]
  if (hit.length === 0) {
    throw new Error('找不到名称为「' + name + '」的工作流。先用 list_workflows 查看可用的工作流。')
  }
  const candidates = hit
    .slice(0, 8)
    .map((w) => w.name + '（' + w.id + '）')
    .join('、')
  throw new Error('「' + name + '」匹配到 ' + hit.length + ' 个工作流，存在歧义：' + candidates + '。请改用 workflowId。')
}

/** 按名称解析项目：与工作流同款三级匹配（精确 → 忽略大小写 → 唯一包含） */
function resolveProjectByName(name: string): Pick<Project, 'id' | 'name'> {
  const list = slimProjects()
  const exact = list.filter((p) => p.name === name)
  const fold = (s: string) => s.trim().toLowerCase()
  const ci = exact.length ? exact : list.filter((p) => fold(p.name) === fold(name))
  const hit = ci.length ? ci : list.filter((p) => fold(p.name).includes(fold(name)))
  if (hit.length === 1) return { id: hit[0].id, name: hit[0].name }
  if (hit.length === 0) {
    throw new Error('找不到名称为「' + name + '」的项目。先用 list_projects 查看可用的项目。')
  }
  const candidates = hit
    .slice(0, 8)
    .map((p) => p.name + '（' + p.id + '）')
    .join('、')
  throw new Error('「' + name + '」匹配到 ' + hit.length + ' 个项目，存在歧义：' + candidates + '。请改用 projectId。')
}

interface RunSummary {
  runId: string
  workflowId: string | null
  workflowName: string | null
  projectId: string | null
  projectName: string | null
  status: RunStatus
  isTest: boolean
  startedAt: string
  endedAt: string | null
  durationMs: number | null
  error: unknown
  nodeOutputs: unknown
  nodeStatuses: unknown
}

/** list_runs 用的瘦行：runDao.query 本就不带 context_json（大字段），error 截断防个别巨型错误串 */
interface RunSlim {
  runId: string
  workflowId: string | null
  workflowName: string | null
  projectId: string | null
  projectName: string | null
  trigger: string
  status: RunStatus
  isTest: boolean
  startedAt: string
  endedAt: string | null
  durationMs: number | null
  error: unknown
}

function slimRun(record: RunRecord): RunSlim {
  return {
    runId: record.id,
    workflowId: record.workflowId,
    workflowName: record.workflowName,
    projectId: record.projectId,
    projectName: record.projectName,
    trigger: record.trigger,
    status: record.status,
    isTest: record.isTest,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    durationMs: record.durationMs,
    error: compactValue(record.error).value
  }
}

function runSummary(record: RunRecord): RunSummary {
  const context = (record.context ?? {}) as Record<string, unknown>
  const outputs = compactValue(context.nodeOutputs ?? null)
  const statuses = compactValue(context.nodeStatuses ?? null)
  return {
    runId: record.id,
    workflowId: record.workflowId,
    workflowName: record.workflowName,
    projectId: record.projectId,
    projectName: record.projectName,
    status: record.status,
    isTest: record.isTest,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    durationMs: record.durationMs,
    error: record.error,
    nodeOutputs: outputs.value,
    nodeStatuses: statuses.value
  }
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitForRun(runId: string, timeoutMs: number): Promise<RunRecord> {
  const deadline = Date.now() + Math.max(1000, timeoutMs)
  for (;;) {
    const record = runDao.get(runId)
    if (record) {
      if (TERMINAL_STATUSES.includes(record.status)) return record
      if (Date.now() >= deadline) return record
    } else if (Date.now() >= deadline) {
      throw new Error('运行 ' + runId + ' 不存在（可能已被清理）')
    }
    await wait(RUN_POLL_MS)
  }
}

/** run_workflow / run_project 公共路径：启动 → 轮询到终态（或超时返回当前快照） */
async function startAndAwait(
  payload: {
    workflowId?: string
    projectId?: string
    input?: unknown
    isTest: boolean
    headless: boolean
  },
  timeoutMs: number
): Promise<RunRecord> {
  const { runId } = runService.start({ trigger: 'manual', ...payload })
  return waitForRun(runId, timeoutMs)
}

async function callTool(name: string, args: Record<string, unknown> | undefined): Promise<McpToolResult> {
  try {
    switch (name) {
      case 'list_workflows': {
        const query = typeof args?.query === 'string' ? args.query.trim().toLowerCase() : ''
        const list = slimWorkflows().filter((w) => {
          if (!query) return true
          return (
            w.name.toLowerCase().includes(query) ||
            (w.goal ?? '').toLowerCase().includes(query) ||
            w.tags.some((tag) => tag.toLowerCase().includes(query))
          )
        })
        return textResult({ total: list.length, workflows: list })
      }

      case 'get_workflow': {
        const workflowId = typeof args?.workflowId === 'string' ? args.workflowId : ''
        const wfName = typeof args?.name === 'string' ? args.name : ''
        if (!workflowId && !wfName) throw new Error('workflowId 与 name 至少提供一个')
        const target = workflowId
          ? slimWorkflows().find((w) => w.id === workflowId)
          : resolveWorkflowByName(wfName)
        if (!target) throw new Error('找不到工作流 ' + workflowId + '。先用 list_workflows 查看可用的工作流。')
        const full = workflowDao.get(target.id)
        if (!full) throw new Error('工作流 ' + target.id + ' 存在但读取详情失败')
        const draft = compactValue(full.draft)
        return textResult({
          id: full.id,
          name: full.name,
          type: full.type,
          description: full.description,
          goal: target.goal,
          tags: full.tags,
          folder: full.folder,
          targetUrl: full.targetUrl,
          nodeCount: target.nodeCount,
          updatedAt: target.updatedAt,
          draft: draft.value,
          draftTruncated: draft.truncated
        })
      }

      case 'run_workflow': {
        const workflowId = typeof args?.workflowId === 'string' ? args.workflowId : ''
        const wfName = typeof args?.name === 'string' ? args.name : ''
        if (!workflowId && !wfName) throw new Error('workflowId 与 name 至少提供一个')
        const target = workflowId
          ? slimWorkflows().find((w) => w.id === workflowId)
          : resolveWorkflowByName(wfName)
        if (!target) throw new Error('找不到工作流 ' + workflowId + '。先用 list_workflows 查看可用的工作流。')
        const isTest = args?.isTest === undefined ? true : Boolean(args.isTest)
        const headless = args?.headless === undefined ? true : Boolean(args.headless)
        const timeoutMs = typeof args?.timeoutMs === 'number' ? args.timeoutMs : 300_000
        const record = await startAndAwait(
          { workflowId: target.id, input: args?.input, isTest, headless },
          timeoutMs
        )
        return textResult(runSummary(record), record.status !== 'success')
      }

      case 'run_project': {
        const projectId = typeof args?.projectId === 'string' ? args.projectId : ''
        const pName = typeof args?.name === 'string' ? args.name : ''
        if (!projectId && !pName) throw new Error('projectId 与 name 至少提供一个')
        const target = projectId
          ? slimProjects().find((p) => p.id === projectId)
          : resolveProjectByName(pName)
        if (!target) throw new Error('找不到项目 ' + projectId + '。先用 list_projects 查看可用的项目。')
        const isTest = args?.isTest === undefined ? true : Boolean(args.isTest)
        const headless = args?.headless === undefined ? true : Boolean(args.headless)
        const timeoutMs = typeof args?.timeoutMs === 'number' ? args.timeoutMs : 300_000
        const record = await startAndAwait(
          { projectId: target.id, input: args?.input, isTest, headless },
          timeoutMs
        )
        return textResult(runSummary(record), record.status !== 'success')
      }

      case 'list_runs': {
        const workflowId = typeof args?.workflowId === 'string' ? args.workflowId : undefined
        const projectId = typeof args?.projectId === 'string' ? args.projectId : undefined
        const status = typeof args?.status === 'string' ? (args.status as RunStatus) : undefined
        const onlyFailures = args?.onlyFailures === true
        const isTest = args?.isTest === undefined ? null : Boolean(args.isTest)
        const limit = Math.min(20, Math.max(1, typeof args?.limit === 'number' ? Math.floor(args.limit) : 10))
        const { items, total } = runDao.query({
          status: status ?? 'all',
          workflowId,
          projectId,
          onlyFailures,
          isTest,
          limit,
          offset: 0
        })
        return textResult({ total, runs: items.map(slimRun) })
      }

      case 'get_run': {
        const runId = typeof args?.runId === 'string' ? args.runId : ''
        if (!runId) throw new Error('缺少 runId')
        const record = runDao.get(runId)
        if (!record) throw new Error('运行 ' + runId + ' 不存在')
        return textResult(runSummary(record))
      }

      case 'list_projects': {
        const list = slimProjects()
        return textResult({ total: list.length, projects: list })
      }

      case 'stop_run': {
        const runId = typeof args?.runId === 'string' ? args.runId : ''
        if (!runId) throw new Error('缺少 runId')
        return textResult(runService.stop(runId))
      }

      default:
        // 协议层对未知工具另有 JSON-RPC 错误兜底，这里正常不会走到
        return textResult({ error: '未知工具：' + name }, true)
    }
  } catch (error) {
    // 工具执行失败按 MCP 规范以 isError 结果返回（不是协议错误），消息留给 LLM 阅读
    return textResult({ error: error instanceof Error ? error.message : String(error) }, true)
  }
}

/* ---------------- stdio 桥（stdio-only 客户端用） ---------------- */

const BRIDGE_FILE = 'mcp-stdio-bridge.mjs'

function bridgeScript(): string {
  return [
    '#!/usr/bin/env node',
    '// FlowPilot MCP stdio 桥：stdin/stdout JSON-RPC <-> 本机 Streamable HTTP 端点。',
    '// 端口与令牌经环境变量注入（见 FlowPilot 设置页的连接指引）。',
    "import { createInterface } from 'node:readline'",
    "import { request } from 'node:http'",
    'const PORT = Number(process.env.FLOWPILOT_MCP_PORT || 0)',
    "const TOKEN = process.env.FLOWPILOT_MCP_TOKEN || ''",
    'function post(body) {',
    '  return new Promise((resolve, reject) => {',
    '    const data = Buffer.from(JSON.stringify(body), "utf8")',
    '    const req = request(',
    '      { host: "127.0.0.1", port: PORT, path: "/mcp", method: "POST",',
    '        headers: { "content-type": "application/json", "accept": "application/json, text/event-stream",',
    '          "authorization": "Bearer " + TOKEN, "content-length": data.length } },',
    '      (res) => {',
    '        const chunks = []',
    '        res.on("data", (c) => chunks.push(c))',
    '        res.on("end", () => resolve({ status: res.statusCode, raw: Buffer.concat(chunks).toString("utf8") }))',
    '      }',
    '    )',
    '    req.on("error", reject)',
    '    req.end(data)',
    '  })',
    '}',
    'function reply(message, payload) {',
    '  const id = Array.isArray(message) ? null : message && message.id !== undefined ? message.id : null',
    '  process.stdout.write(JSON.stringify(Object.assign({ jsonrpc: "2.0", id }, payload)) + "\\n")',
    '}',
    'const rl = createInterface({ input: process.stdin })',
    'rl.on("line", async (line) => {',
    '  const text = line.trim()',
    '  if (!text) return',
    '  let message',
    '  try { message = JSON.parse(text) } catch { return }',
    '  if (!PORT) {',
    '    reply(message, { error: { code: -32603, message: "缺少 FLOWPILOT_MCP_PORT 环境变量" } })',
    '    return',
    '  }',
    '  try {',
    '    const { status, raw } = await post(message)',
    '    const trimmed = raw.trim()',
    '    if (trimmed) process.stdout.write(trimmed + "\\n")',
    '    else if (status !== 202) reply(message, { error: { code: -32603, message: "HTTP " + status } })',
    '  } catch (error) {',
    '    reply(message, { error: { code: -32603, message: String((error && error.message) || error) } })',
    '  }',
    '})',
    ''
  ].join('\n')
}

/** 桥脚本写到 userData（运行时生成，打包无需带资源）；幂等覆盖 */
function ensureBridge(): string {
  const dir = app.getPath('userData')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, BRIDGE_FILE)
  writeFileSync(path, bridgeScript(), 'utf8')
  return path
}

/* ---------------- HTTP 服务器 ---------------- */

let server: Server | null = null
let boundPort: number | null = null
let lastError: string | null = null

function corsHeaders(res: ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, DELETE, OPTIONS')
  res.setHeader(
    'Access-Control-Allow-Headers',
    'content-type, authorization, mcp-session-id, mcp-protocol-version, last-event-id'
  )
  res.setHeader('Access-Control-Expose-Headers', 'mcp-session-id')
}

function currentMcp(): McpSettings {
  return getSettings().mcp
}

function readBody(req: IncomingMessage, limit = 10 * 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(body)
}

async function handlePost(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const mcp = currentMcp()
  const auth = req.headers.authorization ?? ''
  if (auth !== 'Bearer ' + mcp.token) {
    corsHeaders(res)
    sendJson(res, 401, {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32001, message: '未授权：请携带 Authorization: Bearer <令牌>（见 FlowPilot 设置页）' }
    })
    return
  }

  const raw = await readBody(req)
  let message: unknown
  try {
    message = JSON.parse(raw)
  } catch {
    corsHeaders(res)
    sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON 解析失败' } })
    return
  }

  const responses = await dispatchJsonRpc(message, {
    serverInfo: { name: 'flowpilot', title: 'FlowPilot', version: app.getVersion() },
    instructions:
      'FlowPilot 是本机的网页自动化工作流平台。用 list_workflows 查看可用工作流，' +
      '用 get_workflow 读取某个工作流的画布结构，用 run_workflow 运行（默认测试运行）并用 get_run 跟进；' +
      'list_runs 可按工作流/项目过滤运行历史排查失败。项目画布见 list_projects，' +
      '用 run_project 运行整个编排（多工作流串联）。',
    listTools: () => TOOL_DEFS,
    callTool
  })

  corsHeaders(res)
  if (!responses.length) {
    // 全部是通知（notifications/initialized 等）：无应答体
    res.writeHead(202)
    res.end()
    return
  }
  if (Array.isArray(message)) {
    // 批量消息按 JSON-RPC 规范回数组
    sendJson(res, 200, responses)
    return
  }
  sendJson(res, 200, responses[0])
}

function startHttp(port: number): void {
  const next = createServer((req, res) => {
    const url = (req.url ?? '').split('?')[0]
    if (req.method === 'OPTIONS') {
      corsHeaders(res)
      res.writeHead(204)
      res.end()
      return
    }
    if (url !== '/mcp') {
      corsHeaders(res)
      sendJson(res, 404, { error: 'Not Found' })
      return
    }
    if (req.method === 'POST') {
      void handlePost(req, res).catch((error) => {
        mainLog.error('MCP 请求处理失败', error)
        if (!res.headersSent) {
          corsHeaders(res)
          sendJson(res, 500, {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32603, message: error instanceof Error ? error.message : String(error) }
          })
        }
      })
      return
    }
    // Streamable HTTP 允许 GET 挂 SSE 流（服务器主动推送）；本服务器无主动推送需求，
    // 按规范回 405 表示「不接受该方式」，客户端继续用 POST 即可。
    corsHeaders(res)
    res.setHeader('Allow', 'POST, OPTIONS')
    sendJson(res, 405, { error: 'Method Not Allowed（本服务器为无状态端点，仅接受 POST）' })
  })

  next.on('error', (error) => {
    lastError = error instanceof Error ? error.message : String(error)
    mainLog.error('MCP 服务器错误', error)
  })

  next.listen(port, '127.0.0.1', () => {
    server = next
    boundPort = port
    lastError = null
    ensureBridge()
    mainLog.info('MCP 服务器已启动：http://127.0.0.1:' + port + '/mcp')
  })
}

function stopHttp(): void {
  if (!server) {
    boundPort = null
    return
  }
  const closing = server
  server = null
  boundPort = null
  try {
    closing.close()
  } catch {
    // 已关闭/未监听时忽略
  }
}

/* ---------------- 生命周期 ---------------- */

function newToken(): string {
  return randomBytes(24).toString('hex')
}

export const mcpService = {
  /**
   * 应用设置 → 服务器期望状态（设置保存 / 启动 / 导入后都会进来）。
   * 令牌为空且启用时：生成并持久化（updateSettings 会再次广播，UI 即时拿到新令牌）。
   */
  applySettings(next?: ReturnType<typeof getSettings>): void {
    const settings = next ?? getSettings()
    const mcp = settings.mcp
    if (!mcp?.enabled) {
      stopHttp()
      lastError = null
      return
    }
    if (!mcp.token) {
      const token = newToken()
      updateSettings({ mcp: { ...mcp, token } })
      // 令牌生成后用最新设置继续走启停判断
      this.applySettings(getSettings())
      return
    }
    if (server && boundPort === mcp.port) return
    stopHttp()
    startHttp(mcp.port)
  },

  /** 实时状态（设置页徽标 + 连接指引，经 app:info 下发） */
  status(): McpStatus {
    const mcp = currentMcp()
    const running = Boolean(server)
    // 桥脚本幂等生成（很小的静态文件）：客户端照指引配置前文件必须已存在
    let bridge = ''
    try {
      bridge = ensureBridge()
    } catch (error) {
      mainLog.error('MCP 桥脚本生成失败', error)
    }
    return {
      enabled: mcp?.enabled ?? false,
      running,
      port: mcp?.port ?? 0,
      url: running && boundPort ? 'http://127.0.0.1:' + boundPort + '/mcp' : null,
      error: lastError,
      bridgePath: bridge
    }
  },

  /** 退出前关闭监听（同步，不必等待回调） */
  stop(): void {
    stopHttp()
  }
}
