/**
 * 自动更新（electron-updater + GitHub Releases）。
 *
 * 与 M9「检查更新」（app:checkUpdate，更新源 JSON + 打开下载页）并存：
 * M9 适合没有完整分发渠道的场景；这里走 electron-updater 的完整链路 ——
 * 检查 → 下载（NSIS blockmap 差量）→ 退出并安装，数据全部本地保留。
 *
 * 设计：
 *  1. 单一状态机 state，任何变化都全量广播 EVENT_CH.appUpdate（快照语义，渲染层不自行累积）；
 *  2. 发布配置只认打包时内置的 app-update.yml（publish: github 生成，asar 内），
 *     开发环境 / 未配置发布通道时 supported=false，所有动作直接短路，不抛错；
 *  3. autoUpdater 的事件里 autoDownload/autoInstallOnAppQuit 全关 —— 下载与安装
 *     都必须由用户在设置页显式触发（桌面工具类应用的克制默认）；
 *  4. 网络失败折叠进 state.error，永不向上抛 —— 更新是后台增值功能，失败不能打扰主流程。
 */
import { app, BrowserWindow } from 'electron'
import type { AppUpdateState, AppUpdateStatus } from '@shared/types'
import { EVENT_CH } from '@shared/channels'
import { mainLog } from '../utils/logger'

let state: AppUpdateState = {
  status: 'idle',
  version: null,
  currentVersion: app.getVersion(),
  notes: null,
  date: null,
  progress: null,
  error: null,
  supported: false,
  checkedAt: null
}

/** 打包环境才有 electron-updater 的运行配置（publish 配置生成的 app-update.yml） */
function updaterSupported(): boolean {
  // autoUpdater 的判据就是「有没有内置更新配置文件」；用 app.isPackaged 前置短路，
  // 避免开发态触碰 electron-updater 内部的 readFile 逻辑。
  return app.isPackaged
}

function broadcast(): void {
  const snapshot: AppUpdateState = { ...state }
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(EVENT_CH.appUpdate, snapshot)
  }
}

function transition(status: AppUpdateStatus, patch: Partial<AppUpdateState> = {}): void {
  state = { ...state, ...patch, status }
  broadcast()
}

/** releaseNotes 可能是纯文本、HTML 或 UpdateInfo 描述对象：统一去标签 + 截断 */
function plainNotes(raw: unknown): string | null {
  if (!raw) return null
  let text = ''
  if (typeof raw === 'string') {
    text = raw
  } else if (Array.isArray(raw)) {
    text = raw.map((item) => (typeof item === 'string' ? item : '')).join('\n')
  } else if (typeof raw === 'object' && 'note' in (raw as Record<string, unknown>)) {
    const note = (raw as { note?: unknown }).note
    if (typeof note === 'string') text = note
  }
  text = text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
  return text ? text.slice(0, 800) : null
}

/** 惰性加载 electron-updater：开发态 / 测试态不进主包依赖链 */
type AutoUpdaterLike = {
  autoDownload: boolean
  autoInstallOnAppQuit: boolean
  on(event: string, listener: (...args: never[]) => void): unknown
  checkForUpdates(): Promise<{ updateInfo: { version: string; releaseNotes?: unknown; releaseDate?: string } } | null>
  downloadUpdate(): Promise<unknown>
  quitAndInstall(): void
}

let cached: AutoUpdaterLike | null = null

async function loadUpdater(): Promise<AutoUpdaterLike | null> {
  if (!updaterSupported()) return null
  if (cached) return cached
  try {
    const mod = (await import('electron-updater')) as { autoUpdater: AutoUpdaterLike }
    cached = mod.autoUpdater
    return cached
  } catch (error) {
    mainLog.error('electron-updater 加载失败', error)
    return null
  }
}

/** 绑定一次 autoUpdater 事件；supported=false 的环境下永远不会被调用 */
let wired = false

async function ensureWired(): Promise<AutoUpdaterLike | null> {
  const updater = await loadUpdater()
  if (!updater) return null
  if (wired) return updater
  wired = true

  // 下载与安装全部由设置页显式触发；quitAndInstall 前不静默替换二进制
  updater.autoDownload = false
  updater.autoInstallOnAppQuit = false

  updater.on('checking-for-update', () => {
    transition('checking')
  })
  updater.on('update-available', (info: unknown) => {
    const updateInfo = info as { version?: string; releaseNotes?: unknown; releaseDate?: string }
    transition('available', {
      version: updateInfo?.version ?? null,
      notes: plainNotes(updateInfo?.releaseNotes),
      date: updateInfo?.releaseDate ?? null,
      error: null
    })
  })
  updater.on('update-not-available', () => {
    transition('none', { version: null, notes: null, date: null, error: null })
  })
  updater.on('download-progress', (progress: unknown) => {
    const p = progress as {
      percent?: number
      transferred?: number
      total?: number
      bytesPerSecond?: number
    }
    const mb = (bytes: number | undefined): number => Math.round(((bytes ?? 0) / 1024 / 1024) * 10) / 10
    transition('downloading', {
      progress: {
        percent: Math.max(0, Math.min(100, Math.round(p?.percent ?? 0))),
        transferredMb: mb(p?.transferred),
        totalMb: mb(p?.total),
        bytesPerSecond: Math.max(0, Math.round(p?.bytesPerSecond ?? 0))
      }
    })
  })
  updater.on('update-downloaded', (info: unknown) => {
    const updateInfo = info as { version?: string; releaseNotes?: unknown; releaseDate?: string }
    transition('downloaded', {
      version: updateInfo?.version ?? state.version,
      notes: plainNotes(updateInfo?.releaseNotes) ?? state.notes,
      date: updateInfo?.releaseDate ?? state.date,
      progress: null,
      error: null
    })
  })
  updater.on('error', (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    // 下载中断 / 检查失败都落回可操作状态：error 展示给用户，状态退回 idle 便于重试
    transition('idle', { error: message, progress: null })
    mainLog.error('自动更新失败', message)
  })
  return updater
}

/** 查询状态快照（渲染层 reload 后恢复 UI 用） */
export function appUpdateState(): AppUpdateState {
  return { ...state, supported: updaterSupported() }
}

/**
 * 触发一次检查。并发收敛：checking 中重复调用直接返回当前快照。
 * supported=false 时返回「不可用」快照而不是错误 —— 渲染层按 supported 渲染入口。
 */
export async function checkForAppUpdate(): Promise<AppUpdateState> {
  if (!updaterSupported()) return appUpdateState()
  if (state.status === 'checking' || state.status === 'downloading') return appUpdateState()
  const updater = await ensureWired()
  if (!updater) {
    transition('error', { error: 'electron-updater 初始化失败', progress: null })
    return appUpdateState()
  }
  try {
    transition('checking', { error: null, progress: null })
    // 事件回调里已经广播过 available/none；这里只兜事件缺失的极端情况
    const result = await updater.checkForUpdates()
    state = { ...state, checkedAt: new Date().toISOString() }
    if (!result) transition('none')
    broadcast()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // update-available 事件可能先于 Promise resolve 到达（已是新版面的正常路径）：
    // 只有状态还停在 checking 才视为失败
    if (state.status === 'checking') {
      transition('idle', { error: message, progress: null })
    }
    mainLog.error('检查更新失败', message)
  }
  return appUpdateState()
}

/** 开始下载（available 状态下有效；downloading 重复点击幂等返回） */
export async function downloadAppUpdate(): Promise<AppUpdateState> {
  if (!updaterSupported()) return appUpdateState()
  if (state.status === 'downloading') return appUpdateState()
  const updater = await ensureWired()
  if (!updater) {
    transition('error', { error: 'electron-updater 初始化失败', progress: null })
    return appUpdateState()
  }
  try {
    transition('downloading', { error: null, progress: { percent: 0, transferredMb: 0, totalMb: 0, bytesPerSecond: 0 } })
    await updater.downloadUpdate()
    // downloadUpdate 的 Promise 在 update-downloaded 事件后 resolve；状态已由事件广播
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    transition('idle', { error: message, progress: null })
    mainLog.error('下载更新失败', message)
  }
  return appUpdateState()
}

/** 退出并安装（downloaded 状态下有效）。返回 false = 状态不允许，渲染层按钮不响应 */
export function installAppUpdate(): boolean {
  if (state.status !== 'downloaded') return false
  const updater = cached
  if (!updater) return false
  mainLog.info('退出并安装更新', { version: state.version })
  // NSIS：exit 后由内置的安装器接管覆盖安装；before-quit 链路照常收尾
  updater.quitAndInstall()
  return true
}

/** 渲染层查询用（app.ipc 注册） */
export const updaterService = {
  state: appUpdateState,
  check: checkForAppUpdate,
  download: downloadAppUpdate,
  install: installAppUpdate
}
