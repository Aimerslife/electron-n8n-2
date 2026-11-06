/**
 * AI 辅助服务（P2「AI 辅助选择器修复」）。
 *
 * 职责边界：
 *  - AI 服务配置的加密存取（safeStorage；electron-store 只落密文 apiKeyEnc）；
 *  - OpenAI 兼容 chat/completions 调用与输出解析（剥 code fence + JSON 容错）。
 * 它不碰浏览器：LLM 生成的候选选择器真伪由调用方用 selector-gen 的页面回测把关，
 * 模型说「这是按钮」不算数，`locator.count()` 说了才算。
 */
import { net, safeStorage } from 'electron'
import { getSettings } from './config.service'
import { mainLog } from '../utils/logger'

const TIMEOUT_MS = 30_000
/** 候选上限：与提示词约定一致，防御性再截一次 */
const MAX_CANDIDATES = 5

export function aiConfigured(): boolean {
  const { baseUrl, model, apiKeyEnc } = getSettings().ai
  return Boolean(baseUrl.trim() && model.trim() && apiKeyEnc)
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

function decryptApiKey(): string {
  const enc = getSettings().ai.apiKeyEnc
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
  const { baseUrl, model } = getSettings().ai
  const key = decryptApiKey()
  if (!key) throw new Error('AI API 密钥不可用（可能因钥匙串变更失效），请到设置页重新保存')
  const endpoint = `${baseUrl.trim().replace(/\/+$/, '')}/chat/completions`
  const startedAt = Date.now()
  try {
    mainLog.info(`AI 修复请求 → ${endpoint}（model=${model.trim()}）`)
    const response = await net.fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: model.trim(),
        temperature: 0,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: userPrompt(ctx) }
        ]
      }),
      // net.fetch 走 Chromium 网络栈，天然跟随系统代理；30s 超时防挂起
      signal: AbortSignal.timeout(TIMEOUT_MS)
    })
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 300)
      throw new Error(`AI 服务返回 ${response.status}：${detail || response.statusText}`)
    }
    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>
      usage?: { prompt_tokens?: number; completion_tokens?: number }
    }
    const content = data.choices?.[0]?.message?.content ?? ''
    if (!content.trim()) throw new Error('AI 服务返回了空内容')
    const selectors = parseSelectors(content, ctx.selector)
    const usage = data.usage
    mainLog.info(
      `AI 修复完成 ${Date.now() - startedAt}ms，候选 ${selectors.length} 条` +
        (usage ? `，tokens ${usage.prompt_tokens ?? '?'}/${usage.completion_tokens ?? '?'}` : '')
    )
    return selectors
  } catch (error) {
    mainLog.warn(
      `AI 修复失败（${Date.now() - startedAt}ms）：${error instanceof Error ? error.message : String(error)}`
    )
    throw error
  }
}
