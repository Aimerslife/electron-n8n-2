import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  backgroundImageCss,
  reportBackgroundCss,
  reportTitleVisible,
  resolveBackgroundAlpha,
  resolveReportStyle
} from '../src/renderer/src/lib/report-style'

test('缺省主题：间距 16 / 圆角 12 / 有 1px 边框 / 无背景', () => {
  for (const theme of [undefined, null, {}]) {
    const style = resolveReportStyle(theme as undefined)
    assert.equal(style.background, null)
    assert.equal(style.backgroundImage, null)
    assert.equal(style.backgroundFit, 'cover')
    assert.equal(style.backgroundOpacity, 1, '未配置透明度 = 完全不透明')
    assert.equal(style.gap, 16)
    assert.equal(style.radius, 12)
    assert.equal(style.borderWidth, 1)
    assert.equal(style.borderColor, null)
  }
})

test('数值收敛：间距 0–48、圆角 0–32，四舍五入', () => {
  assert.equal(resolveReportStyle({ blockGap: 100 }).gap, 48)
  assert.equal(resolveReportStyle({ blockGap: -6 }).gap, 0)
  assert.equal(resolveReportStyle({ blockGap: 7.6 }).gap, 8)
  assert.equal(resolveReportStyle({ blockRadius: 99 }).radius, 32)
  assert.equal(resolveReportStyle({ blockRadius: -1 }).radius, 0)
  assert.equal(resolveReportStyle({ blockRadius: 5.4 }).radius, 5)
})

test('边框开关：显式 false 才无边框；颜色空串视为跟随 hairline', () => {
  assert.equal(resolveReportStyle({ blockBorder: false }).borderWidth, 0)
  assert.equal(resolveReportStyle({ blockBorder: true }).borderWidth, 1)
  assert.equal(resolveReportStyle({ blockBorderColor: '  ' }).borderColor, null)
  assert.equal(resolveReportStyle({ blockBorderColor: ' #f00 ' }).borderColor, '#f00')
})

test('背景：空串视为未设置；图片与底色可同时存在', () => {
  const style = resolveReportStyle({ background: ' #0f172a ', backgroundImage: '' })
  assert.equal(style.background, '#0f172a')
  assert.equal(style.backgroundImage, null)

  const css = reportBackgroundCss(
    resolveReportStyle({ background: '#0f172a', backgroundImage: 'data:image/png;base64,AAA' })
  )
  assert.equal(css.backgroundColor, '#0f172a')
  assert.equal(css.backgroundImage, 'url("data:image/png;base64,AAA")')
  assert.equal(css.backgroundSize, 'cover')
  assert.equal(css.backgroundRepeat, 'no-repeat')
})

test('无自定义底色时回落传入的兜底色（预览用 token，导出用白色）', () => {
  assert.equal(reportBackgroundCss(resolveReportStyle({})).backgroundColor, 'var(--surface-sunken)')
  assert.equal(reportBackgroundCss(resolveReportStyle({}), '#ffffff').backgroundColor, '#ffffff')
})

test('背景图铺法映射：cover 铺满 / contain 完整 / repeat 平铺', () => {
  assert.deepEqual(backgroundImageCss('cover'), { backgroundSize: 'cover', backgroundRepeat: 'no-repeat' })
  assert.deepEqual(backgroundImageCss('contain'), { backgroundSize: 'contain', backgroundRepeat: 'no-repeat' })
  assert.deepEqual(backgroundImageCss('repeat'), { backgroundSize: 'auto', backgroundRepeat: 'repeat' })
})

/* ---------------- 背景透明度 ---------------- */

test('透明度换算：缺省/非法值 = 1，越界收敛，百分比取整', () => {
  assert.equal(resolveBackgroundAlpha(undefined), 1)
  assert.equal(resolveBackgroundAlpha(null), 1)
  assert.equal(resolveBackgroundAlpha(Number.NaN), 1)
  assert.equal(resolveBackgroundAlpha(100), 1)
  assert.equal(resolveBackgroundAlpha(0), 0)
  assert.equal(resolveBackgroundAlpha(40), 0.4)
  assert.equal(resolveBackgroundAlpha(-20), 0)
  assert.equal(resolveBackgroundAlpha(180), 1)
  assert.equal(resolveBackgroundAlpha(33.7), 0.34, '与滑块同一口径：先四舍五入成百分比')
})

test('透明度 100 / 未配置：背景输出与旧版逐字一致', () => {
  const plain = reportBackgroundCss(resolveReportStyle({ background: '#0f172a' }))
  assert.equal(plain.backgroundColor, '#0f172a')
  assert.equal(plain.backgroundImage, undefined)

  const full = reportBackgroundCss(resolveReportStyle({ background: '#0f172a', backgroundOpacity: 100 }))
  assert.equal(full.backgroundColor, '#0f172a')
  assert.equal(full.backgroundImage, undefined)
})

test('只有底色 + 透明度：底色按 alpha 混到下层色上（不残留自定义色）', () => {
  const css = reportBackgroundCss(resolveReportStyle({ background: '#0f172a', backgroundOpacity: 40 }))
  assert.equal(css.backgroundColor, 'color-mix(in srgb, #0f172a 40%, var(--surface-sunken))')
  assert.equal(css.backgroundImage, undefined)
  // 导出下层色是白纸
  assert.equal(
    reportBackgroundCss(resolveReportStyle({ background: '#0f172a', backgroundOpacity: 40 }), '#ffffff')
      .backgroundColor,
    'color-mix(in srgb, #0f172a 40%, #ffffff)'
  )
})

test('底色 + 背景图 + 透明度：图按 alpha 压到下层色，铺法仍按 fit 生效', () => {
  const css = reportBackgroundCss(
    resolveReportStyle({
      background: '#0f172a',
      backgroundImage: 'data:image/png;base64,AAA',
      backgroundFit: 'contain',
      backgroundOpacity: 40
    })
  )
  assert.equal(css.backgroundColor, 'color-mix(in srgb, #0f172a 40%, var(--surface-sunken))')
  assert.equal(
    css.backgroundImage,
    'linear-gradient(color-mix(in srgb, #0f172a 60%, transparent), color-mix(in srgb, #0f172a 60%, transparent)), url("data:image/png;base64,AAA")'
  )
  assert.equal(css.backgroundSize, 'auto, contain')
  assert.equal(css.backgroundRepeat, 'no-repeat, no-repeat')
  assert.equal(css.backgroundPosition, 'center')
})

test('背景图 + 透明度、无自定义底色：导出时压到白纸上', () => {
  const css = reportBackgroundCss(
    resolveReportStyle({ backgroundImage: 'data:image/png;base64,AAA', backgroundOpacity: 25 }),
    '#ffffff'
  )
  assert.equal(css.backgroundColor, '#ffffff', '没有自定义底色时下层色就是纸白')
  assert.ok(String(css.backgroundImage).startsWith('linear-gradient(color-mix(in srgb, #ffffff 75%, transparent)'))
})

test('透明度不做无意义的合成：没配背景时即使设了透明度也走原路', () => {
  const css = reportBackgroundCss(resolveReportStyle({ backgroundOpacity: 30 }), '#ffffff')
  assert.equal(css.backgroundColor, '#ffffff')
  assert.equal(css.backgroundImage, undefined)
})

test('标题显隐：缺省/true 显示，仅显式 false 隐藏', () => {
  assert.equal(reportTitleVisible(undefined), true)
  assert.equal(reportTitleVisible(null), true)
  assert.equal(reportTitleVisible({}), true)
  assert.equal(reportTitleVisible({ showTitle: true }), true)
  assert.equal(reportTitleVisible({ showTitle: false }), false)
})
