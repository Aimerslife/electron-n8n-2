/**
 * 报告风格包（Style Pack）解析：把「一份纯数据观感配置」收敛成可直接渲染的取值。
 *
 * 解析优先级：应用主题 token ← 风格包 ← 文档 theme（本报告微调最高）。
 * 缺省字段一律回落应用主题 —— 没有 style 的旧报告与今天的观感完全一致。
 *
 * 放在 shared：预览（渲染层）与导出（主进程 HTML/PDF）必须共用同一份解析，
 * 任何一侧各写一套默认值都会出现「预览与导出不一致」。
 */
import type { ReportBlock, ReportStylePack, WidgetAppearance } from '@shared/types'

/** 归一化后的风格包（全部字段都有确定值，渲染层不再做空值判断） */
export interface ResolvedReportPack {
  id: string
  name: string
  tokens: {
    accent?: string
    ink?: string
    inkSoft?: string
    surface?: string
    chip?: string
    border?: string
  }
  hero: {
    mode: 'plain' | 'gradient' | 'none'
    gradient?: [string, string]
    titleColor?: string
    align: 'left' | 'center'
  }
  headings: { numbered: boolean; card: boolean; accentBar: boolean }
  nav: { mode: 'none' | 'tabs' | 'auto' }
  footer: { mode: 'none' | 'band'; text?: string }
  blocks: { gap?: number; radius?: number; border?: boolean; borderColor?: string; tint: boolean }
}

/**
 * 阴影档位 → CSS 值。
 *
 * 真源在 design/tokens.css（--shadow-1/2/float）：看板卡片与报告块共用，
 * 旧变量名 --shadow-soft 等从未定义过，这里只保留 tokens 真源 + 兜底值。
 */
export const SHADOW_MAP: Record<NonNullable<WidgetAppearance['shadow']>, string> = {
  none: 'none',
  sm: 'var(--shadow-1, 0 1px 2px rgba(15,23,42,0.06))',
  md: 'var(--shadow-2, 0 6px 16px rgba(15,23,42,0.10))',
  lg: 'var(--shadow-float, 0 12px 32px rgba(15,23,42,0.18))'
}

/** 解析（未配置 = 全走默认，等价于今天的观感） */
export function resolveReportPack(pack?: ReportStylePack | null): ResolvedReportPack {
  return {
    id: pack?.id ?? '',
    name: pack?.name ?? '',
    tokens: { ...(pack?.tokens ?? {}) },
    hero: {
      mode: pack?.hero?.mode ?? 'plain',
      gradient: pack?.hero?.gradient,
      titleColor: pack?.hero?.titleColor,
      align: pack?.hero?.align ?? 'left'
    },
    headings: {
      numbered: pack?.headings?.numbered ?? false,
      card: pack?.headings?.card ?? false,
      accentBar: pack?.headings?.accentBar ?? false
    },
    nav: { mode: pack?.nav?.mode ?? 'none' },
    footer: { mode: pack?.footer?.mode ?? 'none', text: pack?.footer?.text },
    blocks: {
      gap: pack?.blocks?.gap,
      radius: pack?.blocks?.radius,
      border: pack?.blocks?.border,
      borderColor: pack?.blocks?.borderColor,
      tint: pack?.blocks?.tint ?? false
    }
  }
}

/**
 * 导航策略：「auto」= 章节数在 1–5 时出吸顶标签页，超出降级纵向流。
 * 策略写代码、取值写数据 —— 包只需要声明 auto。
 */
export function resolveNavTabs(pack: ResolvedReportPack, sectionCount: number): boolean {
  if (pack.nav.mode === 'tabs') return true
  if (pack.nav.mode === 'auto') return sectionCount >= 1 && sectionCount <= 5
  return false
}

/**
 * 风格包 → 报告域内的语义变量（只作用于报告容器，不影响应用外壳）。
 * 预览与导出共用同一批变量名：导出页没有 tokens.css，靠 CSS 里的 var() 兜底。
 */
export function packTokenVars(pack: ResolvedReportPack): Record<string, string> {
  const vars: Record<string, string> = {}
  const t = pack.tokens
  if (t.ink) vars['--text-primary'] = t.ink
  if (t.inkSoft) vars['--text-secondary'] = t.inkSoft
  if (t.chip) vars['--surface-chip'] = t.chip
  if (t.border) {
    vars['--border-default'] = t.border
    vars['--rd-border-color'] = t.border
  }
  if (t.accent) vars['--accent'] = t.accent
  return vars
}

/**
 * 块级外观（用户显式配置时）→ 内联样式。
 *
 * 与看板卡片同一套字段，但默认值不同：报告块默认「不套壳」（透明 / 无边框），
 * 只有显式配置才产生背景、描边、圆角与内距 —— 避免每个块外面多出一层卡片。
 */
export function resolveBlockShell(block: ReportBlock): Record<string, string> | null {
  const a = block.appearance
  if (!a) return null
  const style: Record<string, string> = {}
  if (a.bgMode === 'solid' && a.bgColor) style.background = a.bgColor
  else if (a.bgMode === 'gradient' && a.bgGradient) {
    style.background = `linear-gradient(135deg, ${a.bgGradient[0]}, ${a.bgGradient[1]})`
  } else if (a.bgMode === 'theme') style.background = 'var(--surface-panel)'
  if (a.radius != null) style.borderRadius = `${a.radius}px`
  if (a.padding != null) style.padding = `${a.padding}px`
  if (a.shadow) style.boxShadow = SHADOW_MAP[a.shadow]
  const borderWidth = a.borderWidth ?? 0
  if (borderWidth > 0) {
    style.border = `${borderWidth}px ${a.borderStyle ?? 'solid'} ${a.borderColor ?? 'var(--border-default)'}`
  }
  return Object.keys(style).length ? style : null
}

/**
 * 内置风格包（纯数据，可直接复制成用户自己的包）。
 * 顺序即风格选择器的顺序；id='' 表示回到默认观感（不落 style 字段）。
 */
export const BUILTIN_PACKS: ReportStylePack[] = [
  { version: 1, id: 'default', name: '默认（跟随应用主题）' },
  {
    version: 1,
    id: 'moss',
    name: '营运绿（参考页）',
    tokens: {
      accent: '#0f8a5f',
      ink: '#0f2f26',
      inkSoft: '#5b7a70',
      surface: '#f6faf7',
      chip: '#eaf4ee',
      border: '#dbe9e1'
    },
    hero: {
      mode: 'gradient',
      gradient: ['#0b4f36', '#1a9c6b'],
      titleColor: '#ffffff',
      align: 'left'
    },
    headings: { numbered: true, card: true, accentBar: true },
    nav: { mode: 'auto' },
    footer: { mode: 'band', text: 'FlowPilot · 数据营运报告' },
    blocks: { gap: 16, radius: 12, border: true, tint: true }
  },
  {
    version: 1,
    id: 'slate',
    name: '极简灰（纯文档）',
    tokens: { accent: '#475569', ink: '#0f172a', inkSoft: '#64748b', chip: '#f8fafc', border: '#e2e8f0' },
    hero: { mode: 'plain', align: 'left' },
    headings: { numbered: false, card: false, accentBar: false },
    nav: { mode: 'none' },
    footer: { mode: 'none' },
    blocks: { gap: 20, radius: 8, border: true, tint: false }
  }
]

/** 按 id 取内置包（未知 id 返回 null，调用方保留现值） */
export function builtinPack(id: string): ReportStylePack | null {
  return BUILTIN_PACKS.find((p) => (p.id ?? '') === id) ?? null
}
