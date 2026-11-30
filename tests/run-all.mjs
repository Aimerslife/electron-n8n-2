/**
 * 测试运行器：跑 out/ 下全部 *.test.mjs（由 build-tests.mjs 从 tests/*.test.ts
 * 自动打包产出），任一失败即非零退出。运行链不再硬编码在 package.json ——
 * 新增 tests/*.test.ts 后 npm test 自动纳入。
 */
import { readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const outDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'out')
const files = readdirSync(outDir)
  .filter((f) => f.endsWith('.test.mjs'))
  .sort()

if (!files.length) {
  console.error('out/ 里没有测试产物 —— build-tests.mjs 没跑或没产出？')
  process.exit(1)
}

let failed = 0
for (const file of files) {
  const r = spawnSync(process.execPath, [join(outDir, file)], { stdio: 'inherit' })
  if (r.status !== 0) {
    console.error(`\n[FAIL] ${file} (exit ${r.status})`)
    failed++
  }
}

if (failed) {
  console.error(`\n${failed}/${files.length} 个测试文件失败`)
  process.exit(1)
}
console.log(`\n全部通过：${files.length} 个测试文件`)
