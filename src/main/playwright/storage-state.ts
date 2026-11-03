/**
 * 登录态快照（Playwright storageState = Cookie + localStorage）。
 *
 * 加密策略（对应开发文档 7.2）：
 *  - 系统钥匙串可用时，用 safeStorage 加密后落盘（.enc）；
 *  - 不可用时降级为明文 .json 并明确告警，绝不静默明文存储。
 */
import { safeStorage } from 'electron'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { BrowserContext } from 'playwright-core'
import { browserLog } from '../utils/logger'

export interface StorageStateLoadResult {
  state: Awaited<ReturnType<BrowserContext['storageState']>> | undefined
  encrypted: boolean
  plaintext: boolean
  /** 实际命中的文件路径；未命中为 null（用于读取 mtime） */
  file: string | null
}

function encryptedPath(workspaceDir: string, workflowId: string): string {
  return join(workspaceDir, 'storage-states', `${workflowId}.json.enc`)
}

function plainPath(workspaceDir: string, workflowId: string): string {
  return join(workspaceDir, 'storage-states', `${workflowId}.json`)
}

/** 清除标记：手动清除登录态后留下的「墓碑」，压住会话关闭时的自动落盘 */
function clearedPath(workspaceDir: string, key: string): string {
  return join(workspaceDir, 'storage-states', `${key}.cleared`)
}

export function isStorageStateCleared(workspaceDir: string, key: string): boolean {
  return existsSync(clearedPath(workspaceDir, key))
}

function markCleared(workspaceDir: string, key: string): void {
  const file = clearedPath(workspaceDir, key)
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, new Date().toISOString(), 'utf8')
  } catch (error) {
    browserLog.warn('写入登录态清除标记失败', { file, error })
  }
}

function unmarkCleared(workspaceDir: string, key: string): void {
  try {
    rmSync(clearedPath(workspaceDir, key), { force: true })
  } catch (error) {
    browserLog.warn('删除登录态清除标记失败', { key, error })
  }
}

/**
 * 登录态快照是否可用（含内容判定：空 Cookie / 空 localStorage 视为没有登录态）。
 * `key` 为凭证 id 或工作流 id（见 BrowserSession.storageStateKey）——
 * 有凭证绑定时按凭证存，同一网站的多条工作流共享一份快照。
 */
export function hasStorageState(workspaceDir: string, key: string): boolean {
  return storageStateInfo(workspaceDir, key).exists
}

export interface StorageStateInfo {
  exists: boolean
  /** 文件最后写入时间（毫秒时间戳）：刷新间隔以它为准 */
  updatedAt: number | null
  /** 是否处于加密落盘形态（钥匙串可用） */
  encrypted: boolean
  /** 实际命中的文件路径；排查「登录态清不掉」时直接看这个 */
  path: string | null
  /** 被手动清除过、且之后没有显式保存（此时即使文件被自动落盘写回也不算有凭证） */
  cleared: boolean
}

/**
 * 快照是否真的带有登录信息（非空 Cookie，或非空 localStorage）。
 *
 * 「文件存在」不等于「有登录态」：`close()` 曾经会把 `{ cookies: [], origins: [] }`
 * 也写盘，这种空快照会让检测节点把一个全新会话误判成「已登录」。
 */
export function hasUsableStorageState(state: unknown): boolean {
  if (!state || typeof state !== 'object') return false
  const cookies = (state as { cookies?: unknown }).cookies
  if (Array.isArray(cookies) && cookies.length > 0) return true
  const origins = (state as { origins?: unknown }).origins
  if (!Array.isArray(origins)) return false
  return origins.some((origin) => {
    const list = (origin as { localStorage?: unknown }).localStorage
    return Array.isArray(list) && list.length > 0
  })
}

/**
 * 快照元信息。
 *
 * 「登录状态检测」节点用它判断「有没有凭证」以及「距离上次刷新过了多久」。
 * 判定会解一次密确认内容非空（空快照不能算有凭证），新鲜度则由文件 mtime 表达。
 */
export function storageStateInfo(workspaceDir: string, key: string): StorageStateInfo {
  const cleared = isStorageStateCleared(workspaceDir, key)
  const loaded = loadStorageState(workspaceDir, key)
  // 按内容判定：至少要有 Cookie 或 localStorage 才算可用快照
  if (cleared || !hasUsableStorageState(loaded.state)) {
    return {
      exists: false,
      updatedAt: null,
      encrypted: loaded.encrypted,
      path: loaded.file,
      cleared
    }
  }
  let updatedAt: number | null = null
  if (loaded.file) {
    try {
      updatedAt = statSync(loaded.file).mtimeMs
    } catch (error) {
      browserLog.warn('读取登录态快照时间失败', { file: loaded.file, error })
    }
  }
  return { exists: true, updatedAt, encrypted: loaded.encrypted, path: loaded.file, cleared }
}

/** 删除登录态快照（凭证被删除 / 换绑时调用，连同清除标记一起丢掉） */
export function removeStorageState(workspaceDir: string, key: string): void {
  for (const file of [encryptedPath(workspaceDir, key), plainPath(workspaceDir, key)]) {
    try {
      if (existsSync(file)) rmSync(file, { force: true })
    } catch (error) {
      browserLog.warn('删除登录态快照失败', { file, error })
    }
  }
  unmarkCleared(workspaceDir, key)
}

/**
 * 用户主动「清除登录态」：删掉快照，并留下清除标记。
 *
 * 只删文件是不够的 —— 清完之后编辑器会立刻重开一个 authed 会话，光访问登录页
 * 站点就会种下 2 个匿名 Cookie，会话关闭时的自动落盘又会写出一份「有 Cookie」的快照，
 * 下一轮检测节点于是照旧判定「有凭证」（真实日志里这中间只隔了 5 秒）。
 * 标记让自动落盘失效，直到用户重新登录并显式「保存登录态」（或检测节点判定已登录后刷新）。
 */
export function clearStorageState(workspaceDir: string, key: string): void {
  removeStorageState(workspaceDir, key)
  markCleared(workspaceDir, key)
}

export function loadStorageState(
  workspaceDir: string,
  key: string
): StorageStateLoadResult {
  // 手动清除过：残留的匿名快照不参与复用，避免把「未登录」当成登录态带进会话
  if (isStorageStateCleared(workspaceDir, key)) {
    return { state: undefined, encrypted: false, plaintext: false, file: null }
  }
  const encFile = encryptedPath(workspaceDir, key)
  if (existsSync(encFile)) {
    try {
      const raw = Buffer.from(readFileSync(encFile, 'utf8'), 'base64')
      const json = safeStorage.decryptString(raw)
      return { state: JSON.parse(json), encrypted: true, plaintext: false, file: encFile }
    } catch (error) {
      browserLog.warn('登录态快照解密失败，将按未登录处理', error)
      return { state: undefined, encrypted: true, plaintext: false, file: encFile }
    }
  }

  const jsonFile = plainPath(workspaceDir, key)
  if (existsSync(jsonFile)) {
    try {
      return {
        state: JSON.parse(readFileSync(jsonFile, 'utf8')),
        encrypted: false,
        plaintext: true,
        file: jsonFile
      }
    } catch (error) {
      browserLog.warn('登录态快照解析失败', error)
    }
  }

  return { state: undefined, encrypted: false, plaintext: false, file: null }
}

export interface StorageStateSaveResult {
  encrypted: boolean
  plaintext: boolean
  path: string
  /** 被手动清除标记挡下（只有自动落盘会被挡，见 clearStorageState） */
  skipped: boolean
}

/**
 * 落盘登录态快照。
 *
 * `explicit: true` 表示「用户点了保存登录态」或「检测节点已判定登录成功后的刷新」，
 * 此时解除清除标记；不传则是会话关闭时的自动落盘，被清除标记挡下就不写盘 ——
 * 否则清除后只要打开一次登录页就会生成一份空壳快照，把清除动作架空。
 */
export function saveStorageState(
  workspaceDir: string,
  key: string,
  state: unknown,
  options: { explicit?: boolean } = {}
): StorageStateSaveResult {
  if (options.explicit) {
    unmarkCleared(workspaceDir, key)
  } else if (isStorageStateCleared(workspaceDir, key)) {
    browserLog.info('登录态已被手动清除，跳过自动保存', { key })
    return { encrypted: false, plaintext: false, path: '', skipped: true }
  }

  const json = JSON.stringify(state)
  const dir = join(workspaceDir, 'storage-states')
  mkdirSync(dir, { recursive: true })

  if (safeStorage.isEncryptionAvailable()) {
    const file = encryptedPath(workspaceDir, key)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, safeStorage.encryptString(json).toString('base64'), 'utf8')
    return { encrypted: true, plaintext: false, path: file, skipped: false }
  }

  const file = plainPath(workspaceDir, key)
  writeFileSync(file, json, 'utf8')
  browserLog.warn('系统钥匙串不可用，登录态快照以明文保存（降级模式）', { file })
  return { encrypted: false, plaintext: true, path: file, skipped: false }
}
