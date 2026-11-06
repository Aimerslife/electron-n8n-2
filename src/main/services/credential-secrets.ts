/**
 * 凭证账号密码的只读入口（自动登录用）。
 *
 * 单独成模块是为了让浏览器会话能拿到凭据，而不必 import credential.service ——
 * 后者反向依赖 browserPool，静态循环引用在打包压缩后容易变成 undefined。
 * 这里只做「读 + 解密」，不做任何写操作，也不把明文返回给渲染层。
 */
import { safeStorage } from 'electron'
import { credentialDao } from '../store/dao/credential.dao'
import { mainLog } from '../utils/logger'

export interface CredentialLoginConfig {
  username: string
  password: string
  /** 登录页地址 */
  loginUrl: string
}

/**
 * 读取可用于自动登录的凭据。
 *
 * 返回 null 表示「不该自动登录」：没绑凭证、没开开关、没填登录页、
 * 或者钥匙串不可用导致密码解不出来 —— 调用方据此安静退回人工登录。
 */
export function readLoginConfig(id: string | null | undefined): CredentialLoginConfig | null {
  if (!id) return null
  const row = credentialDao.get(id)
  if (!row) return null
  if (!row.login_url || Number(row.auto_login) !== 1) return null
  if (!row.encrypted_payload) return null

  try {
    const json = safeStorage.decryptString(Buffer.from(row.encrypted_payload, 'base64'))
    const parsed = JSON.parse(json) as { username?: unknown; password?: unknown }
    const username = typeof parsed.username === 'string' ? parsed.username : ''
    const password = typeof parsed.password === 'string' ? parsed.password : ''
    if (!password) return null
    return { username, password, loginUrl: row.login_url }
  } catch (error) {
    mainLog.warn('凭证密文解密失败，跳过自动登录（可能需要重新录入密码）', {
      credential: row.id,
      error
    })
    return null
  }
}
