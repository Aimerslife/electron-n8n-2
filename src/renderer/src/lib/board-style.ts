/**
 * 看板外观解析：widget.appearance → 板级 defaults.appearance → 主题默认。
 *
 * 颜色缺省返回 CSS 变量占位（渲染层直接可用的 var(--x) 形式），
 * 只有显式配置才输出字面色 —— 保证暗色主题下未配置的卡片自动适配。
 */
import type { Dashboard, WidgetAppearance } from '@shared/types'

/** 渲染层可用的解析结果（全部带 CSS 兜底值） */
export interface ResolvedAppearance {
  background: string
  borderWidth: number
  borderStyle: string
  borderColor: string
  radius: number
  padding: number
  shadowClass: string
  shadowVar: string
  titleShow: boolean
  titleAlign: string
  titleSize: number
  titleColor: string
  titleWeight: string
  subtitle: string
  titleDivider: boolean
}

const WEIGHT_MAP: Record<NonNullable<WidgetAppearance['titleWeight']>, string> = {
  normal: '400',
  medium: '500',
  semibold: '600',
  bold: '700'
}

export const SHADOW_MAP: Record<NonNullable<WidgetAppearance['shadow']>, string> = {
  none: 'none',
  sm: 'var(--shadow-1, 0 1px 2px rgba(15,23,42,0.06))',
  md: 'var(--shadow-2, 0 6px 16px rgba(15,23,42,0.10))',
  lg: 'var(--shadow-float, 0 12px 32px rgba(15,23,42,0.18))'
}

/** 全量解析（板级 defaults 兜底 + 主题 CSS 变量兜底） */
export function resolveAppearance(
  widget: WidgetAppearance | null | undefined,
  board: Dashboard | null | undefined
): ResolvedAppearance {
  const defaults = board?.layout?.defaults?.appearance ?? {}
  // 逐键合并：卡片级优先，板级兜底，未配置走主题
  const a = { ...defaults, ...clean(widget) } as WidgetAppearance

  const bgMode = a.bgMode ?? 'theme'
  let background = 'var(--surface-panel)'
  if (bgMode === 'transparent') background = 'transparent'
  else if (bgMode === 'solid' && a.bgColor) background = a.bgColor
  else if (bgMode === 'gradient' && a.bgGradient) {
    background = `linear-gradient(135deg, ${a.bgGradient[0]}, ${a.bgGradient[1]})`
  }

  const borderWidth = a.borderWidth ?? 1
  const titleShow = a.titleShow ?? true

  return {
    background,
    borderWidth,
    borderStyle: a.borderStyle ?? 'solid',
    borderColor: a.borderColor ?? 'var(--border-default)',
    radius: a.radius ?? 8,
    padding: a.padding ?? 0,
    shadowClass: '',
    shadowVar: SHADOW_MAP[a.shadow ?? 'sm'],
    titleShow,
    titleAlign: a.titleAlign ?? 'left',
    titleSize: a.titleSize ?? 12,
    titleColor: a.titleColor ?? 'var(--text-secondary)',
    titleWeight: WEIGHT_MAP[a.titleWeight ?? 'medium'],
    subtitle: a.subtitle ?? '',
    titleDivider: a.titleDivider ?? false
  }
}

/** 去掉 null/undefined 键，避免卡片级显式 null 覆盖板级有效值 */
function clean(a: WidgetAppearance | null | undefined): Partial<WidgetAppearance> {
  if (!a) return {}
  const out: Partial<WidgetAppearance> = {}
  for (const [k, v] of Object.entries(a)) {
    if (v !== null && v !== undefined) (out as Record<string, unknown>)[k] = v
  }
  return out
}

/** 壳层 style 对象（背景/边框/圆角/阴影一次算好） */
export function appearanceStyle(r: ResolvedAppearance): Record<string, string> {
  const style: Record<string, string> = {
    background: r.background,
    borderRadius: `${r.radius}px`,
    boxShadow: r.shadowVar
  }
  // 边框是暗色主题下卡片的唯一边缘表达（surface-panel 与 surface-app 同色，阴影不可见）：
  // 显式配置 none/0 才关闭，其余一律带 hairline
  if (r.borderWidth > 0) {
    style.border = `${r.borderWidth}px ${r.borderStyle} ${r.borderColor}`
  }
  return style
}
