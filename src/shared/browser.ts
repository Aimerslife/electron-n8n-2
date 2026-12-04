/**
 * 浏览器域契约：内嵌浏览器（CDP 截图流）、元素拾取、选择器生成。
 */

export type SelectorStrategy = 'testid' | 'role' | 'id' | 'text' | 'css' | 'xpath' | 'ai'

export interface SelectorCandidate {
  strategy: SelectorStrategy
  /** 传给 Playwright 的定位表达式主体 */
  selector: string
  /** 回测 locator.count() === 1 的结果 */
  unique: boolean
  /** 0–1，稳定性评分；低于 0.5 时渲染层标黄 */
  score: number
}

/**
 * 带 id / name / placeholder / aria-label / data-* 属性锚点的 XPath 不属于「靠兄弟序定位」，
 * 允许进入降级链；只有类名（contains(@class)）或纯 tag[n] 的路径仍然排除。
 */
function isStableXpath(selector: string): boolean {
  return /^xpath=.*\[@(?:id|name|placeholder|aria-label|role|data-[^=\]]+)=/i.test(selector)
}

/**
 * 选择器降级链（动态匹配的配置侧）：把拾取时回测过的候选按稳定性排序，
 * 剔除主选择器与不可信的候选，作为运行期的备用定位。
 *
 * 剔除规则与理由：
 * - 非唯一候选：多元素页面上会点到「另一个」元素，静默错点比找不到更危险；
 * - xpath：纯兄弟序路径改版必挂，留在链上只会拖慢降级探测；带属性锚点的除外；
 * - 分数过低：非 XPath 低于 0.45、XPath 低于 0.3 的候选基本都是深层结构路径。
 */
export function selectorFallbackChain(
  candidates: SelectorCandidate[],
  primary: string,
  limit = 5
): string[] {
  return candidates
    .filter((candidate) => {
      if (!candidate.unique || candidate.selector === primary) return false
      if (candidate.strategy === 'xpath') {
        return isStableXpath(candidate.selector) && candidate.score >= 0.3
      }
      return candidate.score >= 0.45
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((candidate) => candidate.selector)
}

export interface PickedElement {
  sessionId: string
  tag: string
  id: string | null
  classes: string[]
  text: string
  attributes: Record<string, string>
  boundingBox: { x: number; y: number; width: number; height: number }
  domPath: string
  /**
   * 结构定位键：`/html[1]/body[1]/div[2]/button[1]`
   * 与渲染层解析 HTML 快照时生成的路径完全同构，用于「页面元素 ↔ 结构图节点」双向定位。
   */
  treePath: string
  candidates: SelectorCandidate[]
  /** 最终推荐（最高分且唯一），渲染层默认填入节点配置 */
  recommended: SelectorCandidate
  confidence: number
  /**
   * 元素所在 iframe 的选择器链（最外层在前，最内层最后）。
   *
   * 空数组 = 主文档；单层 iframe 即 `['#amzv-web']`；嵌套时按层级追加。
   * 节点配置里的 `frameSelector` 用 ` >> ` 连接整条链，与引擎、导出脚本的
   * 链式解析保持一致。
   */
  framePath: string[]
}

/** 页面坐标处元素的轻量信息（不生成选择器，只服务结构图定位） */
export interface DomElementInfo {
  tag: string
  id: string | null
  classes: string[]
  text: string
  /** 元素所在文档内的结构定位键（iframe 内即该 frame 文档的局部路径） */
  treePath: string
  /** 主文档坐标下的包围盒 */
  boundingBox: { x: number; y: number; width: number; height: number }
  /** 元素所在 iframe 的选择器链：空数组 = 主文档，与 PickedElement.framePath 同构 */
  framePath: string[]
}

export interface ElementAtResult {
  /** 坐标落在页面外（滚动条、空白）时为 null */
  element: DomElementInfo | null
}

export interface Viewport {
  width: number
  height: number
}

/**
 * 一次「浮层被自动关闭」的记录。
 *
 * 只记「关掉了一个弹窗」没有排障价值：用户真正想知道的是「关的是哪一块、
 * 选择器怎么写才能自己指定」。所以两条 CSS 路径都要带上 ——
 * 容器路径用于判断误杀，控件路径可以直接粘到「自定义关闭选择器」里。
 */
export interface PopupDismissalRecord {
  /** 被判定为浮层的容器路径（可直接用于 highlight / 自定义选择器） */
  containerSelector: string
  /** 容器可读签名：标签 + class + 文案开头，给人看的 */
  container: string
  /** 实际被点击的关闭控件路径 */
  controlSelector: string
  /** 关闭控件描述（aria-label / title / class / 文本） */
  control: string
  /** custom = 命中用户配置的选择器；heuristic = 按关闭语义推断出来的 */
  rule: 'custom' | 'heuristic'
  /** 记录产生时所在 frame 的地址 */
  frameUrl: string
  ts: number
}

/** 所有浏览器事件的公共字段 */
export interface BrowserEventBase {
  sessionId: string
  /**
   * 归属的运行 id（编辑器会话为 null）。
   * 正式运行与编辑器预览是两个独立会话，只靠 sessionId 无法判断「谁该上屏」；
   * 渲染层用 runId 把正在运行的浏览器投屏到编辑器舞台。
   */
  runId?: string | null
}

export type BrowserEvent = BrowserEventBase &
  (
    | {
        type: 'frame'
        dataUrl: string
        width: number
        height: number
        ts: number
      }
    | { type: 'ready'; url: string; title: string; viewport: Viewport }
    | { type: 'navigated'; url: string; title: string }
    | { type: 'picked'; element: PickedElement }
    | { type: 'picking'; enabled: boolean }
    | { type: 'status'; level: 'info' | 'warn' | 'error'; message: string }
    /** 浮层守护关掉了若干层：编辑器「弹窗处理」的监测列表靠它上屏 */
    | { type: 'popup'; items: PopupDismissalRecord[] }
    | { type: 'closed'; reason: string }
  )

export interface BrowserSessionInfo {
  sessionId: string
  workflowId: string
  url: string
  title: string
  viewport: Viewport
  deviceScaleFactor: number
  picking: boolean
  createdAt: string
}

export type MouseAction = 'move' | 'down' | 'up' | 'wheel'

export interface BrowserInputMouse {
  sessionId: string
  action: MouseAction
  x: number
  y: number
  button?: 'left' | 'middle' | 'right'
  clickCount?: number
  deltaX?: number
  deltaY?: number
}

export interface BrowserInputKeyboard {
  sessionId: string
  kind: 'text' | 'press'
  value: string
}

/** HTML 结构树节点（主进程抓取 outerHTML 后由渲染层解析为元素块） */
export interface DomTreeNode {
  key: string
  tag: string
  id: string | null
  classes: string[]
  text: string
  childCount: number
  depth: number
}
