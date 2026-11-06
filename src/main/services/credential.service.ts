/**
 * 凭证服务（M4.4 / 7.2）。
 *
 * 安全基线（开发文档 7.2 / 章节 9）：
 *  - 账号密码经 `safeStorage.encryptString` 加密后落库，**绝不明文落盘**；
 *  - 系统钥匙串不可用（如 Linux 无 keyring）时降级为「只保留登录态快照，不存密码」，
 *    并写入告警日志 —— 宁可少一个自动填充能力，也不能把明文密码写进 SQLite；
 *  - 数据在返回渲染层前被剥成 `Credential`（只有 hasPassword / hasStorageState 这类布尔位）。
 */
import { safeStorage } from 'electron'
import type { Credential } from '@shared/types'
import type { CredentialCreatePayload, CredentialUpdatePayload } from '@shared/api'
import { credentialDao, type CredentialRow } from '../store/dao/credential.dao'
import { getSettings } from './config.service'
import { getDb } from '../store/db'
import { clearStorageState, hasStorageState, removeStorageState } from '../playwright/storage-state'
import { browserPool } from '../playwright/pool'
import { mainLog } from '../utils/logger'
import { nowIso } from '../utils/id'

interface SecretPayload {
  username?: string
  password?: string
}

function encryptionAvailable(): boolean {
  try {
    return safeStorage.isEncryptionAvailable()
  } catch {
    return false
  }
}

function decryptPayload(row: CredentialRow): SecretPayload {
  if (!row.encrypted_payload) return {}
  try {
    const json = safeStorage.decryptString(Buffer.from(row.encrypted_payload, 'base64'))
    const parsed = JSON.parse(json) as SecretPayload
    return typeof parsed === 'object' && parsed ? parsed : {}
  } catch (error) {
    mainLog.warn('凭证密文解密失败（可能来自另一台机器或系统钥匙串已变更）', {
      credential: row.id,
      error
    })
    return {}
  }
}

/**
 * 加密敏感字段。空对象返回 null（没有账号密码就不必留一坨空密文）。
 * 钥匙串不可用时直接放弃写入并告警 —— 降级结果是「只复用登录态快照」。
 */
function encryptPayload(payload: SecretPayload): string | null {
  const hasSecret = Boolean(payload.username || payload.password)
  if (!hasSecret) return null
  if (!encryptionAvailable()) {
    mainLog.warn('系统钥匙串不可用：本次不保存账号密码，仅复用登录态快照（降级模式）')
    return null
  }
  return safeStorage.encryptString(JSON.stringify(payload)).toString('base64')
}

function toPublic(row: CredentialRow, secrets: SecretPayload): Credential {
  return {
    id: row.id,
    name: row.name,
    site: row.site ?? '',
    hasPassword: Boolean(secrets.password),
    hasStorageState: hasStorageState(getSettings().workspaceDir, row.id),
    loginUrl: row.login_url ?? '',
    autoLogin: Number(row.auto_login) === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

function requireRow(id: string): CredentialRow {
  const row = credentialDao.get(id)
  if (!row) throw new Error('凭证不存在或已被删除')
  return row
}

/**
 * 绑定了该凭证的工作流 id。
 *
 * 历史版本把登录态快照按工作流 id 存（凭证绑定之后才改成按凭证 id 存），
 * `loadStorage()` 在凭证快照缺失时会回退读取这些旧文件 —— 所以「清除登录态」
 * 必须连它们一起删，否则删掉凭证快照后旧快照立刻被回退加载，看起来就是「清不掉」。
 */
function linkedWorkflowIds(credentialId: string): string[] {
  const rows = getDb()
    .prepare('SELECT id FROM workflow WHERE credential_id = ?')
    .all(credentialId) as Array<{ id: string }>
  return rows.map((row) => row.id)
}

export const credentialService = {
  list(): Credential[] {
    return credentialDao.all().map((row) => toPublic(row, decryptPayload(row)))
  },

  get(id: string): Credential | null {
    const row = credentialDao.get(id)
    return row ? toPublic(row, decryptPayload(row)) : null
  },

  create(input: CredentialCreatePayload): Credential {
    const encryptedPayload = encryptPayload({
      username: input.username ?? undefined,
      password: input.password ?? undefined
    })
    const row = credentialDao.create({
      name: input.name,
      site: input.site ?? null,
      encryptedPayload,
      loginUrl: input.loginUrl ?? null,
      autoLogin: input.autoLogin === true
    })
    mainLog.info('凭证已创建', {
      credential: row.id,
      encrypted: Boolean(encryptedPayload),
      site: row.site
    })
    return toPublic(row, decryptPayload(row))
  },

  update(input: CredentialUpdatePayload): Credential {
    const row = requireRow(input.id)
    const current = decryptPayload(row)

    // 只有显式传入的敏感字段才改动；密码传 null = 清空
    const nextSecrets: SecretPayload = {
      username: input.username === undefined ? current.username : (input.username ?? undefined),
      password: input.password === undefined ? current.password : (input.password ?? undefined)
    }

    let encryptedPayload: string | null | undefined
    if (input.username !== undefined || input.password !== undefined) {
      const hasSecret = Boolean(nextSecrets.username || nextSecrets.password)
      if (!hasSecret) {
        encryptedPayload = null
      } else if (!encryptionAvailable()) {
        mainLog.warn('系统钥匙串不可用：账号密码更新被跳过（保留原密文不变）')
        encryptedPayload = undefined
      } else {
        encryptedPayload = safeStorage
          .encryptString(JSON.stringify(nextSecrets))
          .toString('base64')
      }
    }

    const next = credentialDao.update(row.id, {
      name: input.name,
      site: input.site,
      encryptedPayload,
      loginUrl: input.loginUrl === undefined ? undefined : (input.loginUrl ?? null),
      autoLogin: input.autoLogin
    })
    return toPublic(next ?? row, decryptPayload(next ?? row))
  },

  async remove(id: string): Promise<void> {
    const row = requireRow(id)
    const workspaceDir = getSettings().workspaceDir
    const workflowIds = linkedWorkflowIds(id)
    /**
     * 先关会话：authed 会话在 close() 时会把当前 Cookie 写回快照，删文件必须发生在它之后。
     * 除「凭证 id 相同」的会话外，还要关掉这些工作流的会话 —— 用户可能已经把凭证下拉改空，
     * 那种会话的 credentialId 是空值，但关闭时同样会把 Cookie 写到「按工作流 id」的键上。
     */
    const closedByCredential = await browserPool.closeByCredential(id).catch(() => 0)
    const closedByWorkflow = await browserPool.closeForWorkflows(workflowIds).catch(() => 0)
    const closed = closedByCredential + closedByWorkflow
    // 先解绑工作流：留下 credential_id 指向已删除的行会让编辑器的「登录态」选择器出现幽灵项
    getDb()
      .prepare('UPDATE workflow SET credential_id = NULL, updated_at = ? WHERE credential_id = ?')
      .run(nowIso(), id)
    removeStorageState(workspaceDir, id)
    workflowIds.forEach((workflowId) => removeStorageState(workspaceDir, workflowId))
    credentialDao.remove(id)
    mainLog.info('凭证已删除', {
      credential: row.id,
      name: row.name,
      closedSessions: closed,
      clearedSnapshots: workflowIds.length + 1
    })
  },

  /**
   * 清除登录态。
   *
   * 四件事缺一不可，少任何一步都会出现「清空后仍然检测到已登录」：
   *  1. 关掉仍在复用该凭证的浏览器会话 —— 否则它们关闭时会把 Cookie 原样写回去；
   *  2. 删凭证键的快照；
   *  3. 删该凭证下各工作流的历史快照（`loadStorage()` 的回退来源）；
   *  4. 留下清除标记 —— 清完之后编辑器会立刻重开 authed 会话，光访问登录页就会种下匿名
   *     Cookie，关闭时的自动落盘会写出一份空壳快照；标记让自动落盘失效，直到用户重新登录
   *     并显式「保存登录态」（或检测节点判定已登录后刷新）。
   */
  async clearState(id: string): Promise<void> {
    const row = requireRow(id)
    const workspaceDir = getSettings().workspaceDir
    const workflowIds = linkedWorkflowIds(id)
    const closedByCredential = await browserPool.closeByCredential(id).catch(() => 0)
    const closedByWorkflow = await browserPool.closeForWorkflows(workflowIds).catch(() => 0)
    const closed = closedByCredential + closedByWorkflow

    clearStorageState(workspaceDir, id)
    workflowIds.forEach((workflowId) => clearStorageState(workspaceDir, workflowId))
    credentialDao.update(row.id, { storageStatePath: null })
    mainLog.info('登录态快照已清除', {
      credential: row.id,
      closedSessions: closed,
      workflows: workflowIds.length
    })
  }
}
