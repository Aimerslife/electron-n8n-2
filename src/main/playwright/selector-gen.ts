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

const BASE_SCORE: Record<SelectorStrategy, number> = {
  testid: 0.95,
  role: 0.85,
  id: 0.8,
  text: 0.6,
  css: 0.5,
  xpath: 0.3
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

function xpathFromSegments(segments: PickedElementInfo['segments']): string {
  const parts = segments.map((segment) => {
    if (segment.id && isStableId(segment.id)) {
      return `*[@id="${segment.id}"]`
    }
    return `${segment.tag}[${segment.nth}]`
  })
  return `//${parts.join('/')}`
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

  const cssPath = cssPathFromSegments(info.segments)
  if (cssPath) drafts.push({ strategy: 'css', selector: cssPath })

  const xpath = xpathFromSegments(info.segments)
  if (xpath) drafts.push({ strategy: 'xpath', selector: `xpath=${xpath}` })

  const candidates: SelectorCandidate[] = []
  const seen = new Set<string>()

  for (const draft of drafts) {
    if (!draft.selector || seen.has(draft.selector)) continue
    seen.add(draft.selector)

    const { unique, valid } = await backtest(root, draft.selector)
    if (!valid) continue

    let score = BASE_SCORE[draft.strategy]
    if (unique) score = Math.min(0.99, score + 0.04)
    // 不唯一的高优先级策略要降权，让位给虽然「低级」但真正唯一的选择器
    else score *= 0.45
    // 路径越深越脆
    if (draft.strategy === 'css' || draft.strategy === 'xpath') {
      const depth = info.segments.length
      score = Math.max(0.12, score - Math.max(0, depth - 2) * 0.05)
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

  candidates.sort((a, b) => Number(b.unique) - Number(a.unique) || b.score - a.score)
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
