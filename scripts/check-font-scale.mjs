#!/usr/bin/env node
/**
 * 字号阶梯守卫。
 *
 * 渲染层只允许 10 档字号：11 / 12 / 13 / 14 / 16 / 18 / 20 / 22 / 26 / 28。
 * 之前代码里出现过 9、9.5、10.5、11.5、12.5 这类半像素档位，125% 缩放下发虚，
 * 且同一个视图能凑出 7 档字号 —— 靠人盯不住，所以用脚本在提交前拦一道。
 *
 * 用法：yarn check:styles
 * 需要新增档位时，改下面的 SCALE 并同步 `design/tokens.css` 的注释。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { extname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const PROJECT_ROOT = fileURLToPath(new URL('..', import.meta.url))
const SCAN_ROOT = join(PROJECT_ROOT, 'src', 'renderer', 'src')
const SCALE = [11, 12, 13, 14, 16, 18, 20, 22, 26, 28]
const ALLOWED = new Set(SCALE)
const EXTENSIONS = new Set(['.vue', '.css'])

/** 递归收集需要检查的文件 */
function collect(dir) {
  const files = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
      files.push(...collect(join(dir, entry.name)))
      continue
    }
    if (EXTENSIONS.has(extname(entry.name))) files.push(join(dir, entry.name))
  }
  return files
}

const violations = []
const files = collect(SCAN_ROOT)

for (const file of files) {
  const lines = readFileSync(file, 'utf8').split(/\r?\n/)
  lines.forEach((line, index) => {
    // 只看 px：`var(--icon-lg)` / `inherit` / `clamp(...)` 这类交给设计令牌管理
    for (const hit of line.matchAll(/font-size:\s*([0-9.]+)px/g)) {
      const value = Number(hit[1])
      if (ALLOWED.has(value)) continue
      violations.push({
        file: relative(PROJECT_ROOT, file).split('\\').join('/'),
        line: index + 1,
        value,
        snippet: line.trim()
      })
    }
  })
}

if (!violations.length) {
  console.log(`✓ 字号阶梯检查通过（${files.length} 个文件，允许值 ${SCALE.join(' / ')}）`)
  process.exit(0)
}

console.error(`✗ 字号阶梯检查失败：${violations.length} 处不在允许阶梯内`)
for (const item of violations) {
  console.error(`  ${item.file}:${item.line}`)
  console.error(`    ${item.snippet}`)
}
console.error(`\n允许的字号：${SCALE.join(' / ')}（半像素档位请就近归并，例如 10.5 → 11）`)
process.exit(1)
