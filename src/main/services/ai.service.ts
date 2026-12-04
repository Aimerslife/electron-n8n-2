/**
 * AI 辅助服务（P2「AI 辅助选择器修复」）。
 *
 * 职责边界：
 *  - AI 服务配置的加密存取（safeStorage；electron-store 只落密文 apiKeyEnc）；
 *  - OpenAI 兼容 chat/completions 调用与输出解析（剥 code fence + JSON 容错）。
 * 它不碰浏览器：LLM 生成的候选选择器真伪由调用方用 selector-gen 的页面回测把关，
 * 模型说「这是按钮」不算数，`locator.count()` 说了才算。
 */
import { BrowserWindow, net, safeStorage } from 'electron'
import { EVENT_CH } from '@shared/channels'
import { getSettings } from './config.service'
import {
  FAILOVER_EXTRA,
  isFailoverable,
  isRetryableNetwork,
  NETWORK_RETRIES,
  RETRY_BASE_MS,
  sleepMs
} from './ai-errors'
import { mainLog } from '../utils/logger'
import type { AiNotice, AiTestConnectionPayload, AiTestResult } from '@shared/api'

const TIMEOUT_MS = 30_000
/** 候选上限：与提示词约定一致，防御性再截一次 */
const MAX_CANDIDATES = 5

export function aiConfigured(): boolean {
  const { baseUrl, model, apiKeyEnc } = getSettings().ai
  return Boolean(baseUrl.trim() && model.trim() && apiKeyEnc)
}

/* ------------------------------------------------------------------ */
/* 设置页「测试连接」                                                    */
/* ------------------------------------------------------------------ */

/**
 * 最小连通性验证：发一条 max_tokens=5 的 ping，验证 baseUrl + 密钥 + 模型名三者组合可用，
 * 并回显服务端响应里的真实模型名。刻意不走 chatCompletion——测试允许传输入框里
 * 尚未保存的配置（明文 apiKey 一次性使用，即用即弃），且失败要返回可读原因而非抛异常。
 */
export async function testAiConnection(override?: AiTestConnectionPayload): Promise<AiTestResult> {
  const saved = getSettings().ai
  const baseUrl = (override?.baseUrl ?? saved.baseUrl).trim().replace(/\/+$/, '')
  const model = (override?.model ?? saved.model).trim()
  const key = override?.apiKey?.trim() || decryptApiKey(model)
  if (!baseUrl || !model || !key) {
    return { ok: false, error: '请先填写 Base URL、模型名和 API 密钥' }
  }
  const endpoint = `${baseUrl}/chat/completions`
  const startedAt = Date.now()
  try {
    mainLog.info(`AI 连接测试 → ${endpoint}（model=${model}）`)
    const response = await net.fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model,
        temperature: 0,
        max_tokens: 5,
        messages: [{ role: 'user', content: 'ping' }]
      }),
      // 测试连接要快速反馈，超时远短于正式调用（30s）
      signal: AbortSignal.timeout(12_000)
    })
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 300)
      return { ok: false, error: `AI 服务返回 ${response.status}：${detail || response.statusText}` }
    }
    const data = (await response.json()) as { model?: string }
    const latencyMs = Date.now() - startedAt
    mainLog.info(`AI 连接测试成功 ${latencyMs}ms，服务端模型=${data.model ?? model}`)
    return { ok: true, model: data.model?.trim() || model, latencyMs }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    mainLog.warn(`AI 连接测试失败：${message}`)
    return { ok: false, error: message }
  }
}

/* ------------------------------------------------------------------ */
/* 通用 chat/completions 调用（选择器修复与工作流生成共用）              */
/* ------------------------------------------------------------------ */

/** 多模态内容块：文本或图片（OpenAI vision 的 image_url，值为 data URL） */
export type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  /** 纯文本消息用 string；带图片时用 parts 数组（OpenAI 兼容 vision 格式） */
  content: string | ChatContentPart[]
}

export interface ChatResult {
  content: string
  /** cachedTokens：前缀缓存命中量（prompt_tokens_details.cached_tokens，中转不支持时为空） */
  usage?: { promptTokens?: number; completionTokens?: number; cachedTokens?: number }
  /** 实际完成本次请求的模型（发生故障转移时与请求的默认模型不同） */
  model?: string
}

/** 流式增量：reasoning 是深度思考过程（OpenAI 兼容服务的 reasoning_content 字段），content 是正文 */
export interface ChatDelta {
  reasoning?: string
  content?: string
}

export interface ChatOptions {
  /** 覆盖默认模型（聊天页临时选择）：候选序列以它打头，故障转移仍回落设置清单 */
  model?: string
  temperature?: number
  timeoutMs?: number
  /** 外部中止信号：停止按钮经它掐断 fetch 与 SSE 读取 */
  signal?: AbortSignal
  /** 提供即启用流式（stream:true），思考与正文增量逐段回调 */
  onDelta?: (delta: ChatDelta) => void
  /**
   * 关闭深度思考（GLM 系的 thinking 参数，其他服务商未知字段会被忽略）：
   * 结构化小输出（工具决策 JSON、校验修正）不需要思考——思考 token 动辄几千，
   * 实测占单轮 30-90s 等待的九成。仅非流式短任务传 true。
   */
  disableThinking?: boolean
}

/** AI 过程通知广播：广播给所有窗口，渲染层全局 toast（故障转移 / 校验重试共用） */
export function broadcastAiNotice(notice: AiNotice): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(EVENT_CH.aiNotice, notice)
  }
}

/**
 * 单次模型请求（故障转移的最小单元）：model 参数化；streamedAny 由内部回调包装置位，
 * 标记「正文增量已流给用户」——中途失败时不可故障转移。
 */
async function chatAttempt(
  endpoint: string,
  model: string,
  messages: ChatMessage[],
  opts: ChatOptions | undefined,
  key: string,
  streamedAny: { v: boolean }
): Promise<ChatResult> {
  const startedAt = Date.now()
  const timeoutMs = opts?.timeoutMs ?? TIMEOUT_MS
  // 超时与外部停止两路信号合并；AbortSignal.any 需要 Chromium 116+（Electron 27+）
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const signal = opts?.signal ? AbortSignal.any([timeoutSignal, opts.signal]) : timeoutSignal
  const streaming = Boolean(opts?.onDelta)
  const onDelta = opts?.onDelta
    ? (delta: ChatDelta) => {
        // 只把「正文已流给用户」记为 streamedAny —— reasoning 是思考面板里的内容，
        // 正文一字未出时超时/5xx 仍可换模型或重试，不该被误判成「已流式」而放弃转移
        if (delta.content) streamedAny.v = true
        opts.onDelta!(delta)
      }
    : undefined
  try {
    mainLog.info(`AI 请求 → ${endpoint}（model=${model}${streaming ? '，流式' : ''}${opts?.disableThinking ? '，关闭思考' : ''}）`)
    const response = await net.fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model,
        temperature: opts?.temperature ?? 0,
        messages,
        ...(streaming ? { stream: true } : {}),
        // GLM 系思考开关；不支持该字段的服务商会忽略它，无副作用
        ...(opts?.disableThinking && !streaming ? { thinking: { type: 'disabled' } } : {})
      }),
      signal
    })
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 300)
      throw new Error(`AI 服务返回 ${response.status}：${detail || response.statusText}`)
    }

    if (!streaming || !response.body) {
      const data = (await response.json()) as {
        choices?: Array<{ message?: { content?: string } }>
        usage?: {
          prompt_tokens?: number
          completion_tokens?: number
          prompt_tokens_details?: { cached_tokens?: number }
          cached_tokens?: number
        }
      }
      const content = data.choices?.[0]?.message?.content ?? ''
      if (!content.trim()) throw new Error('AI 服务返回了空内容')
      const usage = data.usage
      // 前缀缓存命中量：OpenAI 兼容字段是 prompt_tokens_details.cached_tokens，
      // 部分中转平铺为 cached_tokens —— 有值说明服务端缓存生效，长对话重发成本大降
      const cached =
        usage?.prompt_tokens_details?.cached_tokens ?? usage?.cached_tokens ?? undefined
      mainLog.info(
        `AI 完成 ${Date.now() - startedAt}ms` +
          (usage ? `，tokens ${usage.prompt_tokens ?? '?'}/${usage.completion_tokens ?? '?'}` : '') +
          (cached != null ? `，缓存命中 ${cached}` : '')
      )
      return {
        content,
        usage: usage
          ? {
              promptTokens: usage.prompt_tokens,
              completionTokens: usage.completion_tokens,
              ...(cached != null ? { cachedTokens: cached } : {})
            }
          : undefined
      }
    }

    /* 流式：SSE 逐段解析，reasoning_content（思考）与 content（正文）分别回调 */
    let content = ''
    let usage: {
      prompt_tokens?: number
      completion_tokens?: number
      prompt_tokens_details?: { cached_tokens?: number }
      cached_tokens?: number
    } | undefined
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    const push = onDelta!
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed.startsWith('data:')) continue
        const data = trimmed.slice(5).trim()
        if (!data || data === '[DONE]') continue
        let chunk: {
          choices?: Array<{ delta?: { content?: string; reasoning_content?: string } }>
          usage?: { prompt_tokens?: number; completion_tokens?: number }
        }
        try {
          chunk = JSON.parse(data)
        } catch {
          continue // 残缺行等待下一段补齐或直接忽略
        }
        if (chunk.usage) usage = chunk.usage
        const delta = chunk.choices?.[0]?.delta
        if (!delta) continue
        const piece: ChatDelta = {}
        if (delta.reasoning_content) piece.reasoning = delta.reasoning_content
        if (delta.content) {
          piece.content = delta.content
          content += delta.content
        }
        if (piece.reasoning || piece.content) push(piece)
      }
    }
    if (!content.trim()) throw new Error('AI 服务返回了空内容')
    const cached =
      usage?.prompt_tokens_details?.cached_tokens ?? usage?.cached_tokens ?? undefined
    mainLog.info(
      `AI 完成（流式）${Date.now() - startedAt}ms` +
        (usage ? `，tokens ${usage.prompt_tokens ?? '?'}/${usage.completion_tokens ?? '?'}` : '') +
        (cached != null ? `，缓存命中 ${cached}` : '')
    )
    return {
      content,
      usage: usage
        ? {
            promptTokens: usage.prompt_tokens,
            completionTokens: usage.completion_tokens,
            ...(cached != null ? { cachedTokens: cached } : {})
          }
        : undefined
    }
  } catch (error) {
    mainLog.warn(
      `AI 请求失败（${Date.now() - startedAt}ms，model=${model}）：${error instanceof Error ? error.message : String(error)}`
    )
    throw error
  }
}

/**
 * OpenAI 兼容 chat/completions 调用，返回首条消息文本与用量。
 * 内置两层容错：①网络层重试——连接失败/限流/5xx 等瞬时错误对同一模型退避重发（上限 NETWORK_RETRIES 次）；
 * ②模型故障转移——重试耗尽或不可重试的错误按清单顺序换下一个候选（上限 FAILOVER_EXTRA 个），
 * 转移成功广播 ai:notice 由渲染层全局 toast；用户停止、流式已出增量、400/402/413 两层都绝不触发。
 * net.fetch 走 Chromium 网络栈，天然跟随系统代理；JSON 输出的解析由调用方负责
 * （各自领域的容错规则不同：选择器有粗抽兜底，工作流生成有校验重试）。
 */
export async function chatCompletion(
  messages: ChatMessage[],
  opts?: ChatOptions
): Promise<ChatResult> {
  const saved = getSettings().ai
  const primary = opts?.model?.trim() || saved.model.trim()
  const endpoint = `${saved.baseUrl.trim().replace(/\/+$/, '')}/chat/completions`
  // 候选序列：默认模型优先，其后按清单顺序补备选（去空、去重），最多额外试 FAILOVER_EXTRA 个
  const candidates = [primary, ...(saved.models ?? []).map((m) => m.trim())]
    .filter((m, i, arr) => m && arr.indexOf(m) === i)
    .slice(0, 1 + FAILOVER_EXTRA)
  let lastError: unknown
  let attempted = 0
  for (let i = 0; i < candidates.length; i++) {
    const model = candidates[i]
    // 每个候选取各自绑定的密钥（未配置专属时回落全局兜底密钥）
    const key = decryptApiKey(model)
    if (!key) throw new Error('AI API 密钥不可用（可能因钥匙串变更失效），请到设置页重新保存')
    const streamedAny = { v: false }
    attempted++
    let result: ChatResult | null = null
    let attemptError: unknown
    // 网络层重试：瞬时抖动（连接失败/限流/5xx）对同一模型退避后原样重发，耗尽才进入故障转移
    for (let retry = 0; ; retry++) {
      try {
        result = await chatAttempt(endpoint, model, messages, opts, key, streamedAny)
        attemptError = null
        break
      } catch (error) {
        attemptError = error
        lastError = error
        if (retry >= NETWORK_RETRIES || !isRetryableNetwork(error, opts, streamedAny.v)) break
        const backoff = RETRY_BASE_MS * 2 ** retry
        mainLog.warn(
          `AI 模型 ${model} 网络错误，${backoff}ms 后重试（第 ${retry + 1}/${NETWORK_RETRIES} 次）：${error instanceof Error ? error.message : String(error)}`
        )
        await sleepMs(backoff, opts?.signal)
      }
    }
    if (result) {
      if (i > 0) {
        mainLog.info(`AI 故障转移成功：${primary} → ${model}`)
        broadcastAiNotice({ kind: 'failover', from: primary, to: model, ts: new Date().toISOString() })
      }
      return { ...result, model }
    }
    const error = attemptError
    if (i === candidates.length - 1 || !isFailoverable(error, opts, streamedAny.v)) break
    mainLog.warn(
      `AI 模型 ${model} 请求失败，尝试下一个候选：${error instanceof Error ? error.message : String(error)}`
    )
  }
  if (attempted > 1 && lastError instanceof Error) {
    // 保留最后一次的原始错误语义，追加尝试轨迹便于定位是哪几个模型都不行
    throw new Error(`${lastError.message}（已尝试模型：${candidates.slice(0, attempted).join(' → ')}）`)
  }
  throw lastError
}

/**
 * 保存明文 API 密钥：加密成 apiKeyEnc 存储串。空串 = 清除。
 * 钥匙串不可用时抛错拒绝保存（与 datasource 的 Basic Auth 密码同一语义）——
 * 密钥明文落 electron-store 是不可接受的降级。
 */
export function encryptApiKey(plain: string): string {
  const trimmed = plain.trim()
  if (!trimmed) return ''
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('系统钥匙串不可用，无法安全保存 API 密钥')
  }
  return safeStorage.encryptString(trimmed).toString('base64')
}

function decryptApiKey(model?: string): string {
  const ai = getSettings().ai
  // 按模型取专属密钥；未配置专属时回落全局兜底密钥
  const enc = (model ? ai.apiKeyEncByModel?.[model] : undefined) || ai.apiKeyEnc
  if (!enc) return ''
  try {
    return safeStorage.decryptString(Buffer.from(enc, 'base64'))
  } catch (error) {
    mainLog.warn('AI API 密钥解密失败（换机器或钥匙串变更），请到设置页重新保存', {
      error: error instanceof Error ? error.message : String(error)
    })
    return ''
  }
}

export interface AiFixContext {
  /** 已失效的原选择器 */
  selector: string
  /** 节点类型（browser.click 等），给模型动作语义 */
  actionType?: string
  pageUrl: string
  pageTitle: string
  /** 精简后的页面 HTML（session.aiPageSnapshot 产出，已剥脚本与长属性） */
  html: string
}

const SYSTEM_PROMPT = [
  '你是网页自动化选择器专家。用户会给你一份网页的精简 HTML、页面 URL 和一个已经失效的 CSS 选择器。',
  '你的任务：推断原选择器原本想定位的元素，为它生成现在仍然有效、且尽可能稳定的新定位表达式。',
  '',
  '硬性要求：',
  '- 只输出一个 JSON 对象，格式 {"selectors": ["表达式1", "表达式2"]}，不要输出任何解释文字或 markdown 代码块以外的内容；',
  '- 表达式必须是 Playwright 选择器引擎语法（可直接传给 page.locator()），按稳定性从高到低排序，最多 5 个；',
  '- 优先级：[data-testid="x"] > role=button[name="文本"] > 唯一 #id > text="短文本" > 语义化 css 路径 > xpath=//…；',
  '- 优先利用 id、name、aria-label、placeholder、type 等语义属性；类名疑似构建工具生成的随机哈希（如 css-1a2b3c）不要用；',
  '- 每个表达式都必须在给出的 HTML 里真实存在对应元素，禁止编造。'
].join('\n')

function userPrompt(ctx: AiFixContext): string {
  const action = ctx.actionType ? `\n- 节点动作：${ctx.actionType}` : ''
  return [
    `- 页面 URL：${ctx.pageUrl}`,
    `- 页面标题：${ctx.pageTitle || '（无）'}${action}`,
    `- 已失效的选择器：${ctx.selector}`,
    '',
    '页面 HTML（已精简）：',
    ctx.html
  ].join('\n')
}

/** 模型输出不合 JSON 时的粗抽模式（明显是选择器形态的片段） */
const SELECTOR_LIKE_PATTERNS: RegExp[] = [
  /xpath=\/\/[^\s"'`]+/g,
  /role=\w+\[[^\]]*\]/g,
  /text="[^"]{1,60}"/g,
  /#[A-Za-z][\w-]+/g,
  /\[data-[a-z-]+="[^"]{1,80}"]/g
]

/**
 * 解析模型输出为候选列表：剥 code fence → JSON.parse → 容错正则兜底。
 * 过滤与原选择器相同的项（等于没修）、非法形态与超长项，去重后截断。
 */
function parseSelectors(content: string, original: string): string[] {
  const fenced = content.match(/```(?:json)?\s*([\s\S]*?)```/)
  const body = (fenced ? fenced[1] : content).trim()
  let collected: string[] = []
  try {
    const parsed = JSON.parse(body) as { selectors?: unknown; selector?: unknown }
    if (Array.isArray(parsed.selectors)) collected = parsed.selectors.filter((s): s is string => typeof s === 'string')
    else if (typeof parsed.selector === 'string') collected = [parsed.selector]
  } catch {
    // JSON 解析失败：从全文粗抽明显是选择器形态的片段（模型偶尔不听话时的兜底）。
    // 拆成多条简单正则逐个 matchAll——单条复杂交替正则在转义嵌套上易踩解析歧义。
    collected = []
    for (const pattern of SELECTOR_LIKE_PATTERNS) {
      for (const match of content.matchAll(pattern)) collected.push(match[0])
    }
  }
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of collected) {
    const selector = item.trim()
    if (!selector || selector === original || selector.length > 500) continue
    const dedupeKey = selector.toLowerCase()
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    result.push(selector)
    if (result.length >= MAX_CANDIDATES) break
  }
  return result
}

/** 调 LLM 生成候选选择器表达式列表（未回测；真伪由调用方在页面上验证） */
export async function fixSelectorCandidates(ctx: AiFixContext): Promise<string[]> {
  const { content, usage } = await chatCompletion([
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: userPrompt(ctx) }
  ])
  const selectors = parseSelectors(content, ctx.selector)
  mainLog.info(
    `AI 修复候选 ${selectors.length} 条` +
      (usage ? `，tokens ${usage.promptTokens ?? '?'}/${usage.completionTokens ?? '?'}` : '')
  )
  return selectors
}
