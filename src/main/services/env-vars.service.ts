/**
 * 全局变量（应用级环境变量）：设置页录入，safeStorage 加密落盘。
 *
 * 与工作流级环境变量（workflow.environment，dev/staging/prod）的关系：
 * 全局变量是兜底默认，工作流自己的环境变量同名时覆盖全局 —— 运行时由
 * run.service / flow.workflow 执行器按「{ ...全局, ...工作流 }」合并注入 RunContext.env。
 *
 * 存储：userData/secure-env.json 只存整体密文（safeStorage 加密后的 base64 JSON），
 * 明文只存在于「保存的那一次 IPC 传输」与主进程内存；渲染层永远只拿到变量名清单。
 * 刻意不放进 AppSettings：设置导出/导入天然不携带密文；重置设置时由调用方单独清空本文件。
 */
import { app, safeStorage } from 'electron'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { mainLog } from '../utils/logger'

interface SecureEnvFile {
  /** safeStorage 加密（base64）的 JSON：Record<变量名, 值> */
  varsEnc: string
}

/** 变量名规则与模板 {{env.KEY}} 的解析正则（[A-Za-z0-9_]+）对齐，另加首字母限制 */
const KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const MAX_VALUE_LENGTH = 4096

function secureEnvPath(): string {
  return join(app.getPath('userData'), 'secure-env.json')
}

function readFile(): SecureEnvFile {
  try {
    const parsed = JSON.parse(readFileSync(secureEnvPath(), 'utf8')) as Partial<SecureEnvFile>
    return { varsEnc: typeof parsed.varsEnc === 'string' ? parsed.varsEnc : '' }
  } catch {
    return { varsEnc: '' }
  }
}

function writeFile(content: SecureEnvFile): void {
  const target = secureEnvPath()
  const tmp = `${target}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(content, null, 2), 'utf8')
    renameSync(tmp, target)
  } catch (error) {
    // rename 前抛错会留下 .tmp 残留：清掉，下次写入不被旧临时文件干扰
    try {
      rmSync(tmp, { force: true })
    } catch {
      // 清理失败不影响主流程（旧 .tmp 会在下次成功写入时被覆盖）
    }
    throw error
  }
  varsCache = null
}

/**
 * 明文变量缓存：热路径（嵌套工作流每个 flow.workflow 节点、每次运行注入都调
 * globalEnvVars）不再重复 readFileSync + safeStorage 解密。唯一写入口是本文件的
 * set/rename/clear（写后置 null 失效），外部不会改这个文件。
 */
let varsCache: Record<string, string> | null = null

function encryptVars(vars: Record<string, string>): string {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('系统钥匙串不可用，无法安全保存全局变量')
  }
  return safeStorage.encryptString(JSON.stringify(vars)).toString('base64')
}

function decryptVars(cipher: string): Record<string, string> {
  if (!cipher) return {}
  try {
    const parsed: unknown = JSON.parse(safeStorage.decryptString(Buffer.from(cipher, 'base64')))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const vars: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string') vars[key] = value
    }
    return vars
  } catch (error) {
    mainLog.warn(
      `全局变量密文解密失败，已当作未设置（可能是系统钥匙串变更，请重新录入）：${error instanceof Error ? error.message : String(error)}`
    )
    return {}
  }
}

/** 当前全部全局变量（明文）。仅主进程内部使用：运行时注入与 AI 提示的键名清单 */
export function globalEnvVars(): Record<string, string> {
  if (!varsCache) varsCache = decryptVars(readFile().varsEnc)
  // 浅拷贝防调用方原地修改污染缓存（表通常几十键，拷贝开销远小于 IO+解密）
  return { ...varsCache }
}

/** 变量名清单（排序，不含值）——渲染层唯一可见的内容 */
export function listGlobalEnvVars(): string[] {
  return Object.keys(globalEnvVars()).sort()
}

/** 设置/更新一个变量；value 为空字符串 = 删除该键。返回最新的变量名清单 */
export function setGlobalEnvVar(key: string, value: string): string[] {
  const name = key.trim()
  if (!KEY_PATTERN.test(name)) {
    throw new Error('变量名只能包含字母、数字与下划线，以字母或下划线开头，最长 64 个字符')
  }
  const vars = globalEnvVars()
  if (value === '') {
    delete vars[name]
  } else {
    if (value.length > MAX_VALUE_LENGTH) {
      throw new Error(`变量值过长（上限 ${MAX_VALUE_LENGTH} 字符）`)
    }
    vars[name] = value
  }
  writeFile({ varsEnc: encryptVars(vars) })
  return Object.keys(vars).sort()
}

/** 重命名变量：值原样保留（密文不经渲染层，改名在主进程原子完成）。返回最新的变量名清单 */
export function renameGlobalEnvVar(key: string, newKey: string): string[] {
  const name = key.trim()
  const next = newKey.trim()
  const keyError = '变量名只能包含字母、数字与下划线，以字母或下划线开头，最长 64 个字符'
  if (!KEY_PATTERN.test(name)) throw new Error(keyError)
  if (!KEY_PATTERN.test(next)) throw new Error('新' + keyError)
  const vars = globalEnvVars()
  if (!(name in vars)) {
    throw new Error(`变量 ${name} 不存在`)
  }
  if (next === name) return Object.keys(vars).sort()
  if (next in vars) {
    throw new Error(`变量 ${next} 已存在`)
  }
  vars[next] = vars[name]
  delete vars[name]
  writeFile({ varsEnc: encryptVars(vars) })
  return Object.keys(vars).sort()
}

/** 清空全部全局变量（重置设置时调用，与 AI 密钥的重置语义一致） */
export function clearGlobalEnvVars(): void {
  writeFile({ varsEnc: '' })
}
