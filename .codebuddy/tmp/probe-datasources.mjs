/**
 * 数据源页冒烟探针：外部 Chromium 打开渲染层 dev server，
 * 验证路由 /datasources 渲染骨架与控制台异常（纯浏览器无 preload，IPC 失败属预期降级）。
 */
import { chromium } from 'playwright-core'
import { existsSync, mkdirSync } from 'node:fs'

const OUT_DIR = new URL('./', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')

const edgePaths = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
]
const executablePath = edgePaths.find((p) => existsSync(p))
if (!executablePath) {
  console.error('NO_BROWSER')
  process.exit(1)
}

const browser = await chromium.launch({ executablePath, headless: true })
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })

const errors = []
page.on('console', (msg) => {
  if (msg.type() === 'error') errors.push(msg.text().slice(0, 300))
})
page.on('pageerror', (err) => errors.push(`pageerror: ${String(err).slice(0, 300)}`))

await page.goto('http://localhost:5173/#/datasources', { waitUntil: 'load' })
await page.waitForTimeout(2500)

const shot = 'D:/project/electron-n8n-2/.codebuddy/tmp/ds-page.png'
mkdirSync(new URL('.', `file:///${shot.replace(/\\/g, '/')}`).pathname.replace(/^\//, ''), { recursive: true })
await page.screenshot({ path: shot })

const heading = await page.textContent('body').catch(() => '')
console.log('HAS_DATASOURCE_TITLE:', heading.includes('数据源'))
console.log('HAS_EMPTY_STATE:', heading.includes('还没有数据源') || heading.includes('新建数据源'))
console.log('CONSOLE_ERRORS:', JSON.stringify(errors.slice(0, 5)))

await browser.close()
