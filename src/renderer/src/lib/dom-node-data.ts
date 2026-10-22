/** DOM 结构图节点的 data 契约（面板与节点卡片共用，避免从 SFC 里导类型） */
import type { TreeElement } from './dom-tree'

/** 竖向树固定端口：父节点底部出、子节点顶部进 */
export const DOM_OUT_HANDLE = 'dom-out'
export const DOM_IN_HANDLE = 'dom-in'

export interface DomNodeData {
  el: TreeElement
  expanded: boolean
  hasChildren: boolean
  /** 未展开时的隐藏子元素数量（用于 +N 徽标） */
  hiddenChildren: number
  selected: boolean
  dimmed: boolean
  flashing: boolean
  onToggle: (treePath: string) => void
}
