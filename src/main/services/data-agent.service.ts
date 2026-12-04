/**
 * 数据分析 Agent 服务：围绕用户引用的数据源做只读分析。
 *
 * 与 ai-workflow.service 的工具探测循环同构（纯 JSON 决策协议，兼容任意 OpenAI 中转），
 * 差别在三点：
 *  1. 工具是数据工具（data-tools.ts），带「设置授权 ∩ 用户引用」双闸门；
 *  2. 产物（表格/图表）由主进程算好随回答一起返回，模型不手写数字；
 *  3. 只读：没有任何写库/发请求的工具，Agent 不可能改动用户数据。
 *
 * 流式：复用 EVENT_CH.aiChatDelta 的同一事件形状（reasoning + toolStep），
 * 渲染层用同一个 useAiChatStream 累积；正文回答随返回值一次性给出
 * （工具轮正文是决策 JSON，流给用户没有意义）。
 */
import type {
  AiChatUsage,
  AiDataAgentPayload,
  AiDataAgentReply,
  AiToolStep,
  AiWorkflowTurn,
  DataAgentArtifact
} from '@shared/api'
import { EVENT_CH } from '@shared/channels'
import { broadcastToWindows } from '../utils/ipc-broadcast'
import { aiConfigured, chatCompletion, type ChatDelta, type ChatMessage } from './ai.service'
import { turnToChatMessage } from './ai-vision'
import {
  DATA_TOOLS_PROMPT,
  MAX_ARTIFACTS,
  MAX_DATA_TOOL_ROUNDS,
  createDataToolContext,
  executeDataTool,
  extractDataReply,
  extractDataToolDecision
} from './data-tools'
import { mainLog } from '../utils/logger'

/** 单轮请求超时：与工作流生成同量级（推理型模型深度思考动辄超过 2 分钟） */
const CHAT_TIMEOUT_MS = 300_000
/**
 * 累计 prompt token 预算：超了就不再继续调工具，直接让模型用已有信息作答。
 * 数据分析的工具结果都是聚合小结果，正常远达不到；这是防失控的兜底闸门。
 */
const PROMPT_TOKEN_BUDGET = 400_000

/** 进行中的 Agent 调用：requestId → controller，停止按钮据此中止 */
const activeAgents = new Map<string, AbortController>()

function broadcastAiDelta(payload: unknown): void {
  broadcastToWindows(EVENT_CH.aiChatDelta, payload)
}

/** 停止按钮入口：中止对应 Agent 调用。false = 该调用不存在或已结束 */
export function stopDataAgent(requestId: string): boolean {
  const controller = activeAgents.get(requestId)
  if (!controller) return false
  controller.abort()
  return true
}

const SYSTEM_PROMPT = [
  '你是 FlowPilot 的数据分析助手。用户引用了若干数据源，向你提出分析问题。',
  '',
  '回答要求：',
  '- 用中文；结论先行：先给结论，再给依据（关键数值、维度、占比）',
  '- 所有数字必须来自工具结果，禁止估算、禁止编造；工具没查到的就说没查到',
  '- 输出 markdown：可用 ## 小标题、**加粗**、有序/无序列表与表格；不要用代码围栏包整段回答',
  '- 涉及排名/占比时给出具体数值与百分比；样本量过小（<5 行）要提示结论不可靠',
  '- 工具结果里已有图表/表格产物时不必在正文重复贴大表，正文只写结论与关键数字',
  '- 与数据无关的通用问题也正常回答，但不要假装查过数据'
].join('\n')

/**
 * 主流程：多轮对话 → 工具循环 → 最终回答。
 * 每轮模型输出二选一：工具决策 JSON（继续循环）或最终回答（结束）。
 */
export async function runDataAgent(payload: AiDataAgentPayload): Promise<AiDataAgentReply> {
  if (!aiConfigured()) {
    throw new Error('尚未配置 AI 服务：请到「设置 → AI 服务」填写 Base URL、模型与 API 密钥')
  }
  const requestId = payload.requestId
  const controller = requestId ? new AbortController() : undefined
  if (requestId && controller) activeAgents.set(requestId, controller)

  // 思考增量实时广播（正文是决策 JSON / 最终回答，不逐字流给用户）
  const onDelta = requestId
    ? (delta: ChatDelta) => {
        if (delta.reasoning) broadcastAiDelta({ requestId, reasoning: delta.reasoning })
      }
    : undefined

  const startedAt = Date.now()
  let promptTokens = 0
  let completionTokens = 0
  let cachedTokens = 0
  const toolCalls: AiToolStep[] = []
  const artifacts: DataAgentArtifact[] = []

  try {
    const ctx = createDataToolContext(payload.dataSourceIds)
    const messages: ChatMessage[] = [{ role: 'system', content: SYSTEM_PROMPT + '\n\n' + DATA_TOOLS_PROMPT }]
    for (const turn of payload.history as AiWorkflowTurn[]) {
      messages.push(turnToChatMessage(turn))
    }
    // 可访问范围放在历史之后（动态尾部段，不破坏前缀缓存）
    const scopeLines = [...ctx.allowed.values()].map(
      (source) => `- ${source.id}｜${source.name}（${source.type}）`
    )
    messages.push({
      role: 'user',
      content: scopeLines.length
        ? `【本轮可访问的数据源】\n${scopeLines.join('\n')}\n用户引用了这些数据源，请围绕它们回答；需要时用工具取数。`
        : '【本轮可访问的数据源】无（用户没有引用任何数据源，或引用的数据源未在设置里授权）。' +
          (ctx.rejected.length
            ? `被拦下的引用：${ctx.rejected.map((item) => `${item.name}（${item.reason === 'missing' ? '不存在' : '未授权'}）`).join('、')}。`
            : '') +
          '此时不要调用任何数据工具：直接说明需要用户先引用数据源，或到「设置 → 数据分析 Agent」授权。'
    })

    const buildUsage = (): AiChatUsage => ({
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
      ...(cachedTokens > 0 ? { cachedTokens } : {}),
      elapsedMs: Date.now() - startedAt
    })

    let reply: string | null = null
    for (let round = 0; round <= MAX_DATA_TOOL_ROUNDS; round++) {
      // 预算闸门：prompt token 累计超限就不再调工具，最后一轮直接要答案
      const budgetExhausted = promptTokens >= PROMPT_TOKEN_BUDGET
      const lastRound = round === MAX_DATA_TOOL_ROUNDS || budgetExhausted
      if (lastRound && round > 0) {
        if (budgetExhausted) mainLog.info(`[data-agent] prompt token 预算耗尽（${promptTokens}），进入收尾轮`)
        // 收尾轮显式禁工具：否则模型可能又吐一个工具决策，白烧一轮等待
        messages.push({
          role: 'user',
          content: '工具调用已到上限。请基于上面已经拿到的工具结果直接给出最终分析回答（markdown），不要再调用工具。'
        })
      }
      const { content, usage } = await chatCompletion(messages, {
        temperature: 0.2,
        timeoutMs: CHAT_TIMEOUT_MS,
        signal: controller?.signal,
        ...(onDelta ? { onDelta } : {}),
        ...(payload.model ? { model: payload.model } : {}),
        // 工具决策是 ~30 token 的小 JSON：思考 token 动辄几千、占单轮等待九成
        ...(lastRound ? {} : { disableThinking: true })
      })
      if (usage) {
        promptTokens += usage.promptTokens ?? 0
        completionTokens += usage.completionTokens ?? 0
        cachedTokens += usage.cachedTokens ?? 0
      }

      // 先按最终回答解析：模型直接给答案就结束（末轮强制走这里）
      if (lastRound) {
        reply = extractDataReply(content)
        break
      }

      let raw: Record<string, unknown> | null = null
      try {
        raw = JSON.parse(content.trim().replace(/^```(?:json)?\s*|\s*```$/g, '')) as Record<string, unknown>
      } catch {
        // 不是 JSON：模型直接写了回答
        reply = extractDataReply(content)
        break
      }
      const decision = extractDataToolDecision(raw)
      if (!decision) {
        // 非工具决策 = 模型给出了最终回答候选
        reply = extractDataReply(content)
        break
      }

      const outcome = await executeDataTool(ctx, decision.name, decision.args)
      const step: AiToolStep = {
        name: decision.name,
        summary: outcome.summary,
        round: round + 1,
        ts: new Date().toISOString()
      }
      toolCalls.push(step)
      if (requestId) broadcastAiDelta({ requestId, toolStep: step })
      if (outcome.artifact && artifacts.length < MAX_ARTIFACTS) {
        artifacts.push({ id: `art-${artifacts.length + 1}`, ...outcome.artifact })
      }
      messages.push({ role: 'assistant', content: content.slice(0, 4_000) })
      messages.push({
        role: 'user',
        content: `【工具 ${decision.name} 结果】\n${JSON.stringify(outcome.result)}`
      })
    }

    if (!reply?.trim()) {
      throw new Error('模型没有给出可用的回答，请换一种问法再试')
    }
    return { reply: reply.trim(), artifacts, toolCalls, usage: buildUsage() }
  } catch (error) {
    // AbortError 两个来源：停止按钮掐外部 signal、超时闸掐内部 signal
    if (error instanceof Error && error.name === 'AbortError') {
      if (controller?.signal.aborted) throw new Error('已停止分析', { cause: error })
      throw new Error(
        `AI 请求超时（${Math.round(CHAT_TIMEOUT_MS / 1000)} 秒未完成）。可重试一次，或到「设置 → AI 服务」切换更快的模型`,
        { cause: error }
      )
    }
    throw error
  } finally {
    if (requestId) activeAgents.delete(requestId)
  }
}
