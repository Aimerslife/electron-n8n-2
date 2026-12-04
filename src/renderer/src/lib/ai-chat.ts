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
  // 直答轮：历史里只保留回答文本本身——下轮模型看到的是自然对话，而非一份空工作流 JSON
  if (result.reply) return result.reply
  const compact = (config: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(config)) {
      let text: string
      try {
        text = typeof value === 'string' ? value : JSON.stringify(value)
      } catch {
        continue
      }
      out[key] = text.length > 800 ? `${text.slice(0, 800)}…（历史展示截断，实际配置请以画布为准）` : value
    }
    return out
  }
  return JSON.stringify({
    name: result.name,
    type: result.type,
    summary: result.summary,
    nodes: result.graph.nodes.map((n) => ({ type: n.type, name: n.name, config: compact(n.config) })),
    edges: result.graph.edges
      .map((e) => ({
        source: result.graph.nodes.findIndex((n) => n.id === e.source),
        target: result.graph.nodes.findIndex((n) => n.id === e.target),
        sourceHandle: e.sourceHandle,
        targetHandle: e.targetHandle
      }))
      // 悬空边写 -1 会诱使模型照抄一条非法连线；直接丢弃更稳
      .filter((e) => e.source >= 0 && e.target >= 0)
  })
}

/**
 * 组对话历史：失败轮次不进（错误文本会污染模型上下文），结果轮序列化回紧凑 JSON。
 * 只保留最近 29 轮（协议 history 上限 30，给注入消息留 1 条余量）；
 * 单条内容超长截断（协议单条 ≤16000，多节点图的序列化 JSON 可能超限）。
 */
/** 历史窗口大小：buildHistory 只保留最近这么多轮（协议 history 上限 30，留 1 条余量） */
export const HISTORY_WINDOW = 29

type HistoryTurn = { role: string; content: string; result?: AiWorkflowResult; failed?: boolean }
export type { HistoryTurn }

/**
 * 按历史窗口切分轮次：失败轮次不进任何一侧；
 * overflow = 被窗口裁掉的早期合格轮次（最早在前，滚动摘要的输入），
 * recent = 窗口内的合格轮次（buildHistory 的输入）。窗口数单一来源，两处永不漂移。
 */
export function splitOverflow(turns: HistoryTurn[]): { overflow: HistoryTurn[]; recent: HistoryTurn[] } {
  const eligible = turns.filter((turn) => !turn.failed)
  const cut = Math.max(0, eligible.length - HISTORY_WINDOW)
  return { overflow: eligible.slice(0, cut), recent: eligible.slice(cut) }
}

/** 轮次转协议轮次（assistant 结果序列化为紧凑 JSON，超长截断）——历史与滚动摘要输入共用 */
export function turnToProtocolTurn(turn: HistoryTurn): AiWorkflowTurn {
  return {
    role: turn.role as 'user' | 'assistant',
    content: (turn.role === 'assistant' && turn.result ? serializeResult(turn.result) : turn.content).slice(0, 15_000)
  }
}

/** 最近一条失败轮压缩成简短提示进历史：模型需要知道自己上次为什么失败，否则会重复同一个错；
 * 更早的失败仍丢弃（失败原文通常是长堆栈，全量回灌会挤掉有效上下文）。 */
function compressLatestFailure(turns: HistoryTurn[]): HistoryTurn[] {
  let idx = -1
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].failed) {
      idx = i
      break
    }
  }
  if (idx < 0) return turns
  return turns.map((turn, i) =>
    i === idx
      ? { role: turn.role, content: `【上次生成失败，避免重复同样的错误】${turn.content.trim().slice(0, 180)}`, failed: false }
      : turn
  )
}

export function buildHistory(turns: HistoryTurn[]): AiWorkflowTurn[] {
  return splitOverflow(compressLatestFailure(turns)).recent.map(turnToProtocolTurn)
}

/**
 * 从 AI 文本回答里提取可应用的脚本代码块。
 * 多块时优先 JS/TS（脚本编辑器只吃 JS），否则取第一块；未闭合的围栏视为半截回答，忽略。
 * 去掉末尾换行，避免替换源码时多出一个空行。
 */
export function extractCodeBlock(text: string): string | null {
  const blocks: Array<{ lang: string; code: string }> = []
  const fence = /```([a-zA-Z0-9_+-]*)\r?\n([\s\S]*?)```/g
  let match: RegExpExecArray | null
  while ((match = fence.exec(text))) {
    const code = match[2].replace(/\r?\n$/, '')
    if (!code.trim()) continue
    blocks.push({ lang: match[1].trim().toLowerCase(), code })
  }
  if (!blocks.length) return null
  const scriptLang = /^(?:js|javascript|jsx|ts|typescript|tsx)$/
  return (blocks.find((block) => scriptLang.test(block.lang)) ?? blocks[0]).code
}
