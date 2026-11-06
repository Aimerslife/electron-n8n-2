/**
 * 凭证 DAO（M4.4 / 7.2）。
 *
 * 只负责存取密文：明文密码绝不经过这一层，加密/解密由 credential.service 统一处理，
 * 这样「密钥串不可用时怎么办」只有一处决策，不会某个入口偷偷写明文。
 */
import { getDb } from '../db'
import { newId, nowIso } from '../../utils/id'

export interface CredentialRow {
  id: string
  name: string
  site: string | null
  encrypted_payload: string | null
  storage_state_path: string | null
  /** 登录页地址：登录态过期时用账号密码自动重新登录 */
  login_url: string | null
  /** 0/1：是否允许自动填表登录 */
  auto_login: number
  created_at: string
  updated_at: string
}

export const credentialDao = {
  all(): CredentialRow[] {
    return getDb()
      .prepare<[], CredentialRow>('SELECT * FROM credential ORDER BY updated_at DESC')
      .all()
  },

  get(id: string): CredentialRow | null {
    return (
      getDb()
        .prepare<[string], CredentialRow>('SELECT * FROM credential WHERE id = ?')
        .get(id) ?? null
    )
  },

  create(input: {
    name: string
    site: string | null
    encryptedPayload: string | null
    loginUrl?: string | null
    autoLogin?: boolean
  }): CredentialRow {
    const id = newId('cred')
    const ts = nowIso()
    getDb()
      .prepare(
        `INSERT INTO credential (id, name, site, encrypted_payload, storage_state_path, login_url, auto_login, created_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.name,
        input.site,
        input.encryptedPayload,
        input.loginUrl ?? null,
        input.autoLogin ? 1 : 0,
        ts,
        ts
      )
    const created = this.get(id)
    if (!created) throw new Error('凭证创建失败')
    return created
  },

  update(
    id: string,
    patch: {
      name?: string
      site?: string | null
      /** undefined = 不改；null = 清空密文 */
      encryptedPayload?: string | null
      storageStatePath?: string | null
      loginUrl?: string | null
      autoLogin?: boolean
    }
  ): CredentialRow | null {
    const sets: string[] = []
    const params: unknown[] = []
    const push = (column: string, value: unknown): void => {
      sets.push(`${column} = ?`)
      params.push(value)
    }

    if (patch.name !== undefined) push('name', patch.name)
    if (patch.site !== undefined) push('site', patch.site)
    if (patch.encryptedPayload !== undefined) push('encrypted_payload', patch.encryptedPayload)
    if (patch.storageStatePath !== undefined) push('storage_state_path', patch.storageStatePath)
    if (patch.loginUrl !== undefined) push('login_url', patch.loginUrl)
    if (patch.autoLogin !== undefined) push('auto_login', patch.autoLogin ? 1 : 0)

    if (!sets.length) return this.get(id)
    push('updated_at', nowIso())
    params.push(id)
    getDb()
      .prepare(`UPDATE credential SET ${sets.join(', ')} WHERE id = ?`)
      .run(...params)
    return this.get(id)
  },

  remove(id: string): void {
    getDb().prepare('DELETE FROM credential WHERE id = ?').run(id)
  },

  /** 工作流对凭证的引用：删除凭证前提示，避免留下悬空绑定 */
  referencingWorkflows(id: string): string[] {
    return getDb()
      .prepare<[string], { name: string }>('SELECT name FROM workflow WHERE credential_id = ?')
      .all(id)
      .map((row) => row.name)
  }
}
