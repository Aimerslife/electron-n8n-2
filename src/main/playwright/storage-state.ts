/**
 * 登录态快照（Playwright storageState = Cookie + localStorage）。
 *
 * 加密策略（对应开发文档 7.2）：
 *  - 系统钥匙串可用时，用 safeStorage 加密后落盘（.enc）；
 *  - 不可用时（Linux 无钥匙串的预期路径）降级为明文 .json 并明确告警——
 *    文档预设「仅存 storageState、不落密码」：快照仍保存以复用登录态，
 *    文件权限收紧到 0600（仅属主可读写），绝不静默明文存储。
 */
import { safeStorage } from 'electron'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { BrowserContext } from 'playwright-core'
import { browserLog } from '../utils/logger'

export interface StorageStateLoadResult {
  state: Awaited<ReturnType<BrowserContext['storageState']>> | undefined
  encrypted: boolean
  plaintext: boolean
  /** 实际命中的文件路径；未命中为 null（用于读取 mtime） */
  file: string | null
  /**
   * 文件在、但解不开（钥匙串密钥变了 / 换了机器 / 用另一种 userData 启动过）。
   *
   * 这种情况必须当成「有登录态但读不出来」，而不是「没有登录态」：
   * 否则会话会以未登录启动，关闭时又把匿名 Cookie 写回去，
   * 把原本只是读不出来的快照彻底冲掉。
   */
  broken?: boolean
}

function encryptedPath(workspaceDir: string, workflowId: string): string {
  return join(workspaceDir, 'storage-states', `${workflowId}.json.enc`)
}

function plainPath(workspaceDir: string, workflowId: string): string {
  return join(workspaceDir, 'storage-states', `${workflowId}.json`)
}

/** 与 StorageStateLoadResult.state 同型的快照形态（loadStorageState 返回类型反推） */
type StorageStateShape = NonNullable<ReturnType<typeof loadStorageState>['state']>

/**
 * 快照解密缓存：登录态检测节点每次执行都会经 storageStateInfo 完整走一遍
 * readFileSync + safeStorage 解密 + JSON.parse（数百 KB 快照每次都白付一遍），
 * 凭证列表刷新还会对每个凭证各调一次。快照文件只由本模块写入，mtime 是
 * 可靠的缓存键 —— 文件没变就直接复用上次解出的状态对象。写/删时主动失效。
 */
const stateCache = new Map<string, { mtimeMs: number; state: StorageStateShape }>()

/** 命中返回缓存的状态对象并补出 mtime；未命中（含 stat 失败）返回 null */
function cachedState(file: string): { state: StorageStateShape; mtimeMs: number } | null {
  try {
    const mtimeMs = statSync(file).mtimeMs
    const hit = stateCache.get(file)
    if (hit && hit.mtimeMs === mtimeMs) return { state: hit.state, mtimeMs }
  } catch {
    // 文件刚被外部删掉：按未命中处理，走既有的读失败路径
  }
  return null
}

function putStateCache(file: string, state: StorageStateShape): void {
  try {
    stateCache.set(file, { mtimeMs: statSync(file).mtimeMs, state })
  } catch {
    // 写后 stat 失败极罕见；丢缓存只损失一次性能
  }
}

function invalidateStateCache(files: string[]): void {
  for (const file of files) stateCache.delete(file)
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
  invalidateStateCache([encryptedPath(workspaceDir, key), plainPath(workspaceDir, key)])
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
    const cached = cachedState(encFile)
    if (cached) return { state: cached.state, encrypted: true, plaintext: false, file: encFile }
    try {
      const raw = Buffer.from(readFileSync(encFile, 'utf8'), 'base64')
      const json = safeStorage.decryptString(raw)
      const state = JSON.parse(json)
      putStateCache(encFile, state)
      return { state, encrypted: true, plaintext: false, file: encFile }
    } catch (error) {
      browserLog.warn('登录态快照解密失败，将按未登录处理', error)
      // broken：文件还在，只是这套钥匙串解不开 —— 不能当成「没有登录态」去覆盖它
      return { state: undefined, encrypted: true, plaintext: false, file: encFile, broken: true }
    }
  }

  const jsonFile = plainPath(workspaceDir, key)
  if (existsSync(jsonFile)) {
    const cached = cachedState(jsonFile)
    if (cached) return { state: cached.state, encrypted: false, plaintext: true, file: jsonFile }
    try {
      const state = JSON.parse(readFileSync(jsonFile, 'utf8'))
      putStateCache(jsonFile, state)
      return { state, encrypted: false, plaintext: true, file: jsonFile }
    } catch (error) {
      browserLog.warn('登录态快照解析失败', error)
      return { state: undefined, encrypted: false, plaintext: true, file: jsonFile, broken: true }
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
  /** 是否与既有快照做了合并（避免匿名 Cookie 冲掉登录 Cookie） */
  merged: boolean
}

/**
 * 落盘模式。
 *
 * - `merge`（默认）：与既有快照合并，同名 Cookie 以新值覆盖，旧快照里仍有效的条目保留；
 * - `replace`：完全用新快照覆盖（仅在明确要丢弃旧登录态时使用）。
 */
export type StorageStateWriteMode = 'replace' | 'merge'

interface RawCookie {
  name?: unknown
  domain?: unknown
  path?: unknown
  expires?: unknown
}

/** Cookie 是否仍然有效：-1 / 缺省为会话 Cookie，过期时间按秒记 */
function cookieAlive(cookie: RawCookie, nowSec: number): boolean {
  const expires = Number(cookie.expires)
  if (!Number.isFinite(expires) || expires < 0) return true
  return expires > nowSec
}

/**
 * 合并两份登录态快照。
 *
 * 为什么必须合并而不是覆盖：会话掉登录后浏览器里只剩几个匿名 Cookie，
 * 直接覆盖会把上一次真正登录得到的 Cookie 洗掉 —— 实测快照从 278KB 掉到 1288B，
 * 之后每次运行都判定「无登录态」，用户看到的就是「登录态永远存不住」。
 * 合并以「同名 + 同域 + 同路径」为键，新快照优先，旧快照里未过期的条目保留。
 */
export function mergeStorageStates(previous: unknown, next: unknown): unknown {
  if (!previous || typeof previous !== 'object') return next
  if (!next || typeof next !== 'object') return previous
  const prev = previous as { cookies?: unknown; origins?: unknown }
  const cur = next as { cookies?: unknown; origins?: unknown }
  const nowSec = Math.floor(Date.now() / 1000)

  const cookies = new Map<string, Record<string, unknown>>()
  const putCookie = (raw: unknown): void => {
    if (!raw || typeof raw !== 'object') return
    const cookie = raw as Record<string, unknown>
    const key = `${String(cookie.name)}\u0000${String(cookie.domain)}\u0000${String(cookie.path ?? '/')}`
    cookies.set(key, cookie)
  }
  if (Array.isArray(prev.cookies)) {
    for (const cookie of prev.cookies) {
      if (!cookieAlive(cookie as RawCookie, nowSec)) continue
      putCookie(cookie)
    }
  }
  if (Array.isArray(cur.cookies)) for (const cookie of cur.cookies) putCookie(cookie)

  const origins = new Map<string, Map<string, unknown>>()
  const putOrigins = (list: unknown, overwrite: boolean): void => {
    if (!Array.isArray(list)) return
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue
      const item = entry as { origin?: unknown; localStorage?: unknown }
      const origin = String(item.origin ?? '')
      if (!origin) continue
      let bucket = origins.get(origin)
      if (!bucket) {
        bucket = new Map()
        origins.set(origin, bucket)
      }
      if (!Array.isArray(item.localStorage)) continue
      for (const pair of item.localStorage) {
        if (!pair || typeof pair !== 'object') continue
        const name = String((pair as { name?: unknown }).name ?? '')
        if (!name) continue
        // 旧快照只补空缺，新快照的值永远优先
        if (!overwrite && bucket.has(name)) continue
        bucket.set(name, pair)
      }
    }
  }
  putOrigins(prev.origins, false)
  putOrigins(cur.origins, true)

  return {
    ...(previous as Record<string, unknown>),
    ...(next as Record<string, unknown>),
    cookies: [...cookies.values()],
    origins: [...origins.entries()].map(([origin, bucket]) => ({
      origin,
      localStorage: [...bucket.values()]
    }))
  }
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
  options: { explicit?: boolean; mode?: StorageStateWriteMode } = {}
): StorageStateSaveResult {
  if (options.explicit) {
    unmarkCleared(workspaceDir, key)
  } else if (isStorageStateCleared(workspaceDir, key)) {
    browserLog.info('登录态已被手动清除，跳过自动保存', { key })
    return { encrypted: false, plaintext: false, path: '', skipped: true, merged: false }
  }

  /**
   * 默认走合并：掉登录的会话只会带来几个匿名 Cookie，直接覆盖等于把上一次
   * 真正登录的凭证抹掉。合并后旧登录 Cookie 仍在，下一次运行还认得这个人。
   */
  const mode = options.mode ?? 'merge'
  let payload = state
  let merged = false
  if (mode === 'merge') {
    const previous = loadStorageState(workspaceDir, key).state
    if (previous) {
      payload = mergeStorageStates(previous, state)
      merged = true
    }
  }

  const json = JSON.stringify(payload)
  const dir = join(workspaceDir, 'storage-states')
  mkdirSync(dir, { recursive: true })

  if (safeStorage.isEncryptionAvailable()) {
    const file = encryptedPath(workspaceDir, key)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, safeStorage.encryptString(json).toString('base64'), 'utf8')
    // 快照含完整登录态，权限收紧到仅属主可读写（Windows 上该调用为 no-op）
    chmodSync(file, 0o600)
    invalidateStateCache([file])
    return { encrypted: true, plaintext: false, path: file, skipped: false, merged }
  }

  const file = plainPath(workspaceDir, key)
  writeFileSync(file, json, 'utf8')
  // 降级模式的唯一防线是文件权限：只允许属主读（多用户主机上防止其他账号窃取登录态）
  chmodSync(file, 0o600)
  invalidateStateCache([file])
  browserLog.warn('系统钥匙串不可用，登录态快照以明文保存（降级模式，权限 0600）', { file })
  return { encrypted: false, plaintext: true, path: file, skipped: false, merged }
}
