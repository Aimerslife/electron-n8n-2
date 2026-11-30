/**
 * AI 调用节点（ai.chat）：工作流运行中途调用大模型。
 *
 * 复用 ai.service 的 chatCompletion —— 故障转移、同模型网络重试、按模型密钥、
 * 用量统计全部白得；本执行器只负责「提示词模板解析 → 单次调用 → 输出端口」。
 */
import type { NodeExecutor, RunContext } from '../registry'
import { resolveTemplate, unresolvedTemplates } from '../template'
import { chatCompletion } from '../../services/ai.service'

interface AiChatConfig {
  system?: unknown
  prompt?: unknown
  model?: unknown
  temperature?: unknown
  timeoutMs?: unknown
}

/** config 里允许的最大提示词长度（模板解析前校验，防呆） */
const PROMPT_MAX_CHARS = 30_000
const TIMEOUT_MIN_MS = 5_000
const TIMEOUT_MAX_MS = 600_000

function asText(value: unknown): string {
  return typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)
}

export const aiChatExecutor: NodeExecutor = {
  type: 'ai.chat',
  validate(node) {
    const errors: string[] = []
    const prompt = asText((node.config ?? {}).prompt).trim()
    if (!prompt) errors.push('缺少提示词（prompt）—— 在节点配置里填写要交给 AI 的问题或任务')
    return errors
  },
  async run(ctx: RunContext, node) {
    await ctx.waitIfPaused()
    const config = (node.config ?? {}) as AiChatConfig

    const rawPrompt = asText(config.prompt)
    if (rawPrompt.length > PROMPT_MAX_CHARS) {
      throw new Error(`提示词过长（${rawPrompt.length} 字符，上限 ${PROMPT_MAX_CHARS}）`)
    }
    const prompt = resolveTemplate(rawPrompt, ctx).trim()
    const unresolved = unresolvedTemplates(prompt)
    if (unresolved.length) {
      throw new Error(`提示词里有未解析的引用：${unresolved.join('、')} —— 检查上游是否产出了这些字段`)
    }
    if (!prompt) throw new Error('提示词解析后为空 —— 检查引用是否指向了空值')
    // 模板前校验挡不住「配置里只有一个 {{run.bigBody}}、上游却注入几 MB」的情况：
    // 真正送到模型的内容在解析后才有意义，这里复检防止意外 token 消耗与 API 拒绝。
    if (prompt.length > PROMPT_MAX_CHARS) {
      throw new Error(
        `提示词解析后过长（${prompt.length} 字符，上限 ${PROMPT_MAX_CHARS}）—— 上游注入的数据太多，请缩小引用范围或在脚本节点先裁剪`
      )
    }

    const system = asText(config.system).trim() ? resolveTemplate(asText(config.system), ctx).trim() : undefined
    if (system && system.length > PROMPT_MAX_CHARS) {
      throw new Error(`系统提示词解析后过长（${system.length} 字符，上限 ${PROMPT_MAX_CHARS}）`)
    }
    const model = asText(config.model).trim()
    const temperature = Number.isFinite(Number(config.temperature))
      ? Math.min(Math.max(Number(config.temperature), 0), 2)
      : 0.3
    const timeoutMs = Number.isFinite(Number(config.timeoutMs))
      ? Math.min(Math.max(Number(config.timeoutMs), TIMEOUT_MIN_MS), TIMEOUT_MAX_MS)
      : 120_000

    ctx.logger(`AI 调用开始${model ? `（模型 ${model}）` : ''}，提示词 ${prompt.length} 字符`)
    const result = await chatCompletion(
      [
        ...(system ? [{ role: 'system' as const, content: system }] : []),
        { role: 'user' as const, content: prompt }
      ],
      {
        temperature,
        timeoutMs,
        signal: ctx.signal,
        ...(model ? { model } : {})
      }
    )
    const usage = result.usage
    ctx.logger(
      `AI 调用完成${result.model ? `（模型 ${result.model}）` : ''}` +
        (usage ? `，tokens ${usage.promptTokens ?? '?'}/${usage.completionTokens ?? '?'}` +
          (usage.cachedTokens ? `（缓存命中 ${usage.cachedTokens}）` : '') : '')
    )

    return {
      content: result.content,
      ...(result.model ? { model: result.model } : {}),
      ...(usage
        ? {
            usage: {
              promptTokens: usage.promptTokens ?? null,
              completionTokens: usage.completionTokens ?? null,
              ...(usage.cachedTokens ? { cachedTokens: usage.cachedTokens } : {})
            }
          }
        : {})
    }
  }
}
