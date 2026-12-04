/**
 * 选择器生成与唯一性回测。
 *
 * 核心约束（对应开发文档 7.3）：**生成时必须在真实页面上回测 `locator.count() === 1`**，
 * 不唯一的候选要么加限定词、要么降分，绝不能凭标签名猜一个「看起来对」的选择器。
 *
 * 输出统一为 Playwright 选择器引擎语法（可直接喂给 page.locator()）：
 *   [data-testid="x"] | role=button[name="搜索"] | #id | text="立即购买" | css 路径 | xpath=//...
 */
import type { Page } from 'playwright-core'
import type { SelectorCandidate, SelectorStrategy } from '@shared/browser'

/**
 * 能以选择器换 locator 的宿主。
 *
 * Page / Frame / FrameLocator 都满足这个形状：回测必须发生在**元素真正所在的 frame**里，
 * 否则 iframe 内的选择器在主文档上 count() 恒为 0，全部候选都会被误判成「不唯一」。
 */
export type LocatorHost = Pick<Page, 'locator'>

export interface PickedElementInfo {
  tag: string
  id: string | null
  classes: string[]
  text: string
  attributes: Record<string, string>
  boundingBox: { x: number; y: number; width: number; height: number }
  segments: Array<{ tag: string; id: string | null; classes: string[]; nth: number }>
  /** 结构定位键（picker 脚本生成）；由 CSS 选择器反查时可能缺失 */
  treePath?: string
}

/**
 * 策略基准分：**语义定位优先于结构路径**。
 *
 * testid / role+name / text 都锚在「元素是什么」上，页面改版（插兄弟、加包裹层、
 * 类名重排）时通常仍能命中；css / xpath 锚在「元素在哪条路径上」，结构一动就失效。
 * 因此语义策略的基准分整体高于结构策略，非唯一的语义候选降权后也仍可能与
 * css 候选一较高下，避免推荐项落在脆弱的 nth-of-type 路径上。
 */
const BASE_SCORE: Record<SelectorStrategy, number> = {
  testid: 0.95,
  role: 0.86,
  id: 0.78,
  text: 0.7,
  css: 0.46,
  xpath: 0.28,
  /** AI 兜底候选的基准分：真伪靠下面的 verifySelectorCandidate 回测落分，不从形态猜 */
  ai: 0.55
}

/**
 * AI 兜底候选的单点回测（P2）：真实页面上 `count()` 与可见性落分。
 * 与规则式生成不同——这里表达式来自 LLM，模型说的不算，count 说了才算：
 * count=0 直接淘汰（null），语法非法（locator 抛错）同样淘汰；可见性作为加分项。
 */
export async function verifySelectorCandidate(
  host: LocatorHost,
  selector: string
): Promise<SelectorCandidate | null> {
  try {
    const locator = host.locator(selector)
    const count = await locator.count()
    if (count === 0) return null
    const unique = count === 1
    let visible = false
    try {
      visible = await locator.first().isVisible()
    } catch {
      // 可见性探测失败不影响候选资格，只影响分数
    }
    return { strategy: 'ai', selector, unique, score: unique ? (visible ? 0.9 : 0.6) : 0.3 }
  } catch {
    return null
  }
}

/** 隐式角色的最小推导表：只覆盖我们实际会遇到的表单与交互元素 */
function implicitRole(info: PickedElementInfo): string | null {
  const tag = info.tag
  const type = (info.attributes.type ?? '').toLowerCase()
  switch (tag) {
    case 'button':
      return 'button'
    case 'a':
      return info.attributes.href ? 'link' : null
    case 'select':
      return 'combobox'
    case 'textarea':
      return 'textbox'
    case 'img':
      return 'img'
    case 'input':
      if (type === 'checkbox') return 'checkbox'
      if (type === 'radio') return 'radio'
      if (type === 'submit' || type === 'button' || type === 'reset') return 'button'
      if (type === 'search') return 'searchbox'
      return 'textbox'
    default:
      if (info.attributes.role) return info.attributes.role
      if (tag === 'h1' || tag === 'h2' || tag === 'h3') return 'heading'
      return null
  }
}

function accessibleName(info: PickedElementInfo): string {
  const aria = info.attributes['aria-label']
  if (aria) return aria
  const labelled = info.attributes['aria-labelledby']
  if (labelled) return labelled
  const candidate =
    info.attributes.placeholder ??
    info.attributes.title ??
    info.attributes.alt ??
    info.attributes.value ??
    info.text
  return (candidate ?? '').replace(/\s+/g, ' ').trim().slice(0, 60)
}

function escapeAttribute(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/** CSS.escape 是浏览器 API，主进程里需要自备一份最小实现 */
function cssEscape(value: string): string {
  if (!value) return value
  const escaped = value.replace(/[^a-zA-Z0-9_-]/g, (ch) => `\\${ch}`)
  // CSS 标识符不能以数字开头，需用十六进制转义
  if (/^[0-9]/.test(escaped)) return `\\3${escaped[0]} ${escaped.slice(1)}`
  return escaped
}

/** id 是否「稳定」：带长哈希或纯数字后缀的 id 往往每次渲染都变 */
function isStableId(id: string): boolean {
  if (id.length > 60) return false
  if (/[0-9a-f]{8,}/i.test(id)) return false
  if (/\d{4,}/.test(id)) return false
  return true
}

function cssPathFromSegments(segments: PickedElementInfo['segments']): string {
  const parts: string[] = []
  for (const segment of segments) {
    if (segment.id && isStableId(segment.id)) {
      parts.push(`#${cssEscape(segment.id)}`)
      break
    }
    const classes = segment.classes.map((c) => `.${cssEscape(c)}`).join('')
    // 有稳定类名时优先用类名，否则回退 nth-of-type
    parts.push(classes ? `${segment.tag}${classes}` : `${segment.tag}:nth-of-type(${segment.nth})`)
  }
  return parts.join(' > ')
}

/** XPath 字符串字面量：单引号优先，两边都有时用 concat 拼 */
function xpathLiteral(value: string): string {
  if (!value.includes("'")) return `'${value}'`
  if (!value.includes('"')) return `"${value}"`
  const parts: string[] = []
  value.split("'").forEach((piece, index) => {
    if (index > 0) parts.push('"' + "'" + '"')
    parts.push(`'${piece}'`)
  })
  return `concat(${parts.join(', ')})`
}

/** 与 picker-script 的 stableClasses 同口径：过滤 CSS-in-JS 随机类名 */
function isStableClass(name: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9_-]*$/.test(name) && name.length <= 40 && !/[0-9a-f]{6,}/i.test(name)
}

function classPredicate(name: string): string {
  return `contains(concat(' ', normalize-space(@class), ' '), ' ${name} ')`
}

/**
 * 一段 XPath：id → class/属性锚点 → 同标签兄弟序号（最后的兜底）。
 * 有锚点时不再附加 [nth]：锚点本身已界定元素，带上序号只会让插入兄弟节点时整体失效。
 */
function xpathStep(
  segment: PickedElementInfo['segments'][number],
  leaf: boolean,
  attributes: Record<string, string>
): string {
  if (segment.id && isStableId(segment.id)) return `*[@id=${xpathLiteral(segment.id)}]`
  const tests: string[] = []
  for (const cls of (segment.classes ?? []).filter(isStableClass).slice(0, 2)) {
    tests.push(classPredicate(cls))
  }
  if (leaf) {
    for (const key of ['data-testid', 'data-test', 'name', 'placeholder', 'aria-label', 'role', 'type']) {
      const value = attributes[key]
      if (value) tests.push(`@${key}=${xpathLiteral(value)}`)
    }
  }
  const tag = /^[a-zA-Z][\w-]*$/.test(segment.tag) ? segment.tag : '*'
  return tests.length ? `${tag}[${tests.join(' and ')}]` : `${tag}[${segment.nth}]`
}

/** 相对 XPath：祖先用稳定类名锚定，叶子额外用 name/placeholder 等属性锚定 */
function xpathFromSegments(info: PickedElementInfo): string {
  if (!info.segments.length) return ''
  const last = info.segments.length - 1
  const parts = info.segments.map((segment, index) =>
    xpathStep(segment, index === last, info.attributes)
  )
  return `//${parts.join('/')}`
}

/**
 * 绝对 XPath：直接用拾取脚本回传的 treePath（/html[1]/body[1]/...）。
 * segments 最多 12 段，深层元素会被截成「//div[1]」这种任意起点；
 * treePath 没有这个上限，能避免半截路径匹配到页面别处的同构节点。
 */
function xpathFromTreePath(info: PickedElementInfo): string {
  const tree = (info.treePath ?? '').trim()
  if (!/^\/html\[1\]/i.test(tree)) return ''
  const segments = tree.split('/').filter(Boolean)
  if (!segments.length) return ''
  const leaf = info.segments[info.segments.length - 1]
  if (leaf && /^[a-zA-Z][\w-]*\[\d+\]$/.test(segments[segments.length - 1])) {
    segments[segments.length - 1] = xpathStep(leaf, true, info.attributes)
  }
  return `/${segments.join('/')}`
}

async function backtest(
  root: LocatorHost,
  selector: string
): Promise<{ unique: boolean; valid: boolean }> {
  try {
    const count = await root.locator(selector).count()
    return { unique: count === 1, valid: true }
  } catch {
    return { unique: false, valid: false }
  }
}

export interface GeneratedSelector {
  candidates: SelectorCandidate[]
  recommended: SelectorCandidate
  confidence: number
  describe: string
}

/** 候选是否带语义/属性锚点：排序时优先于纯 nth 结构路径 */
function hasSemanticAnchor(selector: string): boolean {
  if (selector.startsWith('xpath=')) {
    return /\[@(?:id|name|placeholder|aria-label|role|data-[^=\]]+)=|contains\(@class/i.test(selector)
  }
  return /^\[data-|^role=|^#|^text=|\[[a-z-]+=|\.[a-zA-Z_-]/i.test(selector)
}

export async function generateSelectors(
  root: LocatorHost,
  info: PickedElementInfo
): Promise<GeneratedSelector> {
  const drafts: Array<{ strategy: SelectorStrategy; selector: string }> = []

  // 注意：必须沿用页面上真实存在的属性名（data-testid 与 data-test 不能混淆）
  const testIdAttr = info.attributes['data-testid']
    ? 'data-testid'
    : info.attributes['data-test']
      ? 'data-test'
      : null
  if (testIdAttr) {
    drafts.push({
      strategy: 'testid',
      selector: `[${testIdAttr}="${escapeAttribute(info.attributes[testIdAttr])}"]`
    })
  }

  const role = implicitRole(info)
  const name = accessibleName(info)
  if (role && name) {
    drafts.push({ strategy: 'role', selector: `role=${role}[name="${escapeAttribute(name)}"]` })
  }

  if (info.id && isStableId(info.id)) {
    drafts.push({ strategy: 'id', selector: `#${info.id}` })
  }

  const shortText = (info.text ?? '').replace(/\s+/g, ' ').trim()
  if (shortText && shortText.length <= 40) {
    drafts.push({ strategy: 'text', selector: `text="${escapeAttribute(shortText)}"` })
  }

  // 叶子上的稳定属性：比 12 层 nth 路径稳得多，优先作为 CSS 候选参与回测
  const anchorAttrs = ['data-testid', 'data-test', 'name', 'placeholder', 'aria-label', 'role']
  for (const key of anchorAttrs) {
    const value = info.attributes[key]
    if (value) {
      drafts.push({
        strategy: 'css',
        selector: `${info.tag}[${key}="${escapeAttribute(value)}"]`
      })
    }
  }

  const cssPath = cssPathFromSegments(info.segments)
  if (cssPath) drafts.push({ strategy: 'css', selector: cssPath })

  // 两条 XPath：带锚点的相对路径 + 根节点的绝对路径（避免被 12 段截断成 //div[1]）
  for (const xpath of [xpathFromSegments(info), xpathFromTreePath(info)]) {
    if (xpath) drafts.push({ strategy: 'xpath', selector: `xpath=${xpath}` })
  }

  const candidates: SelectorCandidate[] = []
  const seen = new Set<string>()

  for (const draft of drafts) {
    if (!draft.selector || seen.has(draft.selector)) continue
    seen.add(draft.selector)

    const { unique, valid } = await backtest(root, draft.selector)
    if (!valid) continue

    const anchored = hasSemanticAnchor(draft.selector)
    // 带 class / 属性锚点的结构路径按 CSS 基准对待；纯兄弟序仍是最低档
    let score =
      anchored && (draft.strategy === 'xpath' || draft.strategy === 'css')
        ? Math.max(BASE_SCORE[draft.strategy], BASE_SCORE.css)
        : BASE_SCORE[draft.strategy]
    if (unique) score = Math.min(0.99, score + 0.04)
    // 不唯一的高优先级策略要降权，让位给虽然「低级」但真正唯一的选择器
    else score *= 0.45

    if (draft.strategy === 'css' || draft.strategy === 'xpath') {
      // 深度按选择器自身算：属性锚定候选不应被 12 段祖先链拖累
      const depth =
        draft.strategy === 'xpath'
          ? draft.selector.replace(/^xpath=/, '').split('/').filter(Boolean).length
          : draft.selector.split('>').length
      score = Math.max(0.12, score - Math.max(0, depth - 2) * (anchored ? 0.01 : 0.05))
      // 类名 / 属性锚点比纯兄弟序稳：回补一点分数，但仍低于语义策略
      if (anchored) score = Math.min(0.99, score + 0.05)
    }
    // 靠兄弟序定位（:nth-of-type）的 CSS：前面插一个兄弟节点就整体偏移，比类名路径更脆
    if (draft.strategy === 'css' && draft.selector.includes(':nth-of-type(')) {
      score = Math.max(0.12, score - 0.06)
    }

    candidates.push({
      strategy: draft.strategy,
      selector: draft.selector,
      unique,
      score: Number(score.toFixed(3))
    })
  }

  if (!candidates.length) {
    const fallback: SelectorCandidate = {
      strategy: 'css',
      selector: info.tag,
      unique: false,
      score: 0.1
    }
    return {
      candidates: [fallback],
      recommended: fallback,
      confidence: 0.1,
      describe: `<${info.tag}>`
    }
  }

  // 唯一性 → 是否带锚点 → 分数：纯 nth 结构路径即便唯一，也不该压过带语义锚点的候选
  candidates.sort(
    (a, b) =>
      Number(b.unique) - Number(a.unique) ||
      Number(hasSemanticAnchor(b.selector)) - Number(hasSemanticAnchor(a.selector)) ||
      b.score - a.score
  )
  const recommended = candidates[0]
  const label = shortText || info.attributes.placeholder || info.attributes['aria-label'] || ''

  return {
    candidates,
    recommended,
    confidence: recommended.score,
    describe: `<${info.tag}>${label ? ` ${label.slice(0, 40)}` : ''}`
  }
}

export function buildCssPath(segments: PickedElementInfo['segments']): string {
  return cssPathFromSegments(segments)
}

/* ---------------- 选择器修复建议（R2）：失效选择器的相似变体 ---------------- */

interface SelectorSegment {
  tag: string
  classes: string[]
  nth: number | null
}

/** 逐段解析组合 CSS 选择器（`div.a > span.b:nth-of-type(2)`）；含其他语法时返回 null */
function parseCssSelector(selector: string): SelectorSegment[] | null {
  const parts = selector.split('>').map((part) => part.trim())
  if (!parts.length || parts.some((part) => !part)) return null
  const segments: SelectorSegment[] = []
  for (const part of parts) {
    const match = part.match(/^([a-zA-Z][\w-]*)((?:\.[\w-]+)*)(?::nth-of-type\((\d+)\))?$/)
    if (!match) return null
    segments.push({
      tag: match[1].toLowerCase(),
      classes: match[2] ? match[2].split('.').filter(Boolean) : [],
      nth: match[3] ? Number(match[3]) : null
    })
  }
  return segments
}

function renderSegment(segment: SelectorSegment, classCount: number, keepNth: boolean): string {
  const classes = segment.classes
    .slice(0, classCount)
    .map((c) => `.${cssEscape(c)}`)
    .join('')
  const nth = keepNth && segment.nth ? `:nth-of-type(${segment.nth})` : ''
  return `${segment.tag}${classes}${nth}`
}

/**
 * 失效选择器的「相似元素」变体，按特异性从高到低排列（R2 修复建议）。
 *
 * 网站改版的常见形态：插入兄弟节点（nth 全体偏移）、外包一层容器（父级链失效）、
 * 类名重排（BEM 修饰类变化）。变体依次放宽：去兄弟序 → 收窄类名 → 放宽父级 → 只看叶子。
 * `#id`、`text=`、`role=`、`xpath=` 等语法无法从选择器本身推断相似特征，
 * 返回空数组，由调用方提示手动拾取。
 */
export function selectorVariants(selector: string): string[] {
  const segments = parseCssSelector(selector)
  if (!segments) return []
  const last = segments.length - 1
  const variants: string[] = []

  const render = (lastClasses: number, trimParents: boolean): string =>
    segments
      .map((segment, index) => {
        const classCount =
          index === last ? lastClasses : trimParents && index === last - 1 ? 0 : segment.classes.length
        return renderSegment(segment, classCount, false)
      })
      .join(' > ')

  const push = (value: string): void => {
    if (value && !variants.includes(value)) variants.push(value)
  }

  // V1：只去掉兄弟序——插入一个兄弟节点时 nth 全体偏移而真实结构没变
  push(segments.map((s) => renderSegment(s, s.classes.length, false)).join(' > '))
  // V2：叶子只留第一个类（修饰类常变，块名稳定）
  push(render(1, false))
  // V3：再放宽倒数第二段的类（外包一层容器时父级组合失效）
  push(render(1, true))
  // V4：只看叶子本身——结构重排后只有元素自身形态可信
  push(renderSegment(segments[last], 1, false))
  push(renderSegment(segments[last], 0, false))
  return variants
}
