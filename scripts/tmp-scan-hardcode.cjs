/* 临时扫描：渲染层硬编码中文清单。用完即删。 */
const fs = require('fs')
const path = require('path')
const ROOT = path.resolve(__dirname, '..')
const DIR = path.join(ROOT, 'src/renderer/src')
const SKIP_DIRS = ['i18n']
const ZH = /[\u4e00-\u9fff]/
function walk(dir, out = []) {
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name)
    const st = fs.statSync(p)
    if (st.isDirectory()) { if (!SKIP_DIRS.includes(name)) walk(p, out) }
    else if (/\.(vue|ts|tsx)$/.test(name)) out.push(p)
  }
  return out
}
const files = walk(DIR).filter((f) => !f.includes('auto-imports.d.ts') && !f.includes('components.d.ts'))
const report = []
let totalLines = 0
for (const f of files) {
  const lines = fs.readFileSync(f, 'utf8').split(/\r?\n/)
  const hits = []
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]
    const t = raw.trim()
    if (!ZH.test(raw)) continue
    // 排除纯注释行
    if (t.startsWith('//') || t.startsWith('/*') || t.startsWith('*') || t.startsWith('<!--')) continue
    // 排除行尾注释之外整行无中文内容的情况（如 const x = 1 // 中文注释）——只剔除注释部分后无中文
    const codePart = raw.replace(/\/\/[^'"`]*$/, '').replace(/<!--[\s\S]*?-->/g, '')
    if (!ZH.test(codePart)) continue
    hits.push({ n: i + 1, text: t.slice(0, 150) })
  }
  if (hits.length) {
    totalLines += hits.length
    report.push({ file: path.relative(ROOT, f).replace(/\\/g, '/'), count: hits.length, hits })
  }
}
report.sort((a, b) => b.count - a.count)
let out = ''
for (const r of report) {
  out += `## ${r.file} (${r.count} 行)\n`
  for (const h of r.hits) out += `  ${h.n}: ${h.text}\n`
}
out = `TOTAL_FILES=${report.length} TOTAL_LINES=${totalLines}\n\n` + out
fs.writeFileSync(path.join(__dirname, 'tmp-hardcode-list.txt'), out, 'utf8')
console.log(`files=${report.length} lines=${totalLines}`)
console.log(report.slice(0, 30).map((r) => `${String(r.count).padStart(4)}  ${r.file}`).join('\n'))
