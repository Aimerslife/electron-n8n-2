/**
 * 面包屑的数据形状。
 *
 * 单独成文件（而不是写死在 UiBreadcrumb.vue 里）是因为 ContextBar 要用同一个形状声明 prop，
 * 页面又要在模板里直接写字面量对象 —— 三处引用同一个类型，改形状时只改这里。
 */
import type { IconName } from './icons'

export interface Crumb {
  /** 可见文字；`iconOnly` 时退化为无障碍名（aria-label / tooltip） */
  label?: string
  to?: string
  /** 前缀图标：一般给「空间面板」这类结构性节点用，语义靠图标省宽度 */
  icon?: IconName
  /** 只渲染图标不渲染文字（tooltip + aria-label 兜住可读性） */
  iconOnly?: boolean
}
