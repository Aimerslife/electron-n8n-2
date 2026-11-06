/**
 * 弹窗策略的默认值与归一化。
 *
 * 规则只能有一份：工作流（编辑器里配置）与项目（编排兜底）两处都要读这份 JSON，
 * 各写一套归一化迟早会漂移成「项目里能关掉、编辑器里关不掉」。
 *
 * 存的是 JSON，可能来自更早的版本或被手工改坏的库：布尔字段不是真布尔就回退默认，
 * 选择器只留非空字符串 —— 让「配置坏了」表现为「按默认行为跑」，而不是运行时抛错。
 */
import type { PopupPolicy } from './types'

/** 默认自动关闭浮层、不额外指定选择器：零配置即生效 */
export const DEFAULT_POPUP_POLICY: PopupPolicy = { autoDismiss: true, closeSelectors: [] }

/** 选择器条数上限：与 schema 保持一致，防止误把整段 HTML 粘进来 */
export const MAX_POPUP_SELECTORS = 10

export function normalizePopupPolicy(raw: unknown): PopupPolicy {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_POPUP_POLICY }
  const value = raw as { autoDismiss?: unknown; closeSelectors?: unknown }
  const selectors = Array.isArray(value.closeSelectors)
    ? value.closeSelectors
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter((item) => item.length > 0)
        .slice(0, MAX_POPUP_SELECTORS)
    : []
  return {
    autoDismiss: typeof value.autoDismiss === 'boolean' ? value.autoDismiss : true,
    closeSelectors: selectors
  }
}

/**
 * 把用户输入的一串选择器拆成数组。
 *
 * 中英文逗号与换行都当分隔符：从文档 / 聊天记录里粘贴选择器列表是常见操作，
 * 要求用户先改成统一分隔符只会招来「我填了却不生效」。
 */
export function parsePopupSelectors(input: string): string[] {
  return input
    .split(/[,，\n]/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .slice(0, MAX_POPUP_SELECTORS)
}
