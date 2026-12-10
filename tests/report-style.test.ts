import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  backgroundImageCss,
  reportBackgroundCss,
  reportTitleVisible,
  resolveReportStyle
} from '../src/renderer/src/lib/report-style'

test('缺省主题：间距 16 / 圆角 12 / 有 1px 边框 / 无背景', () => {
  for (const theme of [undefined, null, {}]) {
    const style = resolveReportStyle(theme as undefined)
    assert.equal(style.background, null)
    assert.equal(style.backgroundImage, null)
    assert.equal(style.backgroundFit, 'cover')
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

test('标题显隐：缺省/true 显示，仅显式 false 隐藏', () => {
  assert.equal(reportTitleVisible(undefined), true)
  assert.equal(reportTitleVisible(null), true)
  assert.equal(reportTitleVisible({}), true)
  assert.equal(reportTitleVisible({ showTitle: true }), true)
  assert.equal(reportTitleVisible({ showTitle: false }), false)
})
