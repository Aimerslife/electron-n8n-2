/**
 * 报告内容级导出构建器：ReportDoc + 渲染态数据 → 自包含 HTML 单文件。
 *
 * 与旧「printToPDF 打印当前窗口」（截图式）的区别：HTML 是报告本体的完整序列化 ——
 * KPI/迷你指标/表格用取数结果直接排版，图表以 ECharts option JSON 内嵌 +
 * 内联 echarts 脚本真实出图（PDF 由主进程隐藏窗口渲染此 HTML 后打印，交互 HTML
 * 直接落盘浏览器打开可悬停/缩放）。观感对齐应用 light 主题，不随导出时主题漂移。
 *
 * 安全模型：全部动态文本过 escapeHtml 后写入；图表 option 由 chartOption 产出、
 * 数据值经 escapeHtml —— 不存在脚本注入面。
 */
import type { ReportDocSummary, SectionDoc } from '@shared/types'
import { REPORT_BLOCK_DEFS, escapeHtml, type ReportExportContext } from '@/lib/report-blocks'
import { resolveBlockShell, resolveNavTabs, resolveReportPack } from '@/lib/report-pack'
import { reportExportCss, reportTitleVisible } from '@/lib/report-style'

export type { ReportExportContext }

/** 记录 → 内联 style 字符串（camelCase 转 kebab-case） */
function styleAttr(record: Record<string, string | number>): string {
  return Object.entries(record)
    .map(([key, value]) => `${key.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`)}:${value}`)
    .join(';')
}

const CSS = `
:root { color-scheme: light; }
* { box-sizing: border-box; }
body {
  margin: 0 auto; padding: 32px 24px 64px; max-width: 900px;
  background: #ffffff; color: #0f172a;
  font-family: -apple-system, 'Segoe UI', 'Microsoft YaHei', 'PingFang SC', sans-serif;
  font-size: 14px; line-height: 1.6;
}
.rdoc-header { margin-bottom: 8px; }
.rdoc-title { margin: 0; font-size: 24px; font-weight: 700; }.rdoc-meta { margin-top: 4px; font-size: 12px; color: var(--text-secondary, #64748b); }
.rdoc-section { margin-top: 40px; }
.rdoc-section-title { margin: 0 0 4px; font-size: 18px; font-weight: 700; padding-bottom: 6px; border-bottom: 1px solid var(--border-default, #e2e8f0); color: var(--text-primary, #0f172a); }
.rdoc-section-sub { margin: 4px 0 12px; font-size: 12px; color: var(--text-secondary, #64748b); }
.rdoc-conclusions { margin: 10px 0 16px; padding: 10px 14px; background: var(--surface-chip, #f8fafc); border-left: 3px solid var(--accent, #6366f1); border-radius: 6px; }
.rdoc-conclusions div { margin: 2px 0; font-size: 13px; color: var(--text-primary, #0f172a); }
.rdoc-kpis { display: flex; flex-wrap: wrap; gap: 12px; margin: 0 0 var(--rd-block-gap, 20px); }
.rdoc-kpi { flex: 1 1 160px; min-width: 150px; border: var(--rd-border-width, 1px) solid var(--rd-border-color, #e2e8f0); border-radius: var(--rd-block-radius, 8px); padding: 12px 14px; }
.rdoc-kpi .label { font-size: 12px; color: var(--text-secondary, #64748b); }
.rdoc-kpi .value { margin-top: 4px; font-size: 26px; font-weight: 700; font-variant-numeric: tabular-nums; color: var(--text-primary, #0f172a); }
.rdoc-kpi .delta { margin-top: 2px; font-size: 11px; font-weight: 600; }
.rdoc-kpi .delta.up { color: var(--state-success, #16a34a); }
.rdoc-kpi .delta.down { color: var(--state-danger, #dc2626); }
.rdoc-mini { display: flex; flex-wrap: wrap; gap: 8px; margin: 0 0 var(--rd-block-gap, 20px); }
.rdoc-mini .chip { border: var(--rd-border-width, 1px) solid var(--rd-border-color, #e2e8f0); background: var(--surface-chip, #f8fafc); border-radius: var(--rd-block-radius, 8px); padding: 8px 12px; }
.rdoc-mini .chip .label { font-size: 11px; color: var(--text-secondary, #64748b); }
.rdoc-mini .chip .value { font-size: 16px; font-weight: 600; font-variant-numeric: tabular-nums; color: var(--text-primary, #0f172a); }
.rdoc-chart { height: 300px; margin: 0 0 8px; }
.rdoc-caption { margin: 0 0 var(--rd-block-gap, 20px); text-align: center; font-size: 11px; color: var(--text-tertiary, #94a3b8); }
.rdoc-table { width: 100%; border-collapse: collapse; margin: 0 0 8px; font-size: 12px; }
.rdoc-table th { border-bottom: 1px solid var(--border-strong, #cbd5e1); padding: 6px 10px; text-align: left; color: var(--text-body, #475569); font-weight: 600; white-space: nowrap; }
.rdoc-table td { border-bottom: 1px solid var(--border-default, #e2e8f0); padding: 5px 10px; font-variant-numeric: tabular-nums; color: var(--text-primary, #0f172a); }
.rdoc-table td.num { text-align: right; }
.rdoc-table tr.page-break { page-break-inside: avoid; }
.rdoc-insights { display: flex; flex-wrap: wrap; gap: 12px; margin: 0 0 var(--rd-block-gap, 20px); }
.rdoc-insight { flex: 1 1 220px; min-width: 210px; border: var(--rd-border-width, 1px) solid var(--rd-border-color, #e2e8f0); border-radius: var(--rd-block-radius, 8px); padding: 12px 14px; }
.rdoc-insight .head { display: flex; align-items: center; gap: 8px; margin-bottom: 4px; }
.rdoc-insight .bar { display: inline-block; width: 4px; height: 16px; border-radius: 999px; background: var(--accent, #6366f1); }
.rdoc-insight .title { font-size: 13px; font-weight: 600; color: var(--text-primary, #0f172a); }
.rdoc-insight .body { font-size: 12px; color: var(--text-body, #475569); }
.rdoc-note { margin: 0 0 var(--rd-block-gap, 20px); font-size: 13px; color: var(--text-body, #475569); }
.rdoc-note p { margin: 6px 0; }
.rdoc-note ul, .rdoc-note ol { margin: 6px 0; padding-left: 22px; }
.rdoc-note code { background: var(--surface-chip, #f1f5f9); border-radius: 4px; padding: 1px 5px; font-family: Consolas, monospace; font-size: 12px; }
.rdoc-note pre { background: var(--surface-chip, #f8fafc); border: 1px solid var(--border-default, #e2e8f0); border-radius: 6px; padding: 10px 12px; overflow: auto; }
.rdoc-note pre code { background: none; padding: 0; }
.rdoc-note a { color: var(--accent, #4f46e5); }
.rdoc-chart-empty { margin: 0 0 var(--rd-block-gap, 20px); padding: 24px; text-align: center; font-size: 12px; color: var(--text-tertiary, #94a3b8); border: 1px dashed var(--border-strong, #cbd5e1); border-radius: var(--rd-block-radius, 8px); }
/* —— 风格包：封面带 / 编号章节头 / 吸顶导航 / 页脚 —— */
.rdoc-hero { margin: 0 0 24px; padding: 28px 32px; border-radius: 12px; }
.rdoc-hero-title { margin: 0; font-size: 26px; font-weight: 700; }
.rdoc-hero-meta { margin-top: 6px; font-size: 12px; opacity: 0.85; }
.rdoc-head-num { display: inline-block; margin-right: 8px; font-size: 12px; font-weight: 700; letter-spacing: 0.12em; color: var(--accent, #6366f1); }
.rdoc-section-title.card { background: var(--surface-chip, #f8fafc); border: 1px solid var(--border-default, #e2e8f0); border-radius: 8px; padding: 10px 14px; }
.rdoc-section-title[data-accent-bar] { border-left: 3px solid var(--accent, #6366f1); }
.rdoc-nav { display: flex; flex-wrap: wrap; gap: 6px; margin: 0 0 24px; padding-bottom: 8px; border-bottom: 1px solid var(--border-default, #e2e8f0); }
.rdoc-nav a { padding: 4px 10px; border-radius: 999px; background: var(--surface-chip, #f8fafc); color: var(--text-secondary, #64748b); text-decoration: none; font-size: 12px; }
.rdoc-nav a:hover { color: var(--accent, #6366f1); }
.rdoc-footer { margin-top: 40px; padding: 16px 24px; border-radius: 10px; text-align: center; font-size: 12px; background: var(--accent, #6366f1); color: #ffffff; }
.rdoc-block { margin: 0; }
@media print {
  body { padding: 0 8px; }
  .rdoc-section { page-break-inside: avoid; }
  .rdoc-table { page-break-inside: auto; }
  .rdoc-kpi, .rdoc-insight { page-break-inside: avoid; }
  .rdoc-nav { display: none; }
}
`

/** 图表宿主 script：扫描 .rdoc-chart 容器逐个 init（option JSON 挂在 data-option 上） */
const CHART_BOOTSTRAP = `
(function () {
  function boot() {
    if (typeof window.echarts === 'undefined') return
    var nodes = document.querySelectorAll('.rdoc-chart[data-option]')
    for (var i = 0; i < nodes.length; i++) {
      try { window.echarts.init(nodes[i]).setOption(JSON.parse(nodes[i].getAttribute('data-option'))) } catch (e) {}
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot)
  else boot()
})()
`

/**
 * 构建自包含报告 HTML。echarts 脚本位置放占位符注释，主进程导出时
 * 用 node_modules/echarts/dist/echarts.common.min.js 的内容替换（单文件内联）。
 */
export function buildReportHtml(doc: ReportDocSummary, ctx: ReportExportContext): string {
  const now = new Date()
  const pad = (n: number): string => String(n).padStart(2, '0')
  const timeStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`
  // 封面标题留空时回落报告名称，与页面内 Hero 渲染口径一致
  const title = doc.doc.theme.heroTitle?.trim() || doc.name

  /** 整体风格包（纯数据观感）+ 整体样式（theme 微调优先） */
  const pack = resolveReportPack(doc.doc.style)

  /**
   * 整体样式：只在用户配置过风格包/整体样式时才改变版面（背景 / 间距 / 圆角 / 边框）。
   * 未配置的报告保持原来的「纯文档」观感，避免升级后已有报告导出样式突变。
   */
  const { configured: styleConfigured, bodyStyle, sectionStyle, sectionGap } = reportExportCss(
    doc.doc.theme,
    doc.doc.style
  )

  // 封面：theme.heroGradient（本报告微调）优先于风格包的 hero 形态
  const heroGradient = doc.doc.theme.heroGradient ?? pack.hero.gradient
  const heroMode = heroGradient ? 'gradient' : pack.hero.mode
  // 主题「显示标题」关闭：导出同样不出标题区（与预览同源），<title> 仍保留用于文件名/书签
  const showTitle = reportTitleVisible(doc.doc.theme)
  const headerHtml = !showTitle
    ? ''
    : heroMode === 'gradient' && heroGradient
      ? `<header class="rdoc-hero" style="background:linear-gradient(135deg, ${escapeHtml(heroGradient[0])}, ${escapeHtml(
          heroGradient[1]
        )});${pack.hero.titleColor ? `color:${escapeHtml(pack.hero.titleColor)};` : ''}text-align:${pack.hero.align};">
  <h1 class="rdoc-hero-title">${escapeHtml(title)}</h1>
  <div class="rdoc-hero-meta">FlowPilot 报告 · 生成于 ${timeStr} · ${doc.doc.sections.length} 个章节</div>
</header>`
      : heroMode === 'none'
        ? ''
        : `<header class="rdoc-header">
  <h1 class="rdoc-title">${escapeHtml(title)}</h1>
  <div class="rdoc-meta">FlowPilot 报告 · 生成于 ${timeStr} · ${doc.doc.sections.length} 个章节</div>
</header>`

  // 章节导航：策略在代码（auto 的降级规则），取值在风格包；打印时不显示（PDF 里点不动）
  const navHtml = resolveNavTabs(pack, doc.doc.sections.length)
    ? `<nav class="rdoc-nav">${doc.doc.sections
        .map(
          (s, i) =>
            `<a href="#rdoc-sec-${i}">${pack.headings.numbered ? `${String(i + 1).padStart(2, '0')} ` : ''}${escapeHtml(
              s.title
            )}</a>`
        )
        .join('')}</nav>`
    : ''

  // 块渲染上下文：渲染色板以报告主题为准（块定义只描述内容形态，不持有样式）
  const renderCtx: ReportExportContext = { ...ctx, palette: ctx.palette ?? doc.doc.theme?.palette }

  const sectionsHtml: string[] = []
  doc.doc.sections.forEach((section: SectionDoc, sIdx: number) => {
    const parts: string[] = []
    // 章节头：编号 / 头卡 / 左侧强调条都是风格包的取值，缺省即原来的普通标题
    const headClass = `rdoc-section-title${pack.headings.card ? ' card' : ''}`
    const headNum = pack.headings.numbered ? `<span class="rdoc-head-num">${String(sIdx + 1).padStart(2, '0')}</span>` : ''
    parts.push(
      `<h2 class="${headClass}"${pack.headings.accentBar ? ' data-accent-bar="1"' : ''}>${headNum}${escapeHtml(section.title)}</h2>`
    )
    if (section.subtitle) parts.push(`<p class="rdoc-section-sub">${escapeHtml(section.subtitle)}</p>`)
    if (section.conclusions.length) {
      parts.push(`<div class="rdoc-conclusions">${section.conclusions.map((c) => `<div>· ${escapeHtml(c)}</div>`).join('')}</div>`)
    }

    section.blocks.forEach((block, bIdx) => {
      const html = REPORT_BLOCK_DEFS[block.kind]?.toHtml(block, renderCtx, `${sIdx}:${bIdx}`)
      if (!html) return
      // 块级外观：只在用户显式配置时套壳（默认不改变块自身形态）
      const shell = resolveBlockShell(block)
      parts.push(shell ? `<div class="rdoc-block" style="${escapeHtml(styleAttr(shell))}">${html}</div>` : html)
    })

    // 自定义样式时章节包成卡片（与预览一致）：块间距用 margin-top，首个章节与表头留一点距离
    const gapStyle = sectionGap(sIdx)
    sectionsHtml.push(
      `<section class="rdoc-section" id="rdoc-sec-${sIdx}"${styleConfigured ? ' style="' + escapeHtml(sectionStyle + gapStyle) + '"' : ''}>${parts.join('')}</section>`
    )
  })

  // 页脚：风格包的色带（文案空 = 默认署名）
  const footerHtml =
    pack.footer.mode === 'band'
      ? `<footer class="rdoc-footer">${escapeHtml(pack.footer.text || 'FlowPilot 报告')}</footer>`
      : ''

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<title>${escapeHtml(title)}</title>
<style>${CSS}</style>
</head>
<body style="${escapeHtml(bodyStyle)}">
${headerHtml}
${navHtml}
${sectionsHtml.join('\n')}
${footerHtml}
<script>/*__ECHARTS_INLINE__*/</script>
<script>${CHART_BOOTSTRAP}</script>
</body>
</html>`
}
