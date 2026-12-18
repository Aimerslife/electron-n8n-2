import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BOARD_CANVAS_FALLBACK, boardBackground } from '../src/renderer/src/lib/board-style'

test('未配板底色：走主题沉底画布（透明度无意义，不参与）', () => {
  assert.equal(boardBackground(undefined), BOARD_CANVAS_FALLBACK)
  assert.equal(boardBackground(null), BOARD_CANVAS_FALLBACK)
  assert.equal(boardBackground('   '), BOARD_CANVAS_FALLBACK)
  assert.equal(boardBackground(undefined, 30), BOARD_CANVAS_FALLBACK, '没有底色就没有可淡出的东西')
  assert.equal(boardBackground('', 0), BOARD_CANVAS_FALLBACK)
})

test('板底色不透明（缺省 / 100）：原样输出自定义色', () => {
  assert.equal(boardBackground('#0f172a'), '#0f172a')
  assert.equal(boardBackground('#0f172a', 100), '#0f172a')
  assert.equal(boardBackground('  #0f172a  '), '#0f172a', '两端空白不落到 CSS 里')
})

test('板底色半透明：与沉底画布色 color-mix，画布仍是不透明像素（截图稳定）', () => {
  assert.equal(
    boardBackground('#0f172a', 40),
    `color-mix(in srgb, #0f172a 40%, ${BOARD_CANVAS_FALLBACK})`
  )
  assert.equal(
    boardBackground('#0f172a', 0),
    `color-mix(in srgb, #0f172a 0%, ${BOARD_CANVAS_FALLBACK})`
  )
})

test('透明度越界/非法：与报告侧同一口径（clamp 到 0–100，非法 = 100）', () => {
  assert.equal(boardBackground('#0f172a', -30), boardBackground('#0f172a', 0))
  assert.equal(boardBackground('#0f172a', 500), '#0f172a')
  assert.equal(boardBackground('#0f172a', Number.NaN), '#0f172a')
})
