/**
 * 报告整体样式的唯一解析口径：预览与导出（HTML/PDF）共用。
 *
 * 主题里存的是「用户意图」（可能缺省、可能超范围），这里统一收敛成可直接落到
 * CSS 的具体值，避免页面与导出各写一套默认值而出现「预览与导出一致性」偏差。
 */
import type { ReportDocTheme, ReportStylePack } from '@shared/types'
import { packTokenVars, resolveReportPack } from './report-pack'

/** 背景图铺法：铺满 / 完整显示 / 平铺 */
export type ReportBackgroundFit = 'cover' | 'contain' | 'repeat'

export interface ReportSurfaceStyle {
  /** 背景色（CSS color）；null = 跟随应用主题 */
  background: string | null
  /** 背景图（data URL 或 http(s) URL）；null = 无 */
  backgroundImage: string | null
  backgroundFit: ReportBackgroundFit
  /** 背景不透明度（0–1；1 = 不透明）。色与图一起淡出 */
  backgroundOpacity: number
  /** 子块间距（px） */
  gap: number
  /** 子块圆角（px） */
  radius: number
  /** 子块边框宽度（px）；0 = 无边框 */
  borderWidth: number
  /** 子块边框色（CSS color）；null = hairline token */
  borderColor: string | null
}

export const REPORT_STYLE_DEFAULTS = {
  gap: 16,
  radius: 12,
  borderWidth: 1,
  /** 背景完全不透明：未配置透明度时保留原输出（导出 HTML 的 body 内联样式逐字不变） */
  backgroundOpacity: 1
} as const

export const REPORT_STYLE_LIMITS = {
  gap: { min: 0, max: 48 },
  radius: { min: 0, max: 32 },
  /** 背景不透明度（百分比整数；100 = 不透明） */
  backgroundOpacity: { min: 0, max: 100 }
} as const

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)))
}

/** 空串 / 纯空白视为「未设置」，避免存进主题里出现空样式 */
function text(value: string | undefined | null): string | null {
  const trimmed = value?.trim()
  return trimmed ? trimmed : null
}

/**
 * 报告标题（封面标题区）是否显示：缺省显示，仅显式 false 关闭。
 * 预览与导出共用，避免「页面隐藏了、导出还在」。
 */
export function reportTitleVisible(theme?: ReportDocTheme | null): boolean {
  return theme?.showTitle !== false
}

/**
 * 背景透明度（0–100 百分比整数）→ 0–1 的 alpha。
 * 缺省 / 非法值一律 1（不透明）—— 未配置透明度的报告输出必须逐字不变。
 */
export function resolveBackgroundAlpha(opacity?: number | null): number {
  if (opacity == null || !Number.isFinite(opacity)) return REPORT_STYLE_DEFAULTS.backgroundOpacity
  const pct = clamp(opacity, REPORT_STYLE_LIMITS.backgroundOpacity.min, REPORT_STYLE_LIMITS.backgroundOpacity.max)
  return pct / 100
}

export function resolveReportStyle(theme?: ReportDocTheme | null, pack?: ReportStylePack | null): ReportSurfaceStyle {
  // 风格包给「整体默认」，文档 theme 是「本报告微调」—— 同名字段 theme 优先
  const base = pack?.blocks
  const gap = theme?.blockGap ?? base?.gap
  const radius = theme?.blockRadius ?? base?.radius
  const borderOff = theme?.blockBorder === false || (theme?.blockBorder == null && base?.border === false)
  return {
    background: text(theme?.background) ?? text(pack?.tokens?.surface),
    backgroundImage: text(theme?.backgroundImage),
    backgroundFit: theme?.backgroundFit ?? 'cover',
    backgroundOpacity: resolveBackgroundAlpha(theme?.backgroundOpacity),
    gap: Number.isFinite(gap)
      ? clamp(gap as number, REPORT_STYLE_LIMITS.gap.min, REPORT_STYLE_LIMITS.gap.max)
      : REPORT_STYLE_DEFAULTS.gap,
    radius: Number.isFinite(radius)
      ? clamp(radius as number, REPORT_STYLE_LIMITS.radius.min, REPORT_STYLE_LIMITS.radius.max)
      : REPORT_STYLE_DEFAULTS.radius,
    // 显式关闭才无边框：缺省保持设计系统的 hairline 描边
    borderWidth: borderOff ? 0 : REPORT_STYLE_DEFAULTS.borderWidth,
    borderColor: text(theme?.blockBorderColor) ?? text(base?.borderColor)
  }
}

/** 背景图 → background-size / background-repeat（repeat 用原图尺寸平铺） */
export function backgroundImageCss(fit: ReportBackgroundFit): {
  backgroundSize: string
  backgroundRepeat: string
} {
  if (fit === 'contain') return { backgroundSize: 'contain', backgroundRepeat: 'no-repeat' }
  if (fit === 'repeat') return { backgroundSize: 'auto', backgroundRepeat: 'repeat' }
  return { backgroundSize: 'cover', backgroundRepeat: 'no-repeat' }
}

/**
 * 预览容器的背景内联样式。
 * 有图时同时给底色（图不透明区域之外看到的是底色），无自定义底色则回落应用沉底。
 *
 * 透明度（backgroundOpacity）用「与下层色合成」表达：导出纸张是白、预览是应用沉底，
 * 二者都是已知的不透明底层，按 alpha 混过去与真透明观感一致，同时避开了
 * `::before` 叠层（导出 PDF 跨页不可靠）与整块 opacity（会连正文一起淡掉）。
 * opacity = 100 时走原路返回，保证未配置透明度的输出逐字不变。
 */
export function reportBackgroundCss(
  style: ReportSurfaceStyle,
  fallbackColor = 'var(--surface-sunken)'
): Record<string, string> {
  const alpha = style.backgroundOpacity
  // 没配背景就没什么可淡出的：走原路，保证「未配置样式」的导出逐字不变
  if (alpha >= 1 || (!style.background && !style.backgroundImage)) {
    const css: Record<string, string> = {
      backgroundColor: style.background ?? fallbackColor
    }
    if (!style.backgroundImage) return css
    css.backgroundImage = `url("${style.backgroundImage}")`
    css.backgroundPosition = 'center'
    Object.assign(css, backgroundImageCss(style.backgroundFit))
    return css
  }

  const pct = Math.round(alpha * 100)
  const base = style.background ?? fallbackColor
  // 只有底色：直接与下层色（预览=沉底画布 / 导出=白纸）按 alpha 合成
  if (!style.backgroundImage) {
    return { backgroundColor: `color-mix(in srgb, ${base} ${pct}%, ${fallbackColor})` }
  }
  // 有底图：底色也按 alpha 压到下层色，再叠图，最后盖一层「下层色半透明」把图一起压淡
  // —— 图不透明处 = alpha * 图 + (1-alpha) * 下层色，与真透明观感一致
  const wash = `color-mix(in srgb, ${base} ${100 - pct}%, transparent)`
  const fit = backgroundImageCss(style.backgroundFit)
  const css: Record<string, string> = {
    // 没配自定义底色时下层色本身就是这张「纸」，无需再与自身混色
    backgroundColor: style.background ? `color-mix(in srgb, ${base} ${pct}%, ${fallbackColor})` : base,
    backgroundImage: `linear-gradient(${wash}, ${wash}), url("${style.backgroundImage}")`,
    backgroundPosition: 'center',
    backgroundSize: `auto, ${fit.backgroundSize}`,
    backgroundRepeat: `no-repeat, ${fit.backgroundRepeat}`
  }
  return css
}

/** 记录 → 内联 style 字符串（camelCase 转 kebab-case） */
function inlineCss(record: Record<string, string | number>): string {
  return Object.entries(record)
    .map(([key, value]) => `${key.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`)}:${value}`)
    .join(';')
}

/**
 * 报告内容块的外观变量（预览与导出共用同一套变量名）。
 *
 * 预览端把它们写在报告容器上，值随应用主题与用户样式变化；导出端写在 <body> 内联
 * 样式上（导出的 HTML 没有 tokens.css，CSS 里每个 var() 都带导出口径的兜底值）。
 * 只有用户显式配置的颜色才下发 —— 未配置时交给各端 CSS 的兜底，保证预览能跟主题走。
 */
export function reportCssVars(style: ReportSurfaceStyle): Record<string, string> {
  const vars: Record<string, string> = {
    '--rd-block-gap': `${style.gap}px`,
    '--rd-block-radius': `${style.radius}px`,
    '--rd-border-width': `${style.borderWidth}px`
  }
  if (style.borderColor) vars['--rd-border-color'] = style.borderColor
  return vars
}

/**
 * 用户是否显式配置过整体样式（未配置的报告导出保持原「纯文档」观感）。
 * 选了风格包也算「配置过」—— 风格包定义的就是一种版面。
 */
export function hasReportStyle(theme?: ReportDocTheme | null, pack?: ReportStylePack | null): boolean {
  return Boolean(
    pack ||
      theme?.background ||
      theme?.backgroundImage ||
      theme?.blockGap != null ||
      theme?.blockRadius != null ||
      theme?.blockBorder === false ||
      theme?.blockBorderColor
  )
}

/**
 * 导出（HTML / PDF）用的样式文本：与预览同一套解析，只是色值兜底换成导出主题的
 * 白底 / 浅色 hairline。返回空 sectionStyle 表示用户没配置过样式（保持原版面）。
 */
export function reportExportCss(theme?: ReportDocTheme | null, pack?: ReportStylePack | null): {
  configured: boolean
  bodyStyle: string
  sectionStyle: string
  sectionGap: (index: number) => string
} {
  const style = resolveReportStyle(theme, pack)
  const configured = hasReportStyle(theme, pack)
  // 风格包的语义变量先写（主题色/浅底/描边），文档 theme 的外观变量随后覆盖（本报告微调优先）
  const packVars = pack ? inlineCss(packTokenVars(resolveReportPack(pack))) : ''
  // 配置过整体样式时，把同一套外观变量写给导出页：块与章节卡共用预览端的变量名，
  // 一份配置在两处生效；未配置则不写，让 CSS 里的 var() 兜底保持原「纯文档」版面。
  const styleVars = configured ? inlineCss(reportCssVars(style)) : ''
  const vars = `${packVars ? `;${packVars}` : ''}${styleVars ? `;${styleVars}` : ''}`
  const bodyStyle = `${inlineCss(reportBackgroundCss(style, '#ffffff'))}${vars}`
  // 有自定义背景时 PDF 打印也要出底色/底图（默认被省墨模式抹掉）
  const printAdjust =
    style.background || style.backgroundImage
      ? ';print-color-adjust:exact;-webkit-print-color-adjust:exact'
      : ''
  const sectionStyle = configured
    ? inlineCss({
        border: `${style.borderWidth}px solid ${style.borderColor ?? '#e2e8f0'}`,
        borderRadius: `${style.radius}px`,
        padding: '20px',
        background: '#ffffff'
      })
    : ''
  // 章节之间的间距：未配置样式时沿用原 CSS 的 40px 上边距
  const sectionGap = (index: number): string =>
    configured ? `margin-top:${index === 0 ? 24 : style.gap}px;` : ''
  return { configured, bodyStyle: `${bodyStyle}${printAdjust}`, sectionStyle, sectionGap }
}
