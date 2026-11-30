/**
 * AI 工具循环（P0 agent 化核心）：生成工作流前，模型可先调用一组只读工具
 * 收集信息（查工作流库 / 查运行历史），再输出最终 JSON。
 *
 * 设计要点：
 *  - 纯 JSON 决策协议（{"tool":name,"args":{}}）：不依赖 OpenAI function calling，
 *    各类 OpenAI 兼容中转零兼容风险；
 *  - 只读工具，语义与 MCP 服务对齐（compact 截断、名称三级匹配同款实现）；
 *  - 工具执行失败不抛异常：错误文本作为工具结果返回给模型，由模型自行调整；
 *  - 本模块不感知聊天协议细节（消息组装/轮次控制属 ai-workflow.service）。
 */
import type { RunRecord, WorkflowSummary } from '@shared/types'
import { workflowDao } from '../store/dao/workflow.dao'
import { runDao } from '../store/dao/run.dao'
import { mainLog } from '../utils/logger'

/** 工具循环轮次上限：防止模型无限追问工具把一次生成拖成分钟级 */
export const MAX_TOOL_ROUNDS = 4

/* ---------------- 值压紧（与 MCP 服务同款实现） ---------------- */

const MAX_FIELD_CHARS = 24_000

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? 'null'
  } catch {
    return String(value)
  }
}

function compactValue(value: unknown, maxChars = MAX_FIELD_CHARS): { value: unknown; truncated: boolean } {
  const json = safeStringify(value)
  if (json.length <= maxChars) return { value, truncated: false }
  return { value: json.slice(0, maxChars) + '…（已截断，原始 ' + json.length + ' 字符）', truncated: true }
}

/* ---------------- 数据投影（与 MCP 服务同款实现） ---------------- */

interface WorkflowSlim {
  id: string
  name: string
  type: string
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

/** list_runs 用的瘦行：runDao.query 本就不带 context_json（大字段），error 截断防巨型错误串 */
function slimRun(record: RunRecord): Record<string, unknown> {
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

/** get_run 的全量视图：节点输出/状态是潜在巨字段，compact 截断 */
function runSummaryOf(record: RunRecord): Record<string, unknown> {
  const context = (record.context ?? {}) as Record<string, unknown>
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
    nodeOutputs: compactValue(context.nodeOutputs ?? null).value,
    nodeStatuses: compactValue(context.nodeStatuses ?? null).value
  }
}

/* ---------------- 工具定义（单一事实源：prompt 清单与执行分发都从这里生成） ---------------- */

interface AiToolDef {
  name: string
  signature: string
  description: string
}

export const AI_TOOL_DEFS: AiToolDef[] = [
  {
    name: 'list_workflows',
    signature: 'list_workflows {"query": "可选过滤词"}',
    description:
      '列出工作流库里的工作流（id / 名称 / 类型 / 业务说明 / 节点数），过滤词匹配名称、说明或标签（不区分大小写）'
  },
  {
    name: 'get_workflow',
    signature: 'get_workflow {"workflowId": "…" 或 "name": "…"}',
    description: '读取一个工作流的详情与画布 JSON（节点、连线、节点 config），用于在修改或编排前理解现有流程'
  },
  {
    name: 'list_runs',
    signature:
      'list_runs {"workflowId": "…" 或 "projectId": "…", "status": "可选状态过滤", "onlyFailures": true, "limit": 10}',
    description: '按工作流或项目过滤运行历史（最近在前，最多 20 条），用于排查「最近几次为什么失败」；不含节点输出明细'
  },
  {
    name: 'get_run',
    signature: 'get_run {"runId": "…"}',
    description: '查询一次运行的最终状态、耗时、错误与各节点输出'
  }
]

const TOOL_NAMES = new Set(AI_TOOL_DEFS.map((t) => t.name))

export const TOOLS_PROMPT = [
  '## 前置工具（可选）',
  '',
  '输出最终 JSON 前，你可以调用只读工具查询用户的工作流库与运行历史。典型场景：用户提到某个已有流程/某次运行、要求基于现状修改、询问库里有什么。纯本地加工且不涉及任何外部接口时不要调用工具，直接输出最终 JSON。',
  '',
  '需要调用工具时，每轮输出且只输出一个 JSON 对象：',
  '{"tool": "工具名", "args": {参数}}',
  '系统会执行工具并把结果作为下一条用户消息返回给你，然后你再决策（继续调用下一个工具，或输出最终 JSON）。',
  '',
  '可用工具：',
  ...AI_TOOL_DEFS.map((t) => '- ' + t.signature + '　' + t.description),
  '',
  '规则：',
  '- 硬性规则：只要涉及具体外部平台/API（用户给了 URL、点名平台、要求数据请求/调用接口/获取某平台的数据），必须先 list_workflows 查库里有没有同类工作流；有用同类工作流就必须 get_workflow 读它的草稿，照抄里面的真实接口地址（含 /v3/ 这类版本路径）、请求方法、鉴权头键名和参数结构。禁止凭记忆或官网页面路径编造 API 地址/方法/请求头——用户给的网页 URL 不等于接口地址。',
  '- 库里确实没有同类工作流时，也要在 summary 里写明「接口地址/方法按用户描述推断，需与实际接口文档核对」，不得伪装成已验证。',
  '- 每轮只能调用一个工具；最多连续调用 4 轮，信息足够后立即输出最终 JSON（完整工作流定义，或纯提问时 {"reply": "…"}）',
  '- workflowId 与 name 同时给出时优先 workflowId；name 按「精确 → 忽略大小写 → 唯一包含」匹配，歧义时系统会列出候选',
  '- 不要调用不存在的工具、不要虚构工具结果；工具报错时先检查参数（例如先用 list_workflows 拿到 id 再重试）或放弃工具直接回答',
  '- 工具结果可能因体积被截断，截断标记只代表展示省略，不代表数据损坏'
].join('\n')

/* ---------------- 探测触发与决策解析（纯函数，供测试直测） ---------------- */

/**
 * 是否进入工具探测阶段：信息可能不足的场景才启用——
 * 多轮对话（history>=2）、关联项目、选中已有草稿/卡片，
 * 以及首轮的诊断类问题或具体外部 API / 数据请求。
 *
 * 首轮为什么也要查：
 * - 诊断类：失败/报错/为什么…—— 答案来自运行记录；
 * - 外部 API 类：给了 URL、点名平台、要「数据请求 / 获取某表数据 / 调用接口」——
 *   答案来自库内同类工作流（真实接口路径/方法/鉴权头）。不查就只能凭记忆编造，
 *   这正是「AI 生成的简单数据请求全部 405」的根因。
 * 纯本地加工（如写个数组去重脚本）首轮零开销，直接进生成循环。
 */
const LOOKUP_WHEN_ASKED =
  /失败|报错|出错|诊断|排查|修不好|运行记录|上次运行|卡住|为什么.{0,12}(不|没|错)|https?:\/\/|\bapi\b|接口|数据请求|获取.{0,12}(数据|信息|列表|字段|列)|抓取|调用.{0,12}(接口|服务)|参考.{0,12}(流程|工作流)|复用.{0,12}(流程|工作流)|照抄.{0,12}(流程|工作流)|库里.{0,12}(流程|工作流)|已有的?流程|现有的?流程|按之前|同上/i

export function shouldProbeTools(payload: {
  history?: unknown[]
  projectId?: string
  currentGraph?: { nodes: unknown[] } | null
  /** 本轮用户原话：首轮问「为什么失败」/给了外部 API 地址时也要查库 */
  question?: string
}): boolean {
  const historyLen = Array.isArray(payload.history) ? payload.history.length : 0
  if (historyLen >= 2 || payload.projectId || payload.currentGraph?.nodes.length) return true
  return LOOKUP_WHEN_ASKED.test(payload.question ?? '')
}

/**
 * 从模型输出解析工具决策：{"tool": 名, "args": {...}}。
 * 工具名必须在可用清单内才算决策；其余形态（最终工作流 JSON / 直答 / 乱写）返回 null，
 * 由调用方按「模型直接给出了最终答案或输出不可解析」处理（宽容降级）。
 */
export function extractToolDecision(raw: Record<string, unknown>): { name: string; args: Record<string, unknown> } | null {
  const name = raw.tool
  if (typeof name !== 'string' || !TOOL_NAMES.has(name.trim())) return null
  const args =
    raw.args && typeof raw.args === 'object' && !Array.isArray(raw.args) ? (raw.args as Record<string, unknown>) : {}
  return { name: name.trim(), args }
}

/* ---------------- 工具执行 ---------------- */

export interface AiToolOutcome {
  /** false = 工具报错（result 里带错误说明，模型据此调整） */
  ok: boolean
  result: unknown
  /** 给渲染层工具步骤卡的一句话摘要 */
  summary: string
}

/** 参数宽容读取：模型偶尔会把 id 写成数字 */
function strArg(args: Record<string, unknown>, key: string): string {
  const v = args[key]
  if (typeof v === 'string') return v
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  return ''
}

export async function executeAiTool(name: string, args: Record<string, unknown>): Promise<AiToolOutcome> {
  try {
    switch (name) {
      case 'list_workflows': {
        const query = strArg(args, 'query').trim().toLowerCase()
        const list = slimWorkflows().filter((w) => {
          if (!query) return true
          return (
            w.name.toLowerCase().includes(query) ||
            (w.goal ?? '').toLowerCase().includes(query) ||
            w.tags.some((tag) => tag.toLowerCase().includes(query))
          )
        })
        return {
          ok: true,
          result: { total: list.length, workflows: list },
          summary: (query ? `按「${strArg(args, 'query').trim()}」过滤出 ` : '列出 ') + list.length + ' 个工作流'
        }
      }

      case 'get_workflow': {
        const workflowId = strArg(args, 'workflowId')
        const wfName = strArg(args, 'name')
        if (!workflowId && !wfName) throw new Error('workflowId 与 name 至少提供一个')
        const target = workflowId ? slimWorkflows().find((w) => w.id === workflowId) : resolveWorkflowByName(wfName)
        if (!target) throw new Error('找不到工作流 ' + workflowId + '。先用 list_workflows 查看可用的工作流。')
        const full = workflowDao.get(target.id)
        if (!full) throw new Error('工作流 ' + target.id + ' 存在但读取详情失败')
        const draft = compactValue(full.draft)
        return {
          ok: true,
          result: {
            id: full.id,
            name: full.name,
            type: full.type,
            description: full.description,
            goal: target.goal,
            tags: full.tags,
            nodeCount: target.nodeCount,
            updatedAt: target.updatedAt,
            draft: draft.value,
            draftTruncated: draft.truncated
          },
          summary: '查看工作流「' + full.name + '」详情'
        }
      }

      case 'list_runs': {
        const workflowId = strArg(args, 'workflowId') || undefined
        const projectId = strArg(args, 'projectId') || undefined
        const statusArg = strArg(args, 'status')
        const status = ['success', 'failed', 'stopped'].includes(statusArg)
          ? (statusArg as 'success' | 'failed' | 'stopped')
          : undefined
        const onlyFailures = args.onlyFailures === true
        const limit = Math.min(20, Math.max(1, typeof args.limit === 'number' ? Math.floor(args.limit) : 10))
        const { items, total } = runDao.query({
          status: status ?? 'all',
          workflowId,
          projectId,
          onlyFailures,
          isTest: null,
          limit,
          offset: 0
        })
        const bits = ['查询运行记录 ' + total + ' 条']
        if (onlyFailures) bits.push('（仅失败）')
        if (status) bits.push('（状态 ' + status + '）')
        return { ok: true, result: { total, runs: items.map(slimRun) }, summary: bits.join('') }
      }

      case 'get_run': {
        const runId = strArg(args, 'runId')
        if (!runId) throw new Error('缺少 runId')
        const record = runDao.get(runId)
        if (!record) throw new Error('运行 ' + runId + ' 不存在（可能已被清理）')
        return {
          ok: true,
          result: runSummaryOf(record),
          summary: '查询运行 ' + runId.slice(0, 8) + '…：' + record.status
        }
      }

      default:
        return { ok: false, result: { error: '未知工具 ' + name }, summary: '未知工具 ' + name }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    mainLog.info('[ai-tools] ' + name + ' 执行失败：' + message)
    return { ok: false, result: { error: message }, summary: name + ' 失败：' + message }
  }
}
