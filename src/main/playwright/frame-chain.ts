/**
 * iframe 归属解析：把「某个 frame」翻译成「从主文档进去的选择器链」。
 *
 * 拾取器（session）与执行器（engine）共用这一份实现：
 *  - 拾取时用它回填节点的「所在 iframe」；
 *  - 执行时用它兜底，自动识别元素到底落在哪个 iframe 里。
 *
 * 关键：跨域 iframe 里读不到 `window.frameElement`，但 Playwright 协议层返回的
 * 元素句柄不受同源限制，因此一律走 `frame.frameElement()`。
 */
import type { Frame } from 'playwright-core'

/**
 * 在父文档里为 iframe 元素生成选择器。
 *
 * 会被序列化进页面上下文执行，**不能引用外部变量**（forcePath 通过参数传入）。
 * 优先稳定 id / name，其次退化成 nth-of-type 路径。
 */
function buildFrameSelector(el: unknown, forcePath: boolean): string {
  type ElementLike = {
    id: string
    tagName: string
    nodeType: number
    getAttribute(name: string): string | null
    previousElementSibling: ElementLike | null
    parentElement: ElementLike | null
  }
  const escape = (value: string): string => {
    const css = (globalThis as unknown as { CSS?: { escape?: (input: string) => string } }).CSS
    if (css && typeof css.escape === 'function') return css.escape(value)
    return value.replace(/([^\w-])/g, '\\$1')
  }
  const start = el as ElementLike
  if (!forcePath && start.id && start.id.length <= 80) return `#${escape(start.id)}`
  if (!forcePath) {
    const name = start.getAttribute('name')
    if (name) return `iframe[name="${name.replace(/"/g, '\\"')}"]`
  }
  const parts: string[] = []
  let current: ElementLike | null = start
  while (current && current.nodeType === 1 && parts.length < 8) {
    if (!forcePath && current !== start && current.id) {
      parts.unshift(`#${escape(current.id)}`)
      break
    }
    let index = 1
    let sibling = current.previousElementSibling
    while (sibling) {
      if (sibling.tagName === current.tagName) index += 1
      sibling = sibling.previousElementSibling
    }
    parts.unshift(`${current.tagName.toLowerCase()}:nth-of-type(${index})`)
    current = current.parentElement
  }
  return parts.join(' > ')
}

/** 取「父文档中指向该 iframe 元素」的选择器；解析不出来返回空串 */
export async function frameSelectorOf(frame: Frame): Promise<string> {
  const handle = await frame.frameElement().catch(() => null)
  if (!handle) return ''
  try {
    const parent = frame.parentFrame()
    const preferred = await handle.evaluate(buildFrameSelector, false).catch(() => '')
    if (!preferred) return ''
    if (!parent) return preferred
    // id / name 也可能不唯一：回测一次，不唯一就退化成完整 nth-of-type 路径
    const count = await parent.locator(preferred).count().catch(() => 0)
    if (count === 1) return preferred
    const fallback = await handle.evaluate(buildFrameSelector, true).catch(() => '')
    return fallback || preferred
  } finally {
    await handle.dispose().catch(() => undefined)
  }
}

/**
 * 收集「从主文档到该 frame」的 iframe 选择器链（最外层在前）。
 *
 * 任何一层解析失败都返回空数组：宁可不回填，也不能给出指错 frame 的半截链 ——
 * 那会让节点在错误的文档里查找元素，排查成本远高于手填一次。
 */
export async function frameChainOf(frame: Frame): Promise<string[]> {
  const main = frame.page()?.mainFrame()
  if (!main || frame === main) return []
  const reversed: string[] = []
  let current: Frame | null = frame
  while (current && current !== main) {
    const selector = await frameSelectorOf(current)
    if (!selector) return []
    reversed.push(selector)
    current = current.parentFrame()
  }
  return reversed.reverse()
}
