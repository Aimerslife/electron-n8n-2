import type { AiWorkflowResult, AiWorkflowTurn } from '@shared/api'

/**
 * AI 对话共享层：面板（编辑器侧栏）与独立聊天页共用的最小编排逻辑。
 * 信任边界不变——生成/规范化/校验都在主进程，这里只组装历史与序列化上一轮结果。
 */

export function toIpcMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 上一轮结果序列化回模型输出格式（多轮续写的最小上下文；超长 code 截断） */
export function serializeResult(result: AiWorkflowResult): string {
  const compact = (config: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(config)) {
      let text: string
      try {
        text = typeof value === 'string' ? value : JSON.stringify(value)
      } catch {
        continue
      }
      out[key] = text.length > 800 ? `${text.slice(0, 800)}…（截断）` : value
    }
    return out
  }
  return JSON.stringify({
    name: result.name,
    type: result.type,
    summary: result.summary,
    nodes: result.graph.nodes.map((n) => ({ type: n.type, name: n.name, config: compact(n.config) })),
    edges: result.graph.edges.map((e) => ({
      source: result.graph.nodes.findIndex((n) => n.id === e.source),
      target: result.graph.nodes.findIndex((n) => n.id === e.target),
      sourceHandle: e.sourceHandle,
      targetHandle: e.targetHandle
    }))
  })
}

/**
 * 组对话历史：失败轮次不进（错误文本会污染模型上下文），结果轮序列化回紧凑 JSON。
 * 只保留最近 29 轮（协议 history 上限 30，给注入消息留 1 条余量）；
 * 单条内容超长截断（协议单条 ≤16000，多节点图的序列化 JSON 可能超限）。
 */
export function buildHistory(
  turns: Array<{ role: string; content: string; result?: AiWorkflowResult; failed?: boolean }>
): AiWorkflowTurn[] {
  return turns
    .filter((turn) => !turn.failed)
    .slice(-29)
    .map((turn) => ({
      role: turn.role as 'user' | 'assistant',
      content: (
        turn.role === 'assistant' && turn.result ? serializeResult(turn.result) : turn.content
      ).slice(0, 15_000)
    }))
}
