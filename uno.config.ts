import {
  defineConfig,
  presetAttributify,
  presetWind3,
  transformerDirectives,
  transformerVariantGroup
} from 'unocss'

/**
 * 设计系统约定（Aura）：
 * - 颜色一律走 CSS 变量（design/tokens.css 为唯一真源），UnoCSS 只做「结构 / 尺寸 / 排版」。
 * - chrome 里没有品牌色：唯一的主色是 Ink（--surface-inverse），唯一的功能色是语义状态色。
 * - 结构靠 1px hairline，不靠阴影；因此这里刻意不提供 card 阴影类，只提供 hairline 类。
 * - 排版靠「字号阶梯 + 字重阶梯」：11 / 12 / 13 / 14 / 18 / 26 / 28，字重 400 / 500 / 600 / 700。
 *
 * 图标不走 UnoCSS：全应用统一使用 PrimeIcons 的 Vue 组件，唯一出口是 ui/UiIcon.vue +
 * ui/icons.ts 注册表（尺寸/对齐等基线在 design/base.css 的 .p-icon 上）。
 * 因此这里**不需要** presetIcons —— 那套是按类名生成 mask/background 的方案，
 * 与真实 <svg> 组件是两条互不相干的路径，同时存在只会让「图标到底从哪来」变得含糊。
 */
export default defineConfig({
  presets: [presetWind3({ dark: 'class' }), presetAttributify()],
  transformers: [transformerDirectives(), transformerVariantGroup()],
  theme: {
    /**
     * 这里刻意不定义 borderRadius：
     * 圆角阶梯的唯一真源是 `design/tokens.css` 的 `--r-*`，而 UnoCSS 侧再写一份
     * （曾经是 `btn: 8px`，令牌是 12px）会直接产生两个互相矛盾的按钮圆角。
     * 需要圆角时用 `rounded-[var(--r-card)]` 这类任意值写法。
     */
    colors: {
      ink: 'var(--surface-inverse)',
      'ink-text': 'var(--text-inverse)',
      surface: 'var(--surface-panel)',
      subtle: 'var(--surface-chip)',
      recessed: 'var(--surface-inset)',
      rail: 'var(--surface-rail)',
      hairline: 'var(--border-default)',
      'hairline-strong': 'var(--border-strong)',
      body: 'var(--text-body)',
      muted: 'var(--text-secondary)',
      faint: 'var(--text-tertiary)'
    },
    fontSize: {
      // 11px 只用于徽标（英文数字），12px 是中文小字的下限
      micro: ['11px', '1.3'],
      caption: ['12px', '1.45'],
      meta: ['12px', '1.45'],
      label: ['13px', '1.4'],
      body: ['14px', '1.5'],
      'title-sm': ['14px', '1.4'],
      title: ['18px', '1.3'],
      section: ['18px', '1.3'],
      'title-lg': ['22px', '1.25'],
      kpi: ['26px', '1.15'],
      display: ['28px', '1.2']
    }
  },
  shortcuts: [
    ['row', 'flex items-center'],
    ['col', 'flex flex-col'],
    ['row-between', 'flex items-center justify-between'],
    ['row-center', 'flex items-center justify-center'],
    ['text-1', 'text-[var(--text-primary)]'],
    ['text-2', 'text-[var(--text-secondary)]'],
    ['text-3', 'text-[var(--text-tertiary)]'],
    ['surface-panel', 'bg-[var(--surface-panel)]'],
    ['surface-sunken', 'bg-[var(--surface-sunken)]'],
    ['surface-chip', 'bg-[var(--surface-chip)]'],
    ['surface-inverse', 'bg-[var(--surface-inverse)] text-[var(--text-inverse)]'],
    // 面板标题：14px / 600（600 是 Aura 的标题字重，不是 700）
    ['panel-title', 'text-title-sm font-600 text-1'],
    // 分节标题：18px / 600
    ['section-title', 'text-section font-600 text-1'],
    // 页标题：28px / 700，一个屏幕只有一个
    ['page-title', 'text-display font-700 text-1'],
    // KPI 数值：26px / 700 + 等宽数字
    ['kpi-value', 'text-kpi font-700 text-1 tabular-nums'],
    // 元信息：12px / 500 柔和色 —— Aura 的「降级」靠字号与颜色，不靠斜体或透明度
    ['meta-text', 'text-meta font-500 text-2'],
    // 字段标签：13px / 500
    ['field-label', 'text-label font-500 text-body'],
    // Aura 拒绝全大写与字距：分节标签只用「400 灰 + 12px」
    ['section-label', 'text-meta font-500 text-2'],
    ['mono', 'font-[var(--font-mono)] text-[12px]'],
    ['card-r', 'rounded-[var(--r-card)]'],
    // Aura 是描边体系：卡片由 hairline 定义，永远不加阴影
    ['hairline', 'border border-[var(--border-default)]'],
    ['panel-surface', 'bg-[var(--surface-panel)] border border-[var(--border-default)] rounded-[var(--r-card)]'],
    ['shadow-raised', 'shadow-[var(--shadow-1)]'],
    ['shadow-float', 'shadow-[var(--shadow-float)]'],
    ['focus-ring', 'outline-none focus-visible:[box-shadow:0_0_0_3px_var(--ring-color)]'],
    ['scroll-area', 'overflow-auto [scrollbar-width:thin]'],
    // 等宽数字：所有金额 / 计数 / 时长 / 表格列
    ['tabular', 'tabular-nums']
  ]
})
