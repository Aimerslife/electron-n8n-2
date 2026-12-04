/**
 * AI 工作流生成服务：自然语言 → 合法工作流图。
 *
 * 与选择器修复（ai.service）同一套信任模型：模型输出一律不直接落库，
 * 必须经过本服务的规范化与校验 ——
 *  1. 节点用 createNodeFromSpec 补全端口与默认配置（模型只描述「想要什么」，形状由 spec 保证）；
 *  2. 连线复用 port.ts 的 checkConnection（any 互通 / object-array 同族 / 其余同型）+ 环检测；
 *  3. 校验失败把错误清单喂回模型重试一次（MAX_ATTEMPTS），两轮仍失败则把问题清单抛给用户。
 * 因此渲染层拿到结果即可直接 saveGraph，无需二次校验。
 */
import type {
  AiAskContextPayload,
  AiCanvasModifyResult,
  AiChatReply,
  AiChatUsage,
  AiDiagnosePayload,
  AiEnhancePayload,
  AiGenerateWorkflowPayload,
  AiModifyCanvasPayload,
  AiRepairPayload,
  AiSummarizeHistoryPayload,
  AiWorkflowResult,
  AiWorkflowTurn
} from '@shared/api'
import { createNodeFromSpec, getNodeSpec } from '@shared/node-spec'
import type { NodeFieldSpec, NodeSpec } from '@shared/node-spec'
import {
  checkConnection,
  controlPorts,
  deriveWorkflowPorts,
  findCyclicNodes
} from '@shared/port'
import { zWorkflowType } from '@shared/schemas'
import type {
  ProjectCanvas,
  ProjectCanvasNode,
  WorkflowCardStep,
  WorkflowEdge,
  WorkflowGraph,
  WorkflowNode,
  WorkflowType
} from '@shared/types'
import { EVENT_CH } from '@shared/channels'
import { broadcastToWindows } from '../utils/ipc-broadcast'
import { runDao } from '../store/dao/run.dao'
import { projectDao } from '../store/dao/project.dao'
import { workflowDao } from '../store/dao/workflow.dao'
import { buildProjectKnowledgeText, collectReferencedWorkflowIds } from './ai-knowledge'
import {
  aiConfigured,
  broadcastAiNotice,
  chatCompletion,
  type ChatDelta,
  type ChatMessage
} from './ai.service'
import { turnToChatMessage } from './ai-vision'
import { REPAIR_SYSTEM_PROMPT, SYSTEM_PROMPT, extractDirectReply } from './ai-prompt'
import {
  MAX_TOOL_ROUNDS,
  TOOLS_PROMPT,
  executeAiTool,
  extractToolDecision,
  shouldProbeTools
} from './ai-tools'
import { listGlobalEnvVars } from './env-vars.service'

/** 第一次输出不合规格时，把错误清单喂回去重试的次数 */
const MAX_ATTEMPTS = 2
/** 生成是长输出任务（一张完整图 + 说明），给足超时 */
/** 整个请求（含流式读取）的硬上限；推理型模型深度思考+长输出动辄超过 2 分钟，放宽到 5 分钟 */
const CHAT_TIMEOUT_MS = 300_000
/** 单节点 config 的字段值过长视为模型失控输出（正常配置不会写几百 KB） */
const MAX_CONFIG_JSON_LENGTH = 20_000

type NormalizeResult = { ok: true; value: AiWorkflowResult } | { ok: false; errors: string[] }

/** 进行中的聊天生成：requestId → controller，停止按钮据此中止 */
const activeChats = new Map<string, AbortController>()

function broadcastAiDelta(payload: unknown): void {
  broadcastToWindows(EVENT_CH.aiChatDelta, payload)
}

/** 停止按钮入口：中止对应生成。false = 该调用不存在或已结束 */
export function stopChatGeneration(requestId: string): boolean {
  const controller = activeChats.get(requestId)
  if (!controller) return false
  controller.abort()
  return true
}

/**
 * config 精简序列化：给模型看「现有配置」时截断超长字段值（整段代码、base64），
 * 空值直接略过 —— 模型需要知道用户已配置了什么才能保留它们做增量修改，
 * 但不需要为此烧掉几千 token。
 */
function compactConfig(config: Record<string, unknown>, maxChars = 600): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(config)) {
    if (value === undefined || value === null || value === '') continue
    let text: string
    if (typeof value === 'string') text = value
    else {
      try {
        text = JSON.stringify(value)
      } catch {
        continue
      }
    }
    if (text.length > maxChars) text = `${text.slice(0, maxChars)}…（截断，原长 ${text.length} 字符）`
    out[key] = text
  }
  return out
}

/** 把画布现有链路渲染成一段 user 上下文（作为最后一条 user 注入，模型可做增量生成） */
function renderGraphContext(graph: NonNullable<AiGenerateWorkflowPayload['currentGraph']>): string {
  const nodeLines = graph.nodes.map((n) => {
    const config = n.config && Object.keys(n.config).length ? ` config=${JSON.stringify(compactConfig(n.config))}` : ''
    return `- id=${n.id} type=${n.type} name=${n.name}${config}`
  })
  const edgeLines = graph.edges.map(
    (e) => `- ${e.source} → ${e.target}${e.sourceHandle ? ` (sourceHandle=${e.sourceHandle})` : ''}${e.targetHandle ? ` (targetHandle=${e.targetHandle})` : ''}`
  )
  return [
    '【参考：当前画布上已有的链路】',
    ...(nodeLines.length ? ['节点：', ...nodeLines] : []),
    ...(edgeLines.length ? ['连线：', ...edgeLines] : []),
    '用户接下来可能要求调整，也可能只是提问。提问请按直答规则回答；要求调整时输出完整图（未提及的节点与配置原样保留）。'
  ].join('\n')
}

/* ------------------------------------------------------------------ */
/* 模型输出解析                                                          */
/* ------------------------------------------------------------------ */

/** 剥 code fence → 直接 parse → 首尾大括号截取兜底 */
function extractJson(content: string): Record<string, unknown> {
  const fenced = content.match(/```(?:json)?\s*([\s\S]*?)```/)
  const body = (fenced ? fenced[1] : content).trim()
  const tryParse = (text: string): Record<string, unknown> | undefined => {
    try {
      const parsed = JSON.parse(text) as unknown
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : undefined
    } catch {
      return undefined
    }
  }
  const direct = tryParse(body)
  if (direct) return direct
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start >= 0 && end > start) {
    const sliced = tryParse(body.slice(start, end + 1))
    if (sliced) return sliced
  }
  throw new Error('模型输出不是合法 JSON 对象')
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 抽象步骤抽取（弱校验）：steps 是给用户看的卡片内容，模型写得再差也只是「卡片不好看」，
 * 不应该因为它不合法而拒绝整张图 —— 非法项静默丢弃，整体缺失时从节点名兜底生成。
 */
function extractCardSteps(raw: Record<string, unknown>, nodes: WorkflowNode[]): WorkflowCardStep[] {
  const out: WorkflowCardStep[] = []
  const rawSteps = Array.isArray(raw.steps) ? raw.steps : []
  for (const item of rawSteps.slice(0, 30)) {
    if (!isPlainObject(item)) continue
    const title = typeof item.title === 'string' ? item.title.trim().slice(0, 120) : ''
    if (!title) continue
    const detail =
      typeof item.detail === 'string' && item.detail.trim() ? item.detail.trim().slice(0, 2_000) : undefined
    out.push({ id: `step-${out.length + 1}`, title, ...(detail ? { detail } : {}) })
  }
  if (out.length) return out
  return nodes.slice(0, 30).map((node, index) => ({ id: `step-${index + 1}`, title: node.name }))
}

/** 深合并：模型给的 config 覆盖 defaultConfig（嵌套对象如 headers 逐键合并而不是整体替换） */
function deepMerge(
  base: Record<string, unknown>,
  patch: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    const target = out[key]
    out[key] = isPlainObject(value) && isPlainObject(target) ? deepMerge(target, value) : value
  }
  return out
}

/* ------------------------------------------------------------------ */
/* 规范化 + 校验                                                         */
/* ------------------------------------------------------------------ */

/** 下标引用解析：模型可能给数字或数字字符串 */
function parseIndex(value: unknown, length: number): number | null {
  const index = typeof value === 'number' ? value : Number(String(value ?? '').trim())
  if (!Number.isInteger(index) || index < 0 || index >= length) return null
  return index
}

/**
 * 文本类字段兜底：模型偶尔把 text / textarea 字段输出成对象或数字（http 的 body 最典型），
 * 落库前统一序列化为字符串，避免执行器 String() 隐式 toString 成 "[object Object]"。
 */
function normalizeTextFields(fields: NodeFieldSpec[], config: Record<string, unknown>): void {
  const textKinds = new Set(['text', 'textarea', 'code'])
  for (const field of fields) {
    if (!textKinds.has(field.kind)) continue
    const value = config[field.key]
    if (value === undefined || value === null || typeof value === 'string') continue
    try {
      config[field.key] = JSON.stringify(value)
    } catch {
      config[field.key] = String(value)
    }
  }
}

/**
 * 模型省略 sourceHandle 时的语义默认出口：优先 dataType='any' 的业务数据端口。
 * 不能再用 outputs[0] —— http.request 的首出口是 status（number），接到下游
 * 会因 number→any 兼容而静静通过校验，运行时脚本却拿到状态码（生成成功但结果不对）。
 * 分支/循环没有安全默认（true/false、each/done 语义相反），必须显式指定。
 */
function defaultSourceHandle(node: WorkflowNode, edgeIndex: number, errors: string[]): string | undefined {
  if (node.type === 'flow.branch') {
    errors.push(
      `edges[${edgeIndex}] 来自条件分支，必须显式指定 sourceHandle: "true" 或 "false"（省略会被静默当成 true）`
    )
    return undefined
  }
  if (node.type === 'flow.loop') {
    errors.push(
      `edges[${edgeIndex}] 来自循环节点，必须显式指定 sourceHandle: "each"（循环体）或 "done"（循环完成后）`
    )
    return undefined
  }
  const dataPort = node.outputs.find((p) => p.dataType === 'any')
  return (dataPort ?? node.outputs[0])?.key
}

/**
 * config 语义校验：必填非空、枚举合法、未知字段。
 * 这些错误在运行时才暴露（或静默取默认值），必须在生成/修复阶段拦下并喂回模型。
 */
function validateNodeConfig(
  node: WorkflowNode,
  spec: NodeSpec,
  baseConfig: Record<string, unknown>,
  index: number,
  errors: string[]
): void {
  const allowed = new Set([...spec.fields.map((f) => f.key), ...Object.keys(baseConfig)])
  for (const key of Object.keys(node.config)) {
    if (!allowed.has(key)) {
      errors.push(
        `nodes[${index}]（${node.type}）config 出现未知字段 "${key}"（可用：${[...allowed].join('、')}），请检查字段名`
      )
    }
  }
  for (const field of spec.fields) {
    const value = node.config[field.key]
    if (field.required) {
      const empty =
        value === undefined ||
        value === null ||
        (typeof value === 'string' && !value.trim()) ||
        (Array.isArray(value) && value.length === 0)
      if (empty) {
        errors.push(`nodes[${index}]（${node.type}）必填字段 "${field.key}"（${field.label}）不能为空`)
      }
    }
    if (field.options?.length && value !== undefined && value !== null) {
      const values = field.options.map((o) => o.value)
      if (!values.includes(String(value))) {
        errors.push(
          `nodes[${index}]（${node.type}）字段 "${field.key}" 的值 "${String(value)}" 不在可选项 ${values.join('/')} 中`
        )
      }
    }
  }
  // 看着非空但等于模板默认值：运行时必然失败或产出无意义数据
  if (node.type === 'http.request' && typeof node.config.url === 'string' && node.config.url.trim() === 'https://') {
    errors.push(`nodes[${index}]（http.request）url 还是默认值 "https://"，请填真实接口地址`)
  }
  if (node.type === 'browser.goto' && typeof node.config.url === 'string' && node.config.url.trim() === 'https://') {
    errors.push(`nodes[${index}]（打开网页）url 还是默认值 "https://"，请填真实网址`)
  }
  if (
    node.type === 'script.js' &&
    typeof node.config.code === 'string' &&
    node.config.code.trim() === String(baseConfig.code ?? '').trim()
  ) {
    errors.push(`nodes[${index}]（JS 数据加工）code 还是默认示例，请写实际业务脚本`)
  }
  // spec 未声明 fields 但运行时必需的子工作流引用
  if (node.type === 'flow.workflow' && !String(node.config.workflowId ?? '').trim()) {
    errors.push(`nodes[${index}]（调用工作流）缺少 workflowId，请指定要调用的工作流`)
  }
  // 循环的 items 是 JS 表达式，运行时明确拒绝 {{ }} 模板语法
  if (node.type === 'flow.loop' && typeof node.config.items === 'string' && node.config.items.includes('{{')) {
    errors.push(`nodes[${index}]（循环）items 是 JS 表达式，不要用 {{ }} 模板语法（写 run.list，不要写 {{run.list}}）`)
  }
}

/**
 * 模型原始输出 → 合法图。任何一步不符合都收集成错误清单（喂回模型可读懂的中文），
 * 绝不部分成功 —— 一张「半合法」的图落到画布上比明确报错更伤用户。
 */
export function normalizeWorkflow(raw: Record<string, unknown>): NormalizeResult {
  const errors: string[] = []

  const typeParse = zWorkflowType.safeParse(raw.type)
  if (!typeParse.success) {
    errors.push('type 必须是 "page" / "http" / "script" 之一')
    return { ok: false, errors }
  }
  const workflowType: WorkflowType = typeParse.data

  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 60) : ''
  if (!name) errors.push('缺少工作流名称 name（20 字内中文）')
  const summary = typeof raw.summary === 'string' && raw.summary.trim() ? raw.summary.trim() : ''
  if (!summary) errors.push('缺少实现思路说明 summary')

  if (!Array.isArray(raw.nodes) || raw.nodes.length === 0) {
    errors.push('nodes 不能为空（至少要有一个节点）')
    return { ok: false, errors }
  }
  if (raw.nodes.length > 50) {
    errors.push(`nodes 数量过多（${raw.nodes.length}），一次生成不应超过 50 个节点`)
    return { ok: false, errors }
  }

  const nodes: WorkflowNode[] = []
  raw.nodes.forEach((item, index) => {
    if (!isPlainObject(item)) {
      errors.push(`nodes[${index}] 不是对象`)
      return
    }
    const nodeType = String(item.type ?? '')
    const spec = getNodeSpec(nodeType)
    if (!spec) {
      errors.push(`nodes[${index}].type "${nodeType}" 不在可用节点清单里`)
      return
    }
    if (!spec.supportedIn.includes(workflowType)) {
      errors.push(
        `nodes[${index}] 类型为 "${nodeType}" 的节点不适用于 ${workflowType} 型工作流（适用：${spec.supportedIn.join('/')}）`
      )
      return
    }
    const base = createNodeFromSpec(nodeType, { x: 0, y: 0 })
    const config =
      isPlainObject(item.config) && Object.keys(item.config).length
        ? deepMerge(base.config, item.config)
        : base.config
    normalizeTextFields(spec.fields, config)
    validateNodeConfig({ ...base, config }, spec, base.config, index, errors)
    if (JSON.stringify(config).length > MAX_CONFIG_JSON_LENGTH) {
      errors.push(`nodes[${index}]（${nodeType}）的 config 过大，请精简字段值`)
      return
    }
    nodes.push({
      ...base,
      name: typeof item.name === 'string' && item.name.trim() ? item.name.trim().slice(0, 40) : spec.label,
      config
    })
  })
  if (nodes.length !== raw.nodes.length) return { ok: false, errors }
  if (!nodes.length) {
    errors.push('没有可用的合法节点')
    return { ok: false, errors }
  }

  // 连线：下标 → 端口解析 → 兼容校验 → 环检测
  const edges: WorkflowEdge[] = []
  const rawEdges = Array.isArray(raw.edges) ? raw.edges : []
  rawEdges.forEach((item, index) => {
    if (!isPlainObject(item)) {
      errors.push(`edges[${index}] 不是对象`)
      return
    }
    const source = parseIndex(item.source, nodes.length)
    const target = parseIndex(item.target, nodes.length)
    if (source === null || target === null) {
      errors.push(`edges[${index}].source/target 必须是 nodes 数组的有效下标（0..${nodes.length - 1}）`)
      return
    }
    const sourceNode = nodes[source]
    const targetNode = nodes[target]
    const sourceHandle =
      typeof item.sourceHandle === 'string' && item.sourceHandle.trim()
        ? item.sourceHandle.trim()
        : defaultSourceHandle(sourceNode, index, errors)
    if (!sourceHandle) return // 分支/循环缺 handle：defaultSourceHandle 已写入可读错误
    const targetHandle =
      typeof item.targetHandle === 'string' && item.targetHandle ? item.targetHandle : targetNode.inputs[0]?.key
    if (!sourceHandle || !sourceNode.outputs.some((p) => p.key === sourceHandle)) {
      errors.push(
        `edges[${index}] 的 sourceHandle "${String(item.sourceHandle)}" 不存在（${sourceNode.type} 的出口：${sourceNode.outputs.map((p) => p.key).join('、') || '无'}）`
      )
      return
    }
    if (!targetHandle || !targetNode.inputs.some((p) => p.key === targetHandle)) {
      errors.push(
        `edges[${index}] 的 targetHandle "${String(item.targetHandle)}" 不存在（${targetNode.type} 的入口：${targetNode.inputs.map((p) => p.key).join('、') || '无'}）`
      )
      return
    }
    const check = checkConnection(
      { source: sourceNode.id, target: targetNode.id, sourceHandle, targetHandle },
      edges,
      (nodeKey, portKey) =>
        nodeKey === sourceNode.id ? sourceNode.outputs.find((p) => p.key === portKey) : undefined,
      (nodeKey, portKey) =>
        nodeKey === targetNode.id ? targetNode.inputs.find((p) => p.key === portKey) : undefined
    )
    if (!check.ok) {
      errors.push(`edges[${index}]：${check.reason}`)
      return
    }
    edges.push({ id: `e${index}_${sourceNode.id.slice(0, 6)}`, source: sourceNode.id, sourceHandle, target: targetNode.id, targetHandle })
  })
  if (errors.length) return { ok: false, errors }

  const cyclic = findCyclicNodes(edges, nodes.map((n) => n.id))
  if (cyclic.length) {
    const names = cyclic
      .map((id) => nodes.find((n) => n.id === id)?.name ?? id)
      .slice(0, 5)
      .join('、')
    errors.push(`连线构成环（涉及：${names}），请去掉多余的回边`)
    return { ok: false, errors }
  }

  // 孤立节点：既无入边也无出边，运行时永远不会被调度（单节点图合法）
  if (nodes.length > 1) {
    const touched = new Set(edges.flatMap((e) => [e.source, e.target]))
    const isolated = nodes.filter((n) => !touched.has(n.id))
    if (isolated.length) {
      errors.push(
        `以下节点没有任何连线，运行时不会执行：${isolated.slice(0, 5).map((n) => n.name).join('、')}；请接上数据流或删除`
      )
      return { ok: false, errors }
    }
  }

  autoLayout(nodes, edges)
  return {
    ok: true,
    value: {
      name: name || '未命名工作流',
      type: workflowType,
      summary: summary || '（模型未给出说明）',
      graph: { nodes, edges } satisfies WorkflowGraph,
      steps: extractCardSteps(raw, nodes)
    }
  }
}

/**
 * 自动布局：按最长路径深度分列（x），同列内按出现顺序排布（y）。
 * 模型不输出 position —— 机器排布永远比模型手写的坐标整齐。
 */
function autoLayout(nodes: WorkflowNode[], edges: WorkflowEdge[]): void {
  const depth = new Map<string, number>()
  const hasIncoming = new Set(edges.map((e) => e.target))
  for (const node of nodes) if (!hasIncoming.has(node.id)) depth.set(node.id, 0)
  for (let round = 0; round < nodes.length; round++) {
    let changed = false
    for (const edge of edges) {
      const sourceDepth = depth.get(edge.source)
      if (sourceDepth === undefined) continue
      const next = sourceDepth + 1
      if ((depth.get(edge.target) ?? -1) < next) {
        depth.set(edge.target, next)
        changed = true
      }
    }
    if (!changed) break
  }
  const byLayer = new Map<number, WorkflowNode[]>()
  for (const node of nodes) {
    const layer = depth.get(node.id) ?? 0
    if (!byLayer.has(layer)) byLayer.set(layer, [])
    byLayer.get(layer)!.push(node)
  }
  for (const [layer, list] of byLayer) {
    list.forEach((node, index) => {
      node.position = { x: 80 + layer * 300, y: 60 + index * 150 }
    })
  }
}

/* ------------------------------------------------------------------ */
/* 主流程：多轮对话 → 生成 → 校验重试                                     */
/* ------------------------------------------------------------------ */

export async function generateWorkflowFromChat(payload: AiGenerateWorkflowPayload): Promise<AiChatReply> {
  if (!aiConfigured()) {
    throw new Error('尚未配置 AI 服务：请到「设置 → AI 服务」填写 Base URL、模型与 API 密钥')
  }
  const requestId = payload.requestId
  const controller = requestId ? new AbortController() : undefined
  if (requestId && controller) activeChats.set(requestId, controller)
  // 流式增量（思考过程 + 正文）按 requestId 广播给渲染层；无 requestId 的旧调用保持静默
  const onDelta = requestId
    ? (delta: ChatDelta) => broadcastAiDelta({ requestId, ...delta })
    : undefined
  // 用量统计：本次回复可能经历多轮校验重试，逐轮累计 tokens 与总耗时
  const startedAt = Date.now()
  let promptTokens = 0
  let completionTokens = 0
  let cachedTokens = 0
  try {
    // 工具协议段固定追加在 system 尾部（不论是否探测）：
    // ①探测轮与非探测轮的 system 前缀逐字节一致，前缀缓存跨轮命中（此前探测轮多拼一段，
    //   生成轮整个 prompt 缓存 miss，恰在大 prompt 场景把首 token 延迟与成本推高）；
    // ②是否真调工具由 shouldProbeTools 决定——非探测场景不进入探测循环，模型不会用到这段协议。
    const lastUserQuestion = [...payload.history].reverse().find((turn) => turn.role === 'user')?.content ?? ''
    const useTools = shouldProbeTools({ ...payload, question: lastUserQuestion })
    const messages: ChatMessage[] = [
      { role: 'system', content: SYSTEM_PROMPT + '\n\n' + TOOLS_PROMPT }
    ]
    // 历史紧跟 system：OpenAI 兼容服务的前缀缓存按请求序列逐字节匹配，
    // 稳定内容（提示词 + 历史）必须排在最前，动态注入才能不截断命中。
    for (const turn of payload.history as AiWorkflowTurn[]) {
      messages.push(turnToChatMessage(turn))
    }
    // 滚动摘要属动态尾部段：每次刷新摘要都会变，插在 history 之前会让后面几十轮
    // 的缓存全部 miss，恰好在长会话阶段把 token 成本推高 —— 放在历史之后与之隔离。
    if (payload.digest?.trim()) {
      messages.push({
        role: 'user',
        content: `【历史摘要】（早期对话已压缩为此摘要，之后的内容才是完整原文）\n${payload.digest.trim()}`
      })
    }
    // 动态上下文压到序列尾部：草稿快照几乎每轮都变，若插在历史之前，
    // 变化点之后的全部历史缓存都会 miss（长对话正是成本大头）。
    // env 键名相对稳定放前面，草稿放最后。
    const envKeys = listGlobalEnvVars()
    if (envKeys.length) {
      messages.push({
        role: 'user',
        content: `【可用的全局变量】${envKeys.join('、')}（值保密不可见）。生成的 config 需要用到这些变量时，写 {{env.变量名}} 引用；没有对应的变量就使用用户描述里的明文值，不要编造变量名。`
      })
    }
    // 项目知识：与 env 同属稳定段（结构变化远低于对话轮次），紧随其后利于前缀缓存。
    // 让 AI 知道用户的项目画布与工作流库全貌 —— 例如「把新流程挂到我的亚马逊项目后面」才落得了地。
    // 聊天页关联了项目时传 projectId：该知识块把关联项目置顶完整展开并显式标注，AI 从第一轮就围绕它思考。
    const knowledge = projectKnowledgeBlock(payload.projectId)
    if (knowledge) {
      messages.push({ role: 'user', content: knowledge })
    }
    if (payload.currentGraph?.nodes.length) {
      messages.push({ role: 'user', content: renderGraphContext(payload.currentGraph) })
    }

    // 用量汇总统一出口：探测循环与生成循环共用（逐轮累计后的快照）
    const buildUsage = (): AiChatUsage => ({
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
      // 有命中才带：中转不支持前缀缓存时保持缺省，避免渲染层误读 0
      ...(cachedTokens > 0 ? { cachedTokens } : {}),
      elapsedMs: Date.now() - startedAt
    })

    let lastErrors: string[] = []

    // ---- P0 工具探测阶段：模型可先调只读工具收集信息再生成 ----
    // 探测轮走流式：思考增量实时广播进聊天页的思考面板——思考型模型探测轮动辄 30-90s，
    // 静默黑屏会诱发用户点「停止生成」（日志实测 2 次）；正文增量不回调（探测正文是
    // 工具决策 JSON，不该当回答流给用户，故 onDelta 只透传 reasoning）。
    // 探测轮同时关闭深度思考（GLM thinking 参数）：工具决策是个 ~30 token 的小 JSON，
    // 思考 token 动辄几千、占单轮等待九成（实测 54s 轮里 5100+ 思考 token）。
    if (useTools) {
      const probeOnDelta = requestId
        ? (delta: ChatDelta) => {
            if (delta.reasoning) broadcastAiDelta({ requestId, reasoning: delta.reasoning })
          }
        : undefined
      for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
        const { content, usage } = await chatCompletion(messages, {
          temperature: 0.2,
          timeoutMs: CHAT_TIMEOUT_MS,
          signal: controller?.signal,
          disableThinking: true,
          ...(probeOnDelta ? { onDelta: probeOnDelta } : {}),
          ...(payload.model ? { model: payload.model } : {})
        })
        if (usage) {
          promptTokens += usage.promptTokens ?? 0
          completionTokens += usage.completionTokens ?? 0
          cachedTokens += usage.cachedTokens ?? 0
        }
        let probeRaw: Record<string, unknown>
        try {
          probeRaw = extractJson(content)
        } catch {
          break // 没走协议：交给生成循环按「输出不是合法 JSON」带反馈重试
        }
        const decision = extractToolDecision(probeRaw)
        if (!decision) {
          // 非工具决策 = 模型直接给出了最终答案候选
          const direct = extractDirectReply(probeRaw)
          if (direct) {
            // 直答形态：工作流字段为占位最小值，渲染层只消费 reply
            return {
              result: {
                name: '',
                type: 'script',
                summary: '',
                graph: { nodes: [], edges: [] },
                reply: direct
              },
              usage: buildUsage()
            }
          }
          const normalized = normalizeWorkflow(probeRaw)
          if (normalized.ok) {
            return { result: normalized.value, usage: buildUsage() }
          }
          // 校验失败：带反馈交给生成循环修正
          lastErrors = normalized.errors
          messages.push({ role: 'assistant', content: content.slice(0, 4_000) })
          messages.push({
            role: 'user',
            content: `你的输出有以下问题，请修正后重新输出完整 JSON（保持原有正确部分）：\n- ${lastErrors.join('\n- ')}`
          })
          break
        }
        // 执行工具并把结果回填进对话（工具失败不中断：错误文本回给模型自行调整）
        const toolResult = await executeAiTool(decision.name, decision.args)
        if (requestId) {
          broadcastAiDelta({
            requestId,
            toolStep: {
              name: decision.name,
              summary: toolResult.summary,
              round: round + 1,
              ts: new Date().toISOString()
            }
          })
        }
        messages.push({ role: 'assistant', content: content.slice(0, 4_000) })
        messages.push({
          role: 'user',
          content: `【工具 ${decision.name} 结果】\n${JSON.stringify(toolResult.result)}`
        })
      }
    }

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      // 校验重试的第二轮开始：通知渲染层清空上一轮的正文预览（否则两轮 JSON 混流），
      // 并广播重试通知——正文突然清空对用户不可解释，得让他知道「上一轮有问题、正在带反馈重试」
      if (attempt > 0) {
        if (requestId) broadcastAiDelta({ requestId, contentReset: true })
        broadcastAiNotice({ kind: 'retry', attempt: attempt + 1, ts: new Date().toISOString() })
      }
      const { content, usage } = await chatCompletion(messages, {
        temperature: 0.2,
        timeoutMs: CHAT_TIMEOUT_MS,
        signal: controller?.signal,
        onDelta,
        ...(payload.model ? { model: payload.model } : {})
      })
      if (usage) {
        promptTokens += usage.promptTokens ?? 0
        completionTokens += usage.completionTokens ?? 0
        cachedTokens += usage.cachedTokens ?? 0
      }
      let raw: Record<string, unknown>
      try {
        raw = extractJson(content)
      } catch {
        lastErrors = ['输出不是合法 JSON —— 请只输出一个 JSON 对象，不要夹带解释文字']
        messages.push({ role: 'assistant', content: content.slice(0, 4_000) })
        messages.push({
          role: 'user',
          content: `${lastErrors[0]}。请重新输出完整 JSON（所有字段：name/type/summary/nodes/edges）。`
        })
        continue
      }
      // 直答识别（在 normalize 之前）：仅首轮允许。校验重试轮若「放弃输出图」改回纯文字，
      // 直接返回会让用户既拿不到图、又看不到「重试失败」的原因，前面几轮的 token 也白烧。
      const direct = extractDirectReply(raw)
      if (direct) {
        if (attempt === 0) {
          const usage: AiChatUsage = buildUsage()
          return {
            // 直答形态：工作流字段为占位最小值，渲染层只消费 reply
            result: {
              name: '',
              type: 'script',
              summary: '',
              graph: { nodes: [], edges: [] },
              reply: direct
            },
            usage
          }
        }
        lastErrors = ['重试轮必须输出完整工作流 JSON，不能改回纯文字回答']
        messages.push({ role: 'assistant', content: content.slice(0, 4_000) })
        messages.push({
          role: 'user',
          content: `${lastErrors[0]}。请重新输出完整 JSON（所有字段：name/type/summary/nodes/edges）。`
        })
        continue
      }
      const normalized = normalizeWorkflow(raw)
      if (normalized.ok) {
        return { result: normalized.value, usage: buildUsage() }
      }
      lastErrors = normalized.errors
      messages.push({ role: 'assistant', content: content.slice(0, 4_000) })
      messages.push({
        role: 'user',
        content: `你的输出有以下问题，请修正后重新输出完整 JSON（保持原有正确部分）：\n- ${lastErrors.join('\n- ')}`
      })
    }
    // 失败也要让用户看到这一轮烧了多少 token：usage 只在成功返回路径回传，
    // 探测最多 4 轮 + 生成 2 轮全失败时聊天页统计仍是 0，无法判断重试开销。
    const failedUsage = buildUsage()
    throw new Error(
      `AI 生成的流程未通过校验，请换一种描述再试：\n- ${lastErrors.join('\n- ')}\n（本次请求已消耗 ${failedUsage.totalTokens.toLocaleString()} tokens，用时 ${Math.round(failedUsage.elapsedMs / 1000)} 秒）`
    )
  } catch (error) {
    // fetch 抛 AbortError（name 判定）有两个来源：停止按钮掐外部 signal、超时闸掐内部 signal，
    // 用外部 controller 是否已 aborted 区分，给不同的用户话术而不是堆栈
    if (error instanceof Error && error.name === 'AbortError') {
      if (controller?.signal.aborted) throw new Error('已停止生成', { cause: error })
      throw new Error(
        `AI 请求超时（${Math.round(CHAT_TIMEOUT_MS / 1000)} 秒未完成）。推理型模型生成较慢时可重试一次，或到「设置 → AI 服务」切换更快的模型`,
        { cause: error }
      )
    }
    throw error
  } finally {
    if (requestId) activeChats.delete(requestId)
  }
}

/* ------------------------------------------------------------------ */
/* 编辑器助手：画布问答 / 失败诊断                                        */
/* ------------------------------------------------------------------ */

const ASSISTANT_SYSTEM_PROMPT = [
  '你是 FlowPilot 工作流配置助手。用户正在编辑器里查看一张工作流画布，围绕它提问或排查问题。',
  '回答要求：',
  '- 用中文；直接、可操作 —— 涉及配置修改时，明确指出哪个节点、哪个字段、应填什么值',
  '- 纯文本输出：用短段落和「1. 2. 3.」编号列表；禁止 markdown 记号（**、#、``` 等）',
  '- 数据根口径：{{input.字段}} = 工作流直接的上游数据（全局，循环体内不变）；{{run.字段}} = 循环体内部上游的数据（最近一跳的上游节点输出，循环体首节点为当前迭代项）；{{env.变量名}} 引用环境变量',
  '- 与画布无关的通用自动化问题也正常回答，但优先结合当前画布给建议'
].join('\n')

/** 图 → 文本上下文（问答与诊断共用；config 截断，输出摘要另控）。入参用最小结构：draft 与 IPC payload 都能传 */
function renderGraphForAssistant(
  graph: {
    nodes: Array<{ id?: string; type: string; name: string; config: Record<string, unknown> }>
    edges: Array<{ source: string; target: string }>
  },
  title: string
): string {
  const lines: string[] = [`【${title}】${graph.nodes.length} 个节点`]
  for (const node of graph.nodes) {
    lines.push(
      `- id=${node.id ?? '-'} type=${node.type} name=${node.name} config=${JSON.stringify(compactConfig(node.config))}`
    )
  }
  for (const edge of graph.edges) lines.push(`连线：${edge.source} → ${edge.target}`)
  return lines.join('\n')
}

const ENHANCER_SYSTEM_PROMPT = [
  '你是 FlowPilot 的提示词优化助手。用户会用一两句简短的话描述想要的工作流，',
  '你的任务是把这句话扩写成一段完整、明确的工作流描述，供后续的工作流生成助手使用。',
  '要求：',
  '- 忠实保留用户的原始意图与已有细节，不新增用户没有暗示的目标',
  '- 补全关键要素：数据从哪里来（哪个系统/网址/文件）、要经过哪些处理步骤、结果保存或发送到哪里',
  '- 步骤用「1. 2. 3.」编号列出，每步一句话，具体可执行；适合引用的字段（如订单号、状态）点明',
  '- 用户已写明的细节保持原样，扩写围绕它们展开',
  '- 用中文；纯文本输出，禁止 markdown 记号与代码围栏；不要任何开场白、解释或结尾寒暄，直接输出优化后的描述'
].join('\n')

/** 清洗 LLM 输出：去掉整段 markdown 代码围栏（部分模型给纯文本也习惯包 ```） */
function stripCodeFence(text: string): string {
  const trimmed = text.trim()
  const fenced = trimmed.match(/^```[\w-]*\r?\n([\s\S]*?)\r?\n?```$/)
  return (fenced ? fenced[1] : trimmed).trim()
}

/**
 * 项目知识块：每次请求实时从 DB 组装（无缓存）——项目/工作流一变，下一轮对话即生效。
 * 让 AI 看到「用户有哪些项目、画布怎么编排、库里有哪些可复用工作流」，而不是只盯当前草稿。
 * focusProjectId：聊天页当前关联（选中）的项目——置顶完整展开并显式告知模型，其余仅列名。
 */
function projectKnowledgeBlock(focusProjectId?: string | null): string | null {
  const text = buildProjectKnowledgeText({
    projects: projectDao.all(),
    workflows: workflowDao.summaries(),
    draftOf: (id) => workflowDao.get(id)?.draft ?? null,
    // 端口 key+dataType：AI 写连线 sourceHandle / items 表达式的事实依据，不再凭名称猜
    outputsOf: (id) => {
      const wf = workflowDao.get(id)
      return wf?.draft ? deriveWorkflowPorts(wf).outputs : null
    },
    ...(focusProjectId ? { focusProjectId } : {})
  })
  return text || null
}

/**
 * 工作流 → 所属项目反查：画布（含循环体递归）引用了该工作流的项目里取最近更新的一个。
 * 编辑器问答/诊断/自愈只带 workflowId，用它聚焦知识块（完整展开所属项目、其余仅列名）。
 * 找不到所属项目（散装工作流/未编排）返回 null → 知识块回落全部平铺。
 */
function focusProjectIdOfWorkflow(workflowId: string | null | undefined): string | null {
  if (!workflowId) return null
  const owners = projectDao
    .all()
    .filter((project) => collectReferencedWorkflowIds(project.canvas).has(workflowId))
    .sort((a, b) => (a.updatedAt < b.updatedAt ? -1 : a.updatedAt > b.updatedAt ? 1 : 0))
  return owners[owners.length - 1]?.id ?? null
}

/** 聊天输入框「增强提示词」：把简短想法扩写成完整工作流描述，返回纯文本 */
export async function enhancePrompt(payload: AiEnhancePayload): Promise<string> {
  if (!aiConfigured()) {
    throw new Error('尚未配置 AI 服务：请到「设置 → AI 服务」填写 Base URL、模型与 API 密钥')
  }
  const { content } = await chatCompletion(
    [
      { role: 'system', content: ENHANCER_SYSTEM_PROMPT },
      { role: 'user', content: `【用户的原始描述】\n${payload.text}` }
    ],
    {
      temperature: 0.4,
      timeoutMs: CHAT_TIMEOUT_MS,
      // 纯文本扩写：思考价值低，关掉省大头等待
      disableThinking: true,
      ...(payload.model ? { model: payload.model } : {})
    }
  )
  const text = stripCodeFence(content)
  if (!text) throw new Error('AI 返回了空内容，请重试')
  return text
}

/** 编辑器内问答：围绕当前画布与选中节点的自由提问，返回纯文本 */
export async function answerContextQuestion(payload: AiAskContextPayload): Promise<string> {
  if (!aiConfigured()) {
    throw new Error('尚未配置 AI 服务：请到「设置 → AI 服务」填写 Base URL、模型与 API 密钥')
  }
  const lines: string[] = [`【当前画布】${payload.workflowName}`, renderGraphForAssistant(payload.graph, '画布节点')]
  // 项目知识：问答也基于全项目结构（「这个工作流在我的项目里是干嘛的」这类问题由此可答）；有所属项目则聚焦展开
  const knowledge = projectKnowledgeBlock(focusProjectIdOfWorkflow(payload.workflowId))
  if (knowledge) lines.push(knowledge)
  if (payload.selectedNode) {
    lines.push(
      `【用户当前选中的节点】id=${payload.selectedNode.id} type=${payload.selectedNode.type} name=${payload.selectedNode.name} config=${JSON.stringify(compactConfig(payload.selectedNode.config))}`
    )
  }
  lines.push(`【用户问题】${payload.question}`)
  const { content } = await chatCompletion(
    [
      { role: 'system', content: ASSISTANT_SYSTEM_PROMPT },
      { role: 'user', content: lines.join('\n') }
    ],
    {
      temperature: 0.3,
      timeoutMs: CHAT_TIMEOUT_MS,
      // 跟随调用方（聊天页）所选模型；缺省回落设置默认
      ...(payload.model?.trim() ? { model: payload.model.trim() } : {})
    }
  )
  return content.trim()
}

/**
 * 聊天滚动摘要（P1-1）：把「被历史窗口裁掉的旧轮次」增量压缩成要点文本。
 * 渲染层在溢出轮次新增达到阈值时才调用（低频），previousDigest 作为压缩基数，
 * 保证「摘要 + 最近窗口」始终覆盖完整会话，而单次请求的 token 成本有界。
 */
const DIGEST_SYSTEM_PROMPT = [
  '你是会话摘要器。任务：把旧对话压缩成要点清单，供 AI 助手在只看最近若干轮原文时仍掌握早期上下文。',
  '输出纯文本要点（不要 JSON、不要客套话），不超过 1200 字，覆盖：',
  '1. 用户的核心目标与业务背景（涉及的项目、数据源、目标系统）；',
  '2. 已确认的关键决策（选定的方案、命名、结构与参数）；',
  '3. 已创建/修改的工作流与画布状态（名称、节点链、关键配置思路）；',
  '4. 未完成事项与用户的特别要求。',
  '只保留会影响后续编排的事实；寒暄、重复确认与已废弃的中间方案一律省略。'
].join('\n')

/** 摘要输出硬截断护栏（模型超写时兜底） */
const DIGEST_MAX_CHARS = 3_000
/** 单轮进入摘要请求的文本上限（长工作流 JSON 先截，结构事实已在其后的轮次中沉淀） */
const DIGEST_TURN_CHARS = 3_000
/** 摘要请求整体输入上限（超限从尾部保留 —— 近端轮次优先完整） */
const DIGEST_INPUT_CHARS = 80_000

export async function summarizeHistory(payload: AiSummarizeHistoryPayload): Promise<string> {
  if (!aiConfigured()) {
    throw new Error('尚未配置 AI 服务：请到「设置 → AI 服务」填写 Base URL、模型与 API 密钥')
  }
  const turnLines = payload.turns.map((turn) => {
    const who = turn.role === 'user' ? '用户' : '助手'
    return `${who}：${turn.content.slice(0, DIGEST_TURN_CHARS)}`
  })
  const body = (
    (payload.previousDigest?.trim() ? `【上一份摘要】\n${payload.previousDigest.trim()}\n\n` : '') +
    `【旧对话（最早在前）】\n${turnLines.join('\n\n')}` +
    '\n\n请输出更新后的摘要（纯文本要点，≤1200 字）。'
  ).slice(-DIGEST_INPUT_CHARS)
  const { content } = await chatCompletion(
    [
      { role: 'system', content: DIGEST_SYSTEM_PROMPT },
      { role: 'user', content: body }
    ],
    {
      temperature: 0.2,
      timeoutMs: CHAT_TIMEOUT_MS,
      // 纯文本要点压缩：关思考
      disableThinking: true,
      // 跟随聊天页所选模型；缺省回落设置默认
      ...(payload.model?.trim() ? { model: payload.model.trim() } : {})
    }
  )
  return content.trim().slice(0, DIGEST_MAX_CHARS)
}

/** 失败诊断与自愈共用的上下文：最近一次失败运行 + 事件行 + 输出摘要行 */
interface FailureContext {
  workflow: { name: string; type: string }
  draft: WorkflowGraph
  recordId: string
  startedAt: string
  status: string
  durationMs: number | null
  errorText: string
  eventLines: string[]
  inputLines: string[]
  statusLines: string[]
  outputLines: string[]
}

/**
 * 找到失败运行并收集「事件 + 失败时输入 + 节点状态 + 输出摘要」给模型看。
 * 指定 runId 时精确取那一次（聊天页试运行 → 修复必须同一次运行，否则可能拿错历史记录）。
 */
function collectFailureContext(
  workflowId: string,
  workflow: { name: string; type: string },
  draft: WorkflowGraph,
  runId?: string
): FailureContext {
  let record: ReturnType<typeof runDao.get>
  if (runId?.trim()) {
    record = runDao.get(runId.trim())
    if (!record || record.workflowId !== workflowId) {
      throw new Error('指定的运行记录不存在或不属于这条工作流 —— 请重新试运行后再诊断')
    }
  } else {
    const { items } = runDao.query({
      workflowId,
      onlyFailures: true,
      limit: 1,
      offset: 0
    })
    record = items[0] ?? null
  }
  if (!record) throw new Error('这条工作流还没有失败或被停止的运行记录 —— 先跑一次遇到问题再来诊断')
  // 列表查询已瘦掉 context_json，需要 nodeOutputs 时按 id 反查全量记录
  const fullRecord = runDao.get(record.id) ?? record

  // 节点事件：出错的与带消息的优先，只看最近 40 条（再早的与本轮失败关系不大）
  const events = runDao.events(record.id)
  const eventLines = events
    .filter((event) => event.status === 'failed' || event.message)
    .slice(-40)
    .map(
      (event) =>
        `- [${event.ts.slice(11, 19)}] ${event.nodeName || event.nodeKey}（${event.nodeKey}）${event.event} ${event.status ?? ''}: ${String(event.message ?? '').slice(0, 300)}`
    )

  // 失败瞬间的输入快照：UI 的失败详情面板也读这份 payload，模型此前完全看不到
  // 「它是拿着什么数据失败的」，只能靠输出摘要倒推，是「修不好」的直接原因之一。
  const inputLines: string[] = []
  for (const event of events) {
    if (event.event !== 'failed' || inputLines.length >= 8) continue
    const payload = isPlainObject(event.payload) ? event.payload : null
    if (!payload || payload.inputs === undefined) continue
    let text: string
    try {
      text = JSON.stringify(payload.inputs)
    } catch {
      text = String(payload.inputs)
    }
    if (text.length > 1_500) text = `${text.slice(0, 1_500)}…（截断）`
    inputLines.push(`- ${event.nodeName || event.nodeKey} 失败时收到的输入：${text}`)
  }

  // 节点状态：区分「失败」与「因上游失败被跳过」，避免模型去修一个根本没执行的节点。
  // 顶层异常终止时 run.service 的 catch 只写 error、不写 context；从事件回补状态，
  // 否则 AI 只能看到一句顶层错误，看不到是哪个节点挂的。
  const statusLines: string[] = []
  const nodeStatuses = (fullRecord.context?.nodeStatuses ?? {}) as Record<string, unknown>
  if (Object.keys(nodeStatuses).length) {
    for (const [key, value] of Object.entries(nodeStatuses).slice(0, 40)) {
      if (value === 'success') continue
      statusLines.push(`- ${key}: ${String(value)}`)
    }
  } else {
    const recovered = new Map<string, string>()
    for (const event of events) {
      if (event.status && event.status !== 'success') {
        recovered.set(event.nodeKey, `${event.status}（${event.event}${event.message ? `：${String(event.message).slice(0, 120)}` : ''}）`)
      }
    }
    for (const [key, value] of [...recovered].slice(0, 40)) statusLines.push(`- ${key}: ${value}`)
  }

  // 输出摘要：每个节点的最后一跳输出截 400 字符，让模型看到「数据到哪一步长什么样」
  const outputs = (fullRecord.context?.nodeOutputs ?? {}) as Record<string, unknown>
  const outputLines = Object.entries(outputs)
    .slice(0, 30)
    .map(([key, value]) => {
      let text: string
      try {
        text = JSON.stringify(value)
      } catch {
        text = String(value)
      }
      if (text.length > 400) text = `${text.slice(0, 400)}…（截断）`
      return `- ${key}: ${text}`
    })

  return {
    workflow,
    draft,
    recordId: record.id,
    startedAt: record.startedAt,
    status: record.status,
    durationMs: record.durationMs ?? null,
    errorText: record.error ? JSON.stringify(record.error).slice(0, 1_500) : '',
    eventLines,
    inputLines,
    statusLines,
    outputLines
  }
}

/** 失败上下文 → 模型可读的统一段落（诊断与自愈共用） */
function failureContextLines(ctx: FailureContext): string[] {
  return [
    `【失败运行】${ctx.recordId} 于 ${ctx.startedAt}（${ctx.status}${ctx.durationMs ? `，${Math.round(ctx.durationMs / 1000)}s` : ''}）`,
    `【运行错误】${ctx.errorText || '（无顶层错误信息，看下方节点事件）'}`,
    ...(ctx.eventLines.length ? ['【节点事件】', ...ctx.eventLines] : []),
    ...(ctx.inputLines.length ? ['【失败时输入快照】', ...ctx.inputLines] : []),
    ...(ctx.statusLines.length ? ['【非成功节点状态】', ...ctx.statusLines] : []),
    ...(ctx.outputLines.length ? ['【节点输出摘要】', ...ctx.outputLines] : [])
  ]
}

/** 校验工作流存在且有画布，返回 {workflow, draft}；否则抛出给用户的错误 */
function requireWorkflowDraft(workflowId: string): { workflow: { id: string; name: string; type: WorkflowType }; draft: WorkflowGraph } {
  const workflow = workflowDao.get(workflowId)
  if (!workflow) throw new Error('工作流不存在')
  const draft = workflow.draft
  if (!draft?.nodes?.length) throw new Error('这条工作流的画布是空的 —— 先添加节点再操作')
  return { workflow: { id: workflow.id, name: workflow.name, type: workflow.type }, draft }
}

/**
 * 失败诊断：找到该工作流最近一次失败/停止的运行，
 * 把「当前图 + 运行错误 + 节点事件 + 输出摘要」交给模型定位原因。
 */
export async function diagnoseRun(payload: AiDiagnosePayload): Promise<string> {
  if (!aiConfigured()) {
    throw new Error('尚未配置 AI 服务：请到「设置 → AI 服务」填写 Base URL、模型与 API 密钥')
  }
  const { workflow, draft } = requireWorkflowDraft(payload.workflowId)
  const ctx = collectFailureContext(payload.workflowId, workflow, draft, payload.runId)

  const lines = [
    `【工作流】${workflow.name}（${workflow.type} 型）`,
    renderGraphForAssistant(draft, '当前画布'),
    ...failureContextLines(ctx)
  ]
  // 项目知识：诊断时知道该工作流在项目里的位置与上下游，建议才不会脱离实际编排；有所属项目则聚焦展开
  const knowledge = projectKnowledgeBlock(focusProjectIdOfWorkflow(payload.workflowId))
  if (knowledge) lines.push(knowledge)
  lines.push('请诊断这次失败。输出两部分：',
    '1. 根因分析 —— 哪一步、什么条件下出错（引用节点名与字段值）',
    '2. 修复建议 —— 逐条可操作的改法（节点、字段、应填的值）；如果信息不足以确定原因，列出最可能的假设与验证方法。'
  )

  const { content } = await chatCompletion(
    [
      { role: 'system', content: ASSISTANT_SYSTEM_PROMPT },
      { role: 'user', content: lines.join('\n') }
    ],
    {
      temperature: 0.2,
      timeoutMs: CHAT_TIMEOUT_MS,
      // 跟随聊天页所选模型；缺省回落设置默认
      ...(payload.model?.trim() ? { model: payload.model.trim() } : {})
    }
  )
  return content.trim()
}

/**
 * 失败自愈：读最近一次失败运行 + 当前草稿，让模型按「工作流生成」同一份输出契约
 * 产出修复后的完整 JSON 图；normalizeWorkflow 校验不过把问题清单喂回去重试
 * （与 generateWorkflowFromChat 同款反馈循环）。渲染层负责 diff 预览与一键应用。
 */
export async function repairWorkflow(payload: AiRepairPayload): Promise<AiWorkflowResult> {
  if (!aiConfigured()) {
    throw new Error('尚未配置 AI 服务：请到「设置 → AI 服务」填写 Base URL、模型与 API 密钥')
  }
  const { workflow, draft } = requireWorkflowDraft(payload.workflowId)
  const failure = collectFailureContext(payload.workflowId, workflow, draft, payload.runId)

  const taskLines = [
    `【任务】工作流「${workflow.name}」最近一次运行失败了。请修复它：输出修正后的完整工作流 JSON（不是分析文字）。`,
    `【当前画布】${workflow.name}（${workflow.type} 型）`,
    renderGraphForAssistant(draft, '当前画布'),
    ...failureContextLines(failure)
  ]
  // 项目知识：自愈要「把上游输出结构变化映射正确」，得先看到上游是谁、输出什么；有所属项目则聚焦展开
  const knowledge = projectKnowledgeBlock(focusProjectIdOfWorkflow(payload.workflowId))
  if (knowledge) taskLines.push(knowledge)
  taskLines.push('修复要求：',
    '1. 只修与这次失败直接相关的节点/连线/配置；未受影响的节点（id、name、config、连线）原样保留。',
    '2. 常见方向：修正选择器/URL/脚本里的错误引用、给缺少的字段补默认值、调整超时与等待、把上游输出结构变化映射正确。',
    '3. 如果失败原因是外部数据/页面变化，优先把节点改得更宽容（如放宽等待条件），而不是删掉业务步骤。',
    '4. name/type/summary 保持不变。输出格式与工作流生成完全一致（含 nodes/edges 全部字段）。'
  )

  let assistantSeed = ''
  let issues: string[] = []
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const messages: ChatMessage[] = [
      { role: 'system', content: REPAIR_SYSTEM_PROMPT },
      ...(assistantSeed
        ? [
            { role: 'assistant' as const, content: assistantSeed.slice(0, 4000) },
            {
              role: 'user' as const,
              content: `你上一轮的输出有以下问题，请修正后重新输出完整 JSON（保持原有正确部分）：\n- ${issues.join('\n- ')}`
            }
          ]
        : []),
      { role: 'user', content: taskLines.join('\n') }
    ]
    const { content } = await chatCompletion(messages, {
      temperature: 0.2,
      timeoutMs: CHAT_TIMEOUT_MS,
      // 结构化修复输出（校验重试反馈循环）：关思考，等待时间大头在此
      disableThinking: true,
      // 跟随聊天页所选模型；缺省回落设置默认
      ...(payload.model?.trim() ? { model: payload.model.trim() } : {})
    })
    let parsed: Record<string, unknown>
    try {
      parsed = extractJson(content)
    } catch {
      assistantSeed = content
      issues = ['输出不是合法 JSON（应是一个工作流对象，可被 ```json 包裹）']
      continue
    }
    // 修复复用 SYSTEM_PROMPT（含直答规则），模型可能只回一句解释；明确要求完整图再重试
    if (extractDirectReply(parsed)) {
      assistantSeed = content
      issues = ['修复必须输出完整工作流 JSON，不能只输出 {"reply": "…"} 的文字回答']
      continue
    }
    const normalized = normalizeWorkflow(parsed)
    if (!normalized.ok) {
      assistantSeed = content
      issues = normalized.errors
      continue
    }
    return normalized.value
  }
  throw new Error(`AI 修复输出未能通过校验（${MAX_ATTEMPTS} 轮）：\n- ${issues.join('\n- ')}`)
}

// ============ AI 编排项目画布（关联项目模式） ============

/**
 * 关联项目模式下，AI 以「修改后的完整画布」应答用户指令。
 * 与工作流生成同一信任模型：模型输出一律先 normalize + 校验（引用存在性 / 端口匹配 / 无环），
 * 失败把问题清单喂回重试；渲染层拿到的画布可直接 project.saveCanvas。
 * 子项目引用节点（kind=project）AI 不可见也不可改——normalize 时按 base 自动保留。
 */

/** 库内「可引入画布」的工作流清单上限（画布内已引用的不受此限，防 prompt 超长） */
const MAX_CANVAS_CATALOGUE = 60
/** 画布节点/边数量上限（防失控输出） */
const MAX_CANVAS_NODES = 80
const MAX_CANVAS_EDGES = 200
/** 表达式/名称字段的长度上限 */
const MAX_CANVAS_EXPR_LENGTH = 500

/** AI 视角的画布节点（position 可缺省由系统补，control.body 与顶层同构） */
interface AiCanvasNodeRaw {
  nodeKey: unknown
  kind: unknown
  workflowId?: unknown
  control?: {
    type?: unknown
    name?: unknown
    items?: unknown
    expression?: unknown
    maxIterations?: unknown
    continueOnError?: unknown
    body?: { nodes?: unknown; edges?: unknown } | null
  } | null
  position?: { x?: unknown; y?: unknown } | null
}

function cloneCanvas(canvas: ProjectCanvas | null | undefined): ProjectCanvas {
  return JSON.parse(JSON.stringify(canvas ?? { nodes: [], edges: [] })) as ProjectCanvas
}

/** 画布内引用的全部工作流 id（顶层 + 各循环体递归） */
function collectCanvasWorkflowIds(canvas: ProjectCanvas, into = new Set<string>()): Set<string> {
  for (const node of canvas.nodes ?? []) {
    if (node.kind === 'workflow' && node.workflowId) into.add(node.workflowId)
    if (node.kind === 'control' && node.control?.body) collectCanvasWorkflowIds(node.control.body, into)
  }
  return into
}

/** 工作流级输出端口 key 清单（deriveWorkflowPorts 兜底恒非空） */
function workflowOutputKeys(workflowId: string): string[] | null {
  const wf = workflowDao.get(workflowId)
  if (!wf) return null
  return deriveWorkflowPorts(wf).outputs.map((port) => port.key)
}

/** 控制节点输入/输出端口 key */
function controlPortKeys(type: 'for' | 'if'): { inputs: string[]; outputs: string[] } {
  const ports = controlPorts(type)
  return {
    inputs: ports.inputs.map((port) => port.key),
    outputs: ports.outputs.map((port) => port.key)
  }
}

/** normalize 一层画布（顶层或循环体）；baseLayer 用于回填与自动保留 project 节点 */
function normalizeCanvasLayer(
  rawNodes: unknown,
  rawEdges: unknown,
  baseLayer: ProjectCanvas | null,
  depth: number,
  pathLabel: string,
  workflowCache: Map<string, string[]>
):
  | { ok: true; nodes: ProjectCanvasNode[]; edges: WorkflowEdge[] }
  | { ok: false; errors: string[] } {
  const errors: string[] = []
  if (!Array.isArray(rawNodes)) {
    return { ok: false, errors: [`${pathLabel}nodes 必须是数组`] }
  }
  if (!Array.isArray(rawEdges)) {
    return { ok: false, errors: [`${pathLabel}edges 必须是数组`] }
  }
  if (rawNodes.length > MAX_CANVAS_NODES) {
    return { ok: false, errors: [`${pathLabel}节点数超过上限（${MAX_CANVAS_NODES}）`] }
  }
  if (rawEdges.length > MAX_CANVAS_EDGES) {
    return { ok: false, errors: [`${pathLabel}连线数超过上限（${MAX_CANVAS_EDGES}）`] }
  }

  const baseByKey = new Map<string, ProjectCanvasNode>()
  for (const node of baseLayer?.nodes ?? []) baseByKey.set(node.nodeKey, node)

  const nodes: ProjectCanvasNode[] = []
  const seenKeys = new Set<string>()
  const outputKeysByNode = new Map<string, string[]>()

  rawNodes.forEach((raw, index) => {
    const item = (raw ?? {}) as AiCanvasNodeRaw
    const label = `${pathLabel}nodes[${index}]`
    const nodeKey = typeof item.nodeKey === 'string' ? item.nodeKey.trim() : ''
    if (!nodeKey || nodeKey.length > 64) {
      errors.push(`${label} 的 nodeKey 缺失或过长`)
      return
    }
    if (seenKeys.has(nodeKey)) {
      errors.push(`${label} 的 nodeKey「${nodeKey}」重复`)
      return
    }

    // 子项目引用节点：AI 不处理，原样用 base（缺失时后面统一补回）
    if (item.kind === 'project') {
      const preserved = baseByKey.get(nodeKey)
      if (preserved) {
        seenKeys.add(nodeKey)
        nodes.push(preserved)
        outputKeysByNode.set(nodeKey, [])
      }
      return
    }

    const baseNode = baseByKey.get(nodeKey)
    const position = {
      x: typeof item.position?.x === 'number' && Number.isFinite(item.position.x) ? item.position.x : 80 + index * 300,
      y: typeof item.position?.y === 'number' && Number.isFinite(item.position.y) ? item.position.y : 60
    }

    if (item.kind === 'workflow') {
      const workflowId = typeof item.workflowId === 'string' ? item.workflowId.trim() : ''
      if (!workflowId) {
        errors.push(`${label}（${nodeKey}）是工作流引用节点，必须给 workflowId`)
        return
      }
      let outputs = workflowCache.get(workflowId)
      if (outputs === undefined) {
        outputs = workflowOutputKeys(workflowId) ?? []
        workflowCache.set(workflowId, outputs)
      }
      if (!outputs.length) {
        errors.push(`${label} 的 workflowId「${workflowId}」不存在（必须从可用工作流清单原样复制）`)
        return
      }
      seenKeys.add(nodeKey)
      outputKeysByNode.set(nodeKey, outputs)
      nodes.push({
        nodeKey,
        kind: 'workflow',
        workflowId,
        projectId: null,
        // 版本引用是 AI 不可见字段：统一从 base 回填，防止模型编造/丢失
        versionId: baseNode?.versionId ?? null,
        control: null,
        position
      })
      return
    }

    if (item.kind === 'control') {
      const control = item.control ?? {}
      const type = control.type
      if (type !== 'for' && type !== 'if') {
        errors.push(`${label}（${nodeKey}）控制节点 type 必须是 "for" 或 "if"`)
        return
      }
      const name = typeof control.name === 'string' && control.name.trim() ? control.name.trim().slice(0, 60) : undefined
      const config: NonNullable<ProjectCanvasNode['control']> = { type, ...(name ? { name } : {}) }

      if (type === 'for') {
        const items = typeof control.items === 'string' ? control.items.trim() : ''
        if (!items || items.length > MAX_CANVAS_EXPR_LENGTH) {
          errors.push(`${label}（${nodeKey}）循环节点必须给 items（引用表达式，如 input.result.order_list）`)
          return
        }
        config.items = items
        if (typeof control.maxIterations === 'number' && Number.isFinite(control.maxIterations) && control.maxIterations > 0) {
          config.maxIterations = Math.min(Math.round(control.maxIterations), 100_000)
        }
        if (typeof control.continueOnError === 'boolean') config.continueOnError = control.continueOnError
      } else {
        const expression = typeof control.expression === 'string' ? control.expression.trim() : ''
        if (!expression || expression.length > MAX_CANVAS_EXPR_LENGTH) {
          errors.push(`${label}（${nodeKey}）条件节点必须给 expression（JS 表达式，如 input.status === 200）`)
          return
        }
        config.expression = expression
      }

      if (control.body && typeof control.body === 'object') {
        const bodyBase = baseNode?.control?.body ?? null
        const body = normalizeCanvasLayer(
          control.body.nodes,
          control.body.edges,
          bodyBase,
          depth + 1,
          `${pathLabel}${nodeKey}.body.`,
          workflowCache
        )
        if (!body.ok) {
          errors.push(...body.errors)
          return
        }
        config.body = { nodes: body.nodes, edges: body.edges }
      }

      seenKeys.add(nodeKey)
      outputKeysByNode.set(nodeKey, controlPortKeys(type).outputs)
      nodes.push({
        nodeKey,
        kind: 'control',
        workflowId: null,
        projectId: null,
        versionId: null,
        control: config,
        position
      })
      return
    }

    errors.push(`${label}（${nodeKey}）的 kind 必须是 "workflow" 或 "control"`)
  })

  // base 里的子项目引用节点 AI 不输出——原样补回（含相关连线）
  const aiNodeKeys = new Set(nodes.map((node) => node.nodeKey))
  for (const node of baseLayer?.nodes ?? []) {
    if (node.kind !== 'project') continue
    if (!aiNodeKeys.has(node.nodeKey)) {
      nodes.push(node)
      aiNodeKeys.add(node.nodeKey)
      outputKeysByNode.set(node.nodeKey, [])
    }
  }
  const baseProjectEdges = (baseLayer?.edges ?? []).filter(
    (edge) =>
      baseLayer?.nodes.some((node) => node.nodeKey === edge.source && node.kind === 'project') ||
      baseLayer?.nodes.some((node) => node.nodeKey === edge.target && node.kind === 'project')
  )

  // ---- 连线 ----
  const nodeByKey = new Map(nodes.map((node) => [node.nodeKey, node]))
  const inputKeysOf = (_node: ProjectCanvasNode): string[] => ['input']
  const edgeIds = new Set<string>()
  const edges: WorkflowEdge[] = []
  rawEdges.forEach((raw, index) => {
    const item = (raw ?? {}) as { source?: unknown; sourceHandle?: unknown; target?: unknown; targetHandle?: unknown; id?: unknown }
    const label = `${pathLabel}edges[${index}]`
    const source = typeof item.source === 'string' ? item.source.trim() : ''
    const target = typeof item.target === 'string' ? item.target.trim() : ''
    const sourceNode = nodeByKey.get(source)
    const targetNode = nodeByKey.get(target)
    if (!sourceNode || !targetNode) {
      errors.push(`${label} 的 source/target「${source} → ${target}」不存在于本层节点`)
      return
    }
    const sourceOutputs = outputKeysByNode.get(source) ?? []
    const sourceHandle =
      typeof item.sourceHandle === 'string' && item.sourceHandle.trim() ? item.sourceHandle.trim() : sourceOutputs[0] ?? 'result'
    if (!sourceOutputs.includes(sourceHandle)) {
      errors.push(
        `${label}：节点「${source}」没有输出端口「${sourceHandle}」（可用：${sourceOutputs.join(' / ') || '无'}；循环节点用 done，条件节点用 true / false）`
      )
      return
    }
    const targetHandle = typeof item.targetHandle === 'string' && item.targetHandle.trim() ? item.targetHandle.trim() : 'input'
    if (!inputKeysOf(targetNode).includes(targetHandle)) {
      errors.push(`${label}：节点「${target}」没有输入端口「${targetHandle}」（画布节点的入边一律用 input）`)
      return
    }
    let id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `edge-${source}-${target}`
    let bump = 2
    while (edgeIds.has(id)) id = `${id}-${bump++}`
    edgeIds.add(id)
    edges.push({ id, source, sourceHandle, target, targetHandle })
  })
  for (const edge of baseProjectEdges) {
    if (!edgeIds.has(edge.id)) {
      edges.push(edge)
      edgeIds.add(edge.id)
    }
  }

  const cyclic = findCyclicNodes(edges, nodes.map((node) => node.nodeKey))
  if (cyclic.length) {
    errors.push(`${pathLabel}存在环形连线，涉及节点：${cyclic.join('、')}（画布必须是单向流程）`)
  }

  if (errors.length) return { ok: false, errors }
  return { ok: true, nodes, edges }
}

/** 画布清单条目（prompt 可读名反查用）；ports=出口端口 key（连线 sourceHandle 的事实依据） */
interface WorkflowSummaryLite {
  id: string
  name: string
  type: string
  goal: string | null
  ports: string[]
}
/** 工作流在画布 prompt 里的可读名（名称+类型+卡片目标） */
function canvasWorkflowLabel(item: { name: string; type: string; goal: string | null }): string {
  const goal = item.goal?.trim()
  return goal ? `${item.name}（${item.type} 型 · 目标：${goal}）` : `${item.name}（${item.type} 型）`
}

/** 当前画布渲染成模型可读文本（含循环体递归） */
function renderCanvasForPrompt(canvas: ProjectCanvas, labelOf: (workflowId: string) => string, indent = ''): string {
  const lines: string[] = []
  for (const node of canvas.nodes ?? []) {
    if (node.kind === 'workflow' && node.workflowId) {
      lines.push(`${indent}- ${node.nodeKey}：工作流「${labelOf(node.workflowId)}」`)
    } else if (node.kind === 'project') {
      lines.push(`${indent}- ${node.nodeKey}：子项目引用（系统自动保留，你不要输出它）`)
    } else if (node.kind === 'control' && node.control) {
      const head =
        node.control.type === 'for'
          ? `循环 for，items="${node.control.items ?? ''}"`
          : `条件 if，expression="${node.control.expression ?? ''}"`
      lines.push(`${indent}- ${node.nodeKey}：控制节点（${head}）`)
      if (node.control.body) {
        const body = renderCanvasForPrompt(node.control.body, labelOf, `${indent}    `)
        if (body) lines.push(`${indent}  循环体：`)
        if (body) lines.push(body)
      }
    }
  }
  for (const edge of canvas.edges ?? []) {
    lines.push(`${indent}- 连线：${edge.source}.${edge.sourceHandle} → ${edge.target}.${edge.targetHandle}`)
  }
  return lines.join('\n')
}

/** 画布编排输出契约（与工作流生成 SYSTEM_PROMPT 平行的独立契约） */
function canvasTaskPrompt(
  project: { name: string },
  canvas: ProjectCanvas,
  catalogue: string,
  labelOf: (workflowId: string) => string
): string[] {
  return [
    '【任务】你是项目画布编排助手。用户会用自然语言描述编排意图，你输出「修改后的完整画布」JSON。画布上放着工作流引用节点、循环节点（for）、条件节点（if）和它们之间的连线。',
    `【项目】${project.name}`,
    '【当前画布】',
    renderCanvasForPrompt(canvas, labelOf) || '（空画布，还没有任何节点）',
    '【可用工作流清单】（workflowId 必须从这里原样复制）',
    catalogue || '（空）',
    '输出 JSON（可被 ```json 包裹），格式：',
    '{',
    '  "summary": "一句话向用户说明这次编排改了什么",',
    '  "nodes": [',
    '    { "nodeKey": "n1", "kind": "workflow", "workflowId": "<清单里的 id>", "position": { "x": 80, "y": 60 } },',
    '    { "nodeKey": "n3", "kind": "control", "control": { "type": "for", "items": "input.result.order_list", "body": { "nodes": [], "edges": [] } }, "position": { "x": 380, "y": 60 } },',
    '    { "nodeKey": "n4", "kind": "control", "control": { "type": "if", "expression": "input.status === 200" }, "position": { "x": 380, "y": 220 } }',
    '  ],',
    '  "edges": [',
    '    { "source": "n1", "sourceHandle": "result", "target": "n2", "targetHandle": "input" },',
    '    { "source": "n4", "sourceHandle": "true", "target": "n5", "targetHandle": "input" }',
    '  ]',
    '}',
    '硬性规则：',
    '1. 输出修改后的完整画布：未被指令影响的节点必须原样保留（nodeKey、workflowId、连线都不变），禁止漏掉。',
    '2. workflowId 必须从清单原样复制，禁止编造、禁止用名称代替 id。',
    '3. 子项目引用节点不要输出，系统自动保留。',
    '4. nodeKey 全层唯一；新增节点用未占用的 n1/n2… 编号；循环体 body 内的 nodeKey 独立命名（b1/b2…）。',
    '5. 连线：targetHandle 一律 "input"；sourceHandle = 上游输出端口 key——工作流的端口见清单各条目的「出口端口」，循环节点出边用 "done"，条件节点出边用 "true" 或 "false"（两个分支想走哪个就连哪个）。',
    '6. 循环节点 control.type="for"：items 是数组引用表达式；数据根口径——画布顶层引用工作流直接的上游数据用 input.xxx（=上游节点完整输出），循环体 body 内引用迭代项/循环体内上游输出用 run.xxx。body 结构与顶层相同（nodes/edges），可以为空。',
    '7. 条件节点 control.type="if"：expression 是 JS 表达式（如 input.status === 200、run.count > 0）。',
    '8. 禁止成环；节点 position 按 x 递增 300 排一行，分支另起一行（y+160）。',
    '9. summary 用中文一句话说明改动（这是给用户看的说明）。'
  ]
}

/**
 * AI 编排项目画布：读项目画布 + 组清单与契约 → 模型输出完整画布 JSON →
 * normalize/校验（引用存在性、端口匹配、无环）→ 失败喂回重试（MAX_ATTEMPTS）。
 * 返回的 canvas 已可直接 project.saveCanvas；summary 是给用户看的人话说明。
 */
export async function modifyProjectCanvas(payload: AiModifyCanvasPayload): Promise<AiCanvasModifyResult> {
  if (!aiConfigured()) {
    throw new Error('尚未配置 AI 服务：请到「设置 → AI 服务」填写 Base URL、模型与 API 密钥')
  }
  const project = projectDao.get(payload.projectId)
  if (!project) throw new Error('项目不存在或已被删除')
  const base = cloneCanvas(project.canvas)

  // 清单：画布内已引用工作流（必须可连）+ 库内其他（截断）
  const canvasRefs = [...collectCanvasWorkflowIds(base)]
  const catalogue: WorkflowSummaryLite[] = []
  for (const id of canvasRefs) {
    const summary = workflowDao.summaries().find((item) => item.id === id)
    if (summary) catalogue.push({ id, name: summary.name, type: summary.type, goal: summary.card?.goal ?? null, ports: workflowOutputKeys(id) ?? [] })
  }
  const others = workflowDao
    .summaries()
    .filter((item) => !item.archived && !canvasRefs.includes(item.id))
    .slice(0, Math.max(0, MAX_CANVAS_CATALOGUE - catalogue.length))
  for (const item of others) {
    catalogue.push({ id: item.id, name: item.name, type: item.type, goal: item.card?.goal ?? null, ports: workflowOutputKeys(item.id) ?? [] })
  }
  const catalogueText = catalogue
    .map((item) =>
      item.ports.length
        ? `- ${item.id}｜${canvasWorkflowLabel(item)} · 出口端口：${item.ports.join('、')}`
        : `- ${item.id}｜${canvasWorkflowLabel(item)}`
    )
    .join('\n')
  const labelOf = (workflowId: string): string => {
    const item = catalogue.find((entry) => entry.id === workflowId)
    return item ? canvasWorkflowLabel(item) : workflowId
  }

  // 预填端口缓存：清单构建时已逐个查过 DB，校验环节直接复用，不再重复读
  const workflowCache = new Map<string, string[]>(catalogue.map((item) => [item.id, item.ports]))
  const taskLines = canvasTaskPrompt(project, base, catalogueText, labelOf)
  let assistantSeed = ''
  let issues: string[] = []
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const messages: ChatMessage[] = [
      ...(assistantSeed
        ? [
            { role: 'assistant' as const, content: assistantSeed.slice(0, 4000) },
            {
              role: 'user' as const,
              content: `你上一轮的输出有以下问题，请修正后重新输出完整 JSON（保持原有正确部分）：\n- ${issues.join('\n- ')}`
            }
          ]
        : []),
      { role: 'user', content: taskLines.join('\n') },
      { role: 'user', content: `【用户指令】${payload.instruction.trim()}` }
    ]
    const { content } = await chatCompletion(messages, {
      temperature: 0.2,
      timeoutMs: CHAT_TIMEOUT_MS,
      // 结构化编排输出（校验重试反馈循环）：关思考
      disableThinking: true,
      // 跟随聊天页所选模型；缺省回落设置默认
      ...(payload.model?.trim() ? { model: payload.model.trim() } : {})
    })
    let parsed: { summary?: unknown; nodes?: unknown; edges?: unknown }
    try {
      parsed = extractJson(content) as { summary?: unknown; nodes?: unknown; edges?: unknown }
    } catch {
      assistantSeed = content
      issues = ['输出不是合法 JSON（应包含 summary/nodes/edges，可被 ```json 包裹）']
      continue
    }
    const summary = typeof parsed.summary === 'string' && parsed.summary.trim() ? parsed.summary.trim().slice(0, 2000) : ''
    if (!summary) {
      assistantSeed = content
      issues = ['缺少 summary（用中文一句话向用户说明这次编排改了什么）']
      continue
    }
    const layer = normalizeCanvasLayer(parsed.nodes, parsed.edges, base, 0, '', workflowCache)
    if (!layer.ok) {
      assistantSeed = content
      issues = layer.errors
      continue
    }
    return { summary, canvas: { nodes: layer.nodes, edges: layer.edges } }
  }
  throw new Error(`AI 编排输出未能通过校验（${MAX_ATTEMPTS} 轮）：\n- ${issues.join('\n- ')}`)
}
