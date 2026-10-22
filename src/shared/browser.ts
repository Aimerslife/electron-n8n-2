/**
 * 浏览器域契约：内嵌浏览器（CDP 截图流）、元素拾取、选择器生成。
 */

export type SelectorStrategy = 'testid' | 'role' | 'id' | 'text' | 'css' | 'xpath'

export interface SelectorCandidate {
  strategy: SelectorStrategy
  /** 传给 Playwright 的定位表达式主体 */
  selector: string
  /** 回测 locator.count() === 1 的结果 */
  unique: boolean
  /** 0–1，稳定性评分；低于 0.5 时渲染层标黄 */
  score: number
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
  treePath: string
  boundingBox: { x: number; y: number; width: number; height: number }
}

export interface ElementAtResult {
  /** 坐标落在页面外（滚动条、空白）时为 null */
  element: DomElementInfo | null
}

export interface Viewport {
  width: number
  height: number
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
