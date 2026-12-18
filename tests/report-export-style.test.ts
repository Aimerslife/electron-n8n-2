import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ReportDocSummary, ReportDocTheme, ReportStylePack } from '../src/shared/types'
import { buildReportHtml, type ReportExportContext } from '../src/renderer/src/lib/report-export'
import { BUILTIN_PACKS } from '../src/renderer/src/lib/report-pack'

const CTX: ReportExportContext = { chartData: {}, kpiViews: {}, miniViews: {} }

function makeDoc(theme: ReportDocTheme = {}, sectionCount = 2): ReportDocSummary {
  return {
    id: 'report-style-test',
    name: '样式导出',
    doc: {
      theme,
      sections: Array.from({ length: sectionCount }, (_, i) => ({
        title: `章节 ${i + 1}`,
        conclusions: [],
        blocks: [{ kind: 'note' as const, text: `正文 ${i + 1}` }]
      }))
    },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    channels: {}
  }
}

/** 取 <body style="…"> 内联样式（HTML 实体已还原，便于直接比对 CSS 文本） */
function bodyStyleOf(html: string): string {
  const m = html.match(/<body style="([^"]*)">/)
  assert.ok(m, '导出 HTML 必须带 body 内联样式')
  return m[1].replace(/&quot;/g, '"')
}

/** 取第 index 个章节的 style 属性（未配置时返回 null） */
function sectionStyleOf(html: string, index: number): string | null {
  const re = /<section class="rdoc-section"([^>]*)>/g
  const found: string[] = []
  for (let m = re.exec(html); m; m = re.exec(html)) found.push(m[1])
  const attr = found[index] ?? ''
  const style = attr.match(/style="([^"]*)"/)
  return style ? style[1].replace(/&quot;/g, '"') : null
}

test('未配置整体样式：沿用原纯文档版面（仅白底，无章节卡片/无间距覆盖）', () => {
  const html = buildReportHtml(makeDoc(), CTX)
  assert.equal(bodyStyleOf(html), 'background-color:#ffffff')
  assert.ok(!html.includes('print-color-adjust:exact'), '未配置背景时不应强制省墨模式')
  assert.equal(sectionStyleOf(html, 0), null)
  assert.equal(sectionStyleOf(html, 1), null)
})

test('配置背景色 + 背景图：body 落到导出 HTML，且强制打印底色', () => {
  const html = buildReportHtml(
    makeDoc({
      background: '#0f172a',
      backgroundImage: 'data:image/png;base64,AAA',
      backgroundFit: 'contain'
    }),
    CTX
  )
  const body = bodyStyleOf(html)
  assert.ok(body.includes('background-color:#0f172a'))
  assert.ok(body.includes('background-image:url("data:image/png;base64,AAA")'))
  assert.ok(body.includes('background-size:contain'))
  assert.ok(body.includes('background-repeat:no-repeat'))
  assert.ok(body.includes('print-color-adjust:exact'))
  assert.ok(body.includes('-webkit-print-color-adjust:exact'))
})

test('背景透明度 100 与未配置等价：导出的 body 内联样式逐字不变', () => {
  const plain = bodyStyleOf(buildReportHtml(makeDoc({ background: '#0f172a' }), CTX))
  const full = bodyStyleOf(buildReportHtml(makeDoc({ background: '#0f172a', backgroundOpacity: 100 }), CTX))
  assert.equal(full, plain)
})

test('背景透明度 < 100：底色以 color-mix 混到白纸上（纸张不可透明，混色即等价观感）', () => {
  const body = bodyStyleOf(buildReportHtml(makeDoc({ background: '#0f172a', backgroundOpacity: 40 }), CTX))
  assert.ok(body.includes('background-color:color-mix(in srgb, #0f172a 40%, #ffffff)'))
  assert.ok(body.includes('print-color-adjust:exact'), '半透明背景同样需要省墨模式放行')
})

test('背景图 + 透明度：导出叠一层 wash 把图压到 alpha，图铺法仍随 fit', () => {
  const body = bodyStyleOf(
    buildReportHtml(
      makeDoc({ background: '#0f172a', backgroundImage: 'data:image/png;base64,AAA', backgroundFit: 'repeat', backgroundOpacity: 25 }),
      CTX
    )
  )
  assert.ok(body.includes('background-image:linear-gradient('))
  assert.ok(body.includes('75%, transparent)'), '75% 的底色 wash（100 - 25）')
  assert.ok(body.includes('url("data:image/png;base64,AAA")'))
  assert.ok(body.includes('background-size:auto, auto'))
  assert.ok(body.includes('background-repeat:no-repeat, repeat'))
})

test('配置间距/圆角/边框：章节卡片样式与首章 24px 间距写进 HTML', () => {
  const html = buildReportHtml(
    makeDoc({ blockGap: 30, blockRadius: 20, blockBorderColor: '#ff0000' }),
    CTX
  )
  const first = sectionStyleOf(html, 0) ?? ''
  assert.ok(first.includes('border:1px solid #ff0000'))
  assert.ok(first.includes('border-radius:20px'))
  assert.ok(first.includes('margin-top:24px'), '首个章节固定与表头留 24px')
  assert.ok(first.includes('padding:20px'))

  const second = sectionStyleOf(html, 1) ?? ''
  assert.ok(second.includes('margin-top:30px'))
  assert.ok(second.includes('border-radius:20px'))
})

test('关闭边框：导出卡片写 0px，颜色回落默认 hairline', () => {
  const html = buildReportHtml(makeDoc({ blockBorder: false }), CTX)
  const first = sectionStyleOf(html, 0) ?? ''
  assert.ok(first.includes('border:0px solid #e2e8f0'))
  assert.ok(first.includes('border-radius:12px'), '未配置圆角用默认 12px')
  assert.ok(first.includes('margin-top:24px'))
})

test('间距/圆角超范围：导出与预览同一套收敛值（48 / 32）', () => {
  const html = buildReportHtml(makeDoc({ blockGap: 200, blockRadius: 99 }), CTX)
  const second = sectionStyleOf(html, 1) ?? ''
  assert.ok(second.includes('margin-top:48px'))
  assert.ok(second.includes('border-radius:32px'))
})

test('border 显式 true 等于默认值：不单独算「配置过样式」，导出仍是纯文档版面', () => {
  const html = buildReportHtml(makeDoc({ blockBorder: true }), CTX)
  assert.equal(sectionStyleOf(html, 0), null)
})

test('标题默认显示：导出含标题头（名称回落封面标题）', () => {
  const html = buildReportHtml(makeDoc(), CTX)
  assert.ok(html.includes('<header class="rdoc-header">'))
  assert.ok(html.includes('<h1 class="rdoc-title">样式导出</h1>'))
})

test('关闭「显示标题」：导出不渲染标题头，<title> 与章节仍保留', () => {
  const html = buildReportHtml(makeDoc({ showTitle: false }), CTX)
  assert.ok(!html.includes('<header class="rdoc-header">'), 'CSS 里的 .rdoc-header 规则不算标题头')
  assert.ok(!html.includes('rdoc-title">'), '标题 h1 也不应在')
  assert.ok(html.includes('<title>样式导出</title>'), '<title> 用于文件名/书签，不随标题区隐藏')
  assert.ok(html.includes('章节 1'))
  assert.ok(html.includes('章节 2'))
})

test('配置整体样式：外观变量随 body 下发（内容块与预览共用同一套变量名）', () => {
  const html = buildReportHtml(makeDoc({ blockGap: 30, blockRadius: 20, blockBorderColor: '#ff0000' }), CTX)
  const body = bodyStyleOf(html)
  assert.ok(body.includes('--rd-block-gap:30px'), '块间距变量应下发')
  assert.ok(body.includes('--rd-block-radius:20px'), '块圆角变量应下发')
  assert.ok(body.includes('--rd-border-width:1px'), '描边宽度变量应下发')
  assert.ok(body.includes('--rd-border-color:#ff0000'), '描边颜色变量应下发')
  // 内容块 CSS 必须消费这些变量（而不是写死字面值），否则变量形同虚设
  assert.ok(html.includes('border: var(--rd-border-width, 1px) solid var(--rd-border-color, #e2e8f0)'))
  assert.ok(html.includes('border-radius: var(--rd-block-radius, 8px)'))
})

test('未配置整体样式：不下发外观变量，内容块沿用 CSS 兜底（导出观感不变）', () => {
  const body = bodyStyleOf(buildReportHtml(makeDoc(), CTX))
  assert.ok(!body.includes('--rd-'), '未配置时不应写入任何 --rd-* 变量')
})

/* ---------------- 风格包（整体观感是数据） ---------------- */

/** 带风格包的文档（包直接落 doc.style，等价于用户在「整体风格」里选预设） */
function docWithPack(pack: ReportStylePack, sectionCount = 2): ReportDocSummary {
  const doc = makeDoc({}, sectionCount)
  doc.doc.style = pack
  return doc
}

const MOSS = BUILTIN_PACKS.find((p) => p.id === 'moss')!
const SLATE = BUILTIN_PACKS.find((p) => p.id === 'slate')!

test('营运绿风格包：渐变封面 / 标签页导航 / 编号章节头 / 页脚色带全部落地', () => {
  const html = buildReportHtml(docWithPack(MOSS), CTX)
  // 封面：标题色与渐变角标都在，且标题回落报告名
  assert.ok(html.includes('class="rdoc-hero"'))
  assert.ok(html.includes('linear-gradient(135deg, #0b4f36, #1a9c6b)'))
  assert.ok(html.includes('<h1 class="rdoc-hero-title">样式导出</h1>'))
  // 导航：章节锚点 + 编号前缀
  assert.ok(html.includes('class="rdoc-nav"'))
  assert.ok(html.includes('<a href="#rdoc-sec-0">01 章节 1</a>'))
  assert.ok(html.includes('<a href="#rdoc-sec-1">02 章节 2</a>'))
  // 章节头：编号 / 头卡 / 强调条
  assert.ok(html.includes('class="rdoc-section-title card"'))
  assert.ok(html.includes('data-accent-bar="1"'))
  assert.ok(html.includes('<span class="rdoc-head-num">01</span>'))
  // 页脚
  assert.ok(html.includes('<footer class="rdoc-footer">FlowPilot · 数据营运报告</footer>'))
  // 语义变量下发到 body（章节/块 CSS 都消费）
  const body = bodyStyleOf(html)
  assert.ok(body.includes('--accent:#0f8a5f'))
  assert.ok(body.includes('--text-primary:#0f2f26'))
  assert.ok(body.includes('--surface-chip:#eaf4ee'))
})

test('极简灰风格包：无导航 / 无编号 / 无页脚，封面回落普通标题头', () => {
  const html = buildReportHtml(docWithPack(SLATE), CTX)
  assert.ok(html.includes('<header class="rdoc-header">'))
  assert.ok(!html.includes('class="rdoc-nav"'))
  assert.ok(!html.includes('class="rdoc-head-num"'))
  assert.ok(!html.includes('class="rdoc-footer"'))
  // 间距 20 / 圆角 8 来自包（theme 没配置时包兜底）
  assert.ok((sectionStyleOf(html, 1) ?? '').includes('margin-top:20px'))
  assert.ok((sectionStyleOf(html, 1) ?? '').includes('border-radius:8px'))
})

test('nav=auto 但章节超过 5 章：降级为纵向流（策略在代码，不在包里写死）', () => {
  const html = buildReportHtml(docWithPack(MOSS, 6), CTX)
  assert.ok(!html.includes('class="rdoc-nav"'), '6 章不出标签页')
  assert.ok(html.includes('id="rdoc-sec-5"'))
})

test('文档 theme 优先于风格包：本报告微调的间距覆盖包取值', () => {
  const doc = makeDoc({ blockGap: 44 }, 2)
  doc.doc.style = MOSS
  const second = sectionStyleOf(buildReportHtml(doc, CTX), 1) ?? ''
  assert.ok(second.includes('margin-top:44px'))
  assert.ok(second.includes('border-radius:12px'), '圆角仍取包的 12')
})

test('块级 appearance：显式配置才套壳，未配置的块不产生包裹层', () => {
  const doc = makeDoc({}, 1)
  doc.doc.sections[0].blocks = [
    {
      kind: 'note' as const,
      text: '带壳',
      appearance: { bgMode: 'solid', bgColor: '#fef3c7', borderWidth: 2, borderColor: '#f59e0b', radius: 10, padding: 12 }
    },
    { kind: 'note' as const, text: '裸块' }
  ]
  const html = buildReportHtml(doc, CTX)
  assert.ok(html.includes('<div class="rdoc-block" style="background:#fef3c7;border-radius:10px;padding:12px;border:2px solid #f59e0b">'))
  assert.equal(html.match(/class="rdoc-block"/g)?.length, 1, '只有配置过外观的块才套壳')
})
