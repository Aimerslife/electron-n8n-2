/**
 * 看板外观解析：widget.appearance → 板级 defaults.appearance → 主题默认。
 *
 * 颜色缺省返回 CSS 变量占位（渲染层直接可用的 var(--x) 形式），
 * 只有显式配置才输出字面色 —— 保证暗色主题下未配置的卡片自动适配。
 */
import type { Dashboard, WidgetAppearance } from '@shared/types'
import { SHADOW_MAP } from '@shared/report/report-pack'
import { resolveBackgroundAlpha } from '@shared/report/report-style'

/** 阴影档位真源在 shared/report/report-pack（看板卡片与报告块导出共用同一套 tokens） */
export { SHADOW_MAP }

/** 看板画布缺省底色（未配置板底色 / 淡出时的下层色） */
export const BOARD_CANVAS_FALLBACK = 'var(--surface-sunken)'

/**
 * 板底色 CSS 值：未配置走主题沉底；配置了就把透明度混到沉底色上。
 *
 * 与报告背景同一口径（不叠伪元素、不用整块 opacity）：画布下面永远是应用沉底色，
 * 按 alpha 与它合成出来的观感就是「板底色半透明」，同时截图 / 导出仍是稳定的不透明像素。
 */
export function boardBackground(background?: string | null, opacity?: number | null): string {
  const color = background?.trim()
  if (!color) return BOARD_CANVAS_FALLBACK
  const alpha = resolveBackgroundAlpha(opacity)
  if (alpha >= 1) return color
  return `color-mix(in srgb, ${color} ${Math.round(alpha * 100)}%, ${BOARD_CANVAS_FALLBACK})`
}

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
  /** 标题图标（已登记的名字才渲染；空串 = 无图标） */
  titleIcon: string
  /* —— 标题框（border + 内背景）：frame=false 时不改变旧观感 —— */
  titleFrame: boolean
  titleBg: string
  titleBorderWidth: number
  titleBorderColor: string
  titleBorderStyle: string
  titleRadius: number
  titleShadowVar: string
  /** 标题框内距（null = 沿用旧版 6px 8px） */
  titlePadding: number | null
  /** 本卡是否锁定（忽略板级默认） */
  locked: boolean
}

const WEIGHT_MAP: Record<NonNullable<WidgetAppearance['titleWeight']>, string> = {
  normal: '400',
  medium: '500',
  semibold: '600',
  bold: '700'
}

/** 全量解析（板级 defaults 兜底 + 主题 CSS 变量兜底） */
export function resolveAppearance(
  widget: WidgetAppearance | null | undefined,
  board: Dashboard | null | undefined
): ResolvedAppearance {
  const own = clean(widget)
  // lockDefaults：本卡只认自己的配置 + 主题，不跟随板级默认（板级主题化时个别卡保持独立观感）
  const locked = own.lockDefaults === true
  const defaults = locked ? {} : (board?.layout?.defaults?.appearance ?? {})
  // 逐键合并：卡片级优先，板级兜底，未配置走主题
  const a = { ...defaults, ...own } as WidgetAppearance

  const bgMode = a.bgMode ?? 'theme'
  let background = 'var(--surface-panel)'
  if (bgMode === 'transparent') background = 'transparent'
  else if (bgMode === 'solid' && a.bgColor) background = a.bgColor
  else if (bgMode === 'gradient' && a.bgGradient) {
    background = `linear-gradient(135deg, ${a.bgGradient[0]}, ${a.bgGradient[1]})`
  }

  const borderWidth = a.borderWidth ?? 1
  const titleShow = a.titleShow ?? true
  const titleBorderWidth = a.titleBorderWidth ?? 0
  const titleBg = a.titleBgColor ?? ''
  const titleShadowVar = SHADOW_MAP[a.titleShadow ?? 'none']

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
    titleDivider: a.titleDivider ?? false,
    titleIcon: a.titleIcon ?? '',
    // 任一「框」信号出现才画框：没配时保持旧的纯文字标题观感（无背景/无边框/无内距）
    titleFrame: titleBorderWidth > 0 || Boolean(titleBg) || titleShadowVar !== 'none',
    titleBg,
    titleBorderWidth,
    titleBorderColor: a.titleBorderColor ?? 'var(--border-default)',
    titleBorderStyle: a.titleBorderStyle ?? 'solid',
    titleRadius: a.titleRadius ?? 8,
    titleShadowVar,
    titlePadding: a.titlePadding ?? null,
    locked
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

/**
 * 标题框 style（边框/圆角/阴影/内背景一次算好）。
 * 没配任何框信号时返回空对象 —— 标题仍是旧版的纯文字，不引入内距与背景。
 */
export function titleFrameStyle(r: ResolvedAppearance): Record<string, string> {
  if (!r.titleFrame) return {}
  const style: Record<string, string> = {
    borderRadius: `${r.titleRadius}px`,
    // 框内留白：有边框/底色时文字贴着线会显得局促；未配框时这条不生效
    padding: r.titlePadding !== null ? `${r.titlePadding}px` : '6px 8px'
  }
  if (r.titleBg) style.background = r.titleBg
  if (r.titleShadowVar !== 'none') style.boxShadow = r.titleShadowVar
  if (r.titleBorderWidth > 0) style.border = `${r.titleBorderWidth}px ${r.titleBorderStyle} ${r.titleBorderColor}`
  return style
}
