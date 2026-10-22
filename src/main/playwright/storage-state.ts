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
  const loaded = loadStorageState(workspaceDir, key)
  // 按内容判定：至少要有 Cookie 或 localStorage 才算可用快照
  if (!hasUsableStorageState(loaded.state)) {
    return { exists: false, updatedAt: null, encrypted: loaded.encrypted, path: loaded.file }
  }
  let updatedAt: number | null = null
  if (loaded.file) {
    try {
      updatedAt = statSync(loaded.file).mtimeMs
    } catch (error) {
      browserLog.warn('读取登录态快照时间失败', { file: loaded.file, error })
    }
  }
  return { exists: true, updatedAt, encrypted: loaded.encrypted, path: loaded.file }
}

/** 删除登录态快照（凭证被删除或用户主动「清除登录态」时调用） */
export function removeStorageState(workspaceDir: string, key: string): void {
  for (const file of [encryptedPath(workspaceDir, key), plainPath(workspaceDir, key)]) {
    try {
      if (existsSync(file)) rmSync(file, { force: true })
    } catch (error) {
      browserLog.warn('删除登录态快照失败', { file, error })
    }
  }
}

export function loadStorageState(
  workspaceDir: string,
  key: string
): StorageStateLoadResult {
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

export function saveStorageState(
  workspaceDir: string,
  key: string,
  state: unknown
): { encrypted: boolean; plaintext: boolean; path: string } {
  const json = JSON.stringify(state)
  const dir = join(workspaceDir, 'storage-states')
  mkdirSync(dir, { recursive: true })

  if (safeStorage.isEncryptionAvailable()) {
    const file = encryptedPath(workspaceDir, key)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, safeStorage.encryptString(json).toString('base64'), 'utf8')
    return { encrypted: true, plaintext: false, path: file }
  }

  const file = plainPath(workspaceDir, key)
  writeFileSync(file, json, 'utf8')
  browserLog.warn('系统钥匙串不可用，登录态快照以明文保存（降级模式）', { file })
  return { encrypted: false, plaintext: true, path: file }
}
