/**
 * 全局变量改名（renameGlobalEnvVar）单测。
 *
 * 真模块依赖 electron safeStorage 与 app.getPath('userData')：
 * 打包期 stubElectron 已换成「可用的内存假实现」（对称字符串包装），本测试
 * 通过 process.chdir 切到临时目录，让 secure-env.json 落在隔离目录里。
 * 测试关注语义而非加密强度：改名后值保留、冲突/不存在/非法名拒绝、同名幂等。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chdir } from 'node:process'

import {
  clearGlobalEnvVars,
  globalEnvVars,
  listGlobalEnvVars,
  renameGlobalEnvVar,
  setGlobalEnvVar
} from '../src/main/services/env-vars.service'

const dir = mkdtempSync(join(tmpdir(), 'flowpilot-env-test-'))
const prevCwd = process.cwd()
chdir(dir)

const results: string[] = []
function check(name: string, ok: boolean, detail = ''): void {
  results.push(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' | ' + detail : ''}`)
}

try {
  check('初值为空', listGlobalEnvVars().length === 0)

  setGlobalEnvVar('API_BASE', 'https://api.example.com')
  setGlobalEnvVar('TOKEN_OLD', 'secret-value-123')
  check(
    '设置两个变量',
    JSON.stringify(listGlobalEnvVars()) === JSON.stringify(['API_BASE', 'TOKEN_OLD']),
    listGlobalEnvVars().join(',')
  )

  renameGlobalEnvVar('TOKEN_OLD', 'TOKEN_NEW')
  check(
    '改名后键清单',
    JSON.stringify(listGlobalEnvVars()) === JSON.stringify(['API_BASE', 'TOKEN_NEW']),
    listGlobalEnvVars().join(',')
  )
  check('改名后值保留', globalEnvVars()['TOKEN_NEW'] === 'secret-value-123')
  check('旧键消失', !('TOKEN_OLD' in globalEnvVars()))

  let conflictErr = ''
  try {
    renameGlobalEnvVar('TOKEN_NEW', 'API_BASE')
  } catch (error) {
    conflictErr = error instanceof Error ? error.message : String(error)
  }
  check('同名冲突拒绝', conflictErr.includes('API_BASE') && conflictErr.includes('已存在'), conflictErr)

  let missingErr = ''
  try {
    renameGlobalEnvVar('NOPE', 'WHATEVER')
  } catch (error) {
    missingErr = error instanceof Error ? error.message : String(error)
  }
  check('不存在的键拒绝', missingErr.includes('NOPE'), missingErr)

  let invalidErr = ''
  try {
    renameGlobalEnvVar('TOKEN_NEW', '9BAD')
  } catch (error) {
    invalidErr = error instanceof Error ? error.message : String(error)
  }
  check('非法新名拒绝', invalidErr.length > 0, invalidErr)

  const before = JSON.stringify(listGlobalEnvVars())
  renameGlobalEnvVar('TOKEN_NEW', 'TOKEN_NEW')
  check('同名幂等（不抛错不变更）', JSON.stringify(listGlobalEnvVars()) === before)

  const file = join(dir, 'secure-env.json')
  const raw = JSON.parse(readFileSync(file, 'utf8')) as { varsEnc?: string }
  check('落盘为整体密文', existsSync(file) && typeof raw.varsEnc === 'string' && raw.varsEnc.length > 0)

  console.log(results.join('\n'))
  const pass = results.filter((r) => r.startsWith('PASS')).length
  console.log(`RESULT ${pass}/${results.length}`)
  assert.equal(results.filter((r) => r.startsWith('FAIL')).length, 0, '存在失败断言')
} finally {
  clearGlobalEnvVars()
  chdir(prevCwd)
  rmSync(dir, { recursive: true, force: true })
}
