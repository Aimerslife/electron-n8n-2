/**
 * 拾取选择器生成单测：验证 XPath 锚点化、绝对路径候选与降级链准入规则。
 */
import assert from 'node:assert/strict'
import { generateSelectors } from '../src/main/playwright/selector-gen'
import type { PickedElementInfo } from '../src/main/playwright/selector-gen'
import { selectorFallbackChain, type SelectorCandidate } from '../src/shared/browser'

/** 假 locator 宿主：所有候选都回测为唯一，专注验证生成内容本身 */
const host = {
  locator() {
    return { count: async () => 1 }
  }
} as Parameters<typeof generateSelectors>[0]

const info: PickedElementInfo = {
  tag: 'input',
  id: null,
  classes: ['ant-input'],
  text: '',
  attributes: { name: 'userName', placeholder: '用户名', type: 'text' },
  boundingBox: { x: 0, y: 0, width: 100, height: 24 },
  segments: [
    { tag: 'html', id: null, classes: [], nth: 1 },
    { tag: 'body', id: null, classes: [], nth: 1 },
    { tag: 'div', id: null, classes: ['login-form'], nth: 2 },
    { tag: 'input', id: null, classes: ['ant-input'], nth: 3 }
  ],
  treePath: '/html[1]/body[1]/div[2]/input[3]'
}

const result = await generateSelectors(host, info)
const xpaths = result.candidates
  .filter((candidate) => candidate.strategy === 'xpath')
  .map((candidate) => candidate.selector)

assert.ok(
  xpaths.some(
    (selector) => selector.includes('normalize-space(@class)') && selector.includes("@name='userName'")
  ),
  `相对 XPath 应带 class / name 锚点：${xpaths.join(' | ')}`
)
assert.ok(
  xpaths.some((selector) => selector.startsWith('xpath=/html[1]/')),
  `应保留根节点绝对路径候选：${xpaths.join(' | ')}`
)
assert.ok(
  !xpaths.some((selector) => selector === 'xpath=//html[1]/body[1]/div[2]/input[3]'),
  '不应再生成纯 tag[n] 序号路径'
)
assert.equal(result.recommended.strategy, 'role', '语义候选应排在结构路径之前')

const stable: SelectorCandidate = {
  strategy: 'xpath',
  selector: "xpath=//input[@name='userName']",
  unique: true,
  score: 0.5
}
const brittle: SelectorCandidate = {
  strategy: 'xpath',
  selector: 'xpath=//div[1]/div[2]/input[1]',
  unique: true,
  score: 0.45
}
const chain = selectorFallbackChain([brittle, stable], 'role=textbox[name="用户名"]')
assert.deepEqual(chain, [stable.selector], '降级链只收带属性锚点的 XPath')

console.log('5/5 通过：XPath 锚点、绝对路径、语义优先、降级链准入')
