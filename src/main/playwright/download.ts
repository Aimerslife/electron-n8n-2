/**
 * 浏览器内核应用内下载/更新（M9 / 文档 7.1「设置中可查看/更新版本」）。
 *
 * 实现不自己造下载轮子：spawn playwright-core 自带的 CLI（`install chromium`），
 * 由它负责解析当前版本对应的 revision、从官方 CDN 下载、校验与解压。CLI 以
 * ELECTRON_RUN_AS_NODE 子进程运行（打包后 execPath 是 FlowPilot.exe，node 模式下
 * 可执行 CLI 脚本），`PLAYWRIGHT_BROWSERS_PATH` 指向设置里的浏览器目录 ——
 * 产物落在 `chromium-<revision>/` 布局上，与 resolve.ts 查找链的第 1 优先级一致，
 * 下载完成立即可用，不需要重启应用（新开浏览器会话即生效）。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { createRequire } from 'node:module'
import { BrowserWindow } from 'electron'
import { EVENT_CH } from '@shared/channels'
import type { BrowserDownloadState, BrowserDownloadStatus } from '@shared/types'
import { getSettings } from '../services/config.service'
import { mainLog } from '../utils/logger'
import { findChromiumIn } from './resolve'

const require = createRequire(import.meta.url)

/** 同一时间只允许一个下载进程 */
let child: ChildProcess | null = null

const state: BrowserDownloadState = {
  phase: 'idle',
  percent: 0,
  message: '',
  error: null,
  installedPath: null
}

function broadcast(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(EVENT_CH.browserDownload, state)
  }
}

/** 状态变化时广播；进度/阶段没有推进就不打扰渲染层（CLI 进度条是逐帧重绘的） */
function setState(patch: Partial<BrowserDownloadState>): void {
  const prev = { percent: state.percent, message: state.message }
  Object.assign(state, patch)
  if (state.percent !== prev.percent || state.message !== prev.message || patch.error !== undefined) {
    broadcast()
  }
}

/** playwright-core 期望的 Chromium revision：executablePath 未安装时也返回目标路径 */
function expectedRevision(): string | null {
  try {
    const playwright = require('playwright-core') as typeof import('playwright-core')
    return playwright.chromium.executablePath().match(/chromium-(\d+)/)?.[1] ?? null
  } catch {
    return null
  }
}

export function downloadStatus(): BrowserDownloadStatus {
  const installDir = getSettings().browserDir
  const installedPath = findChromiumIn(installDir)
  return {
    ...state,
    expectedRevision: expectedRevision(),
    installedRevision: installedPath?.match(/chromium-(\d+)/)?.[1] ?? null,
    installDir
  }
}

/** CLI 输出片段里的进度与阶段：百分比、`45.2 MiB / 158.4 MiB`、downloading/extracting */
function parseProgress(text: string): { percent: number | null; stage: string | null } {
  const percent =
    text.match(/(\d{1,3}(?:\.\d+)?)%/)?.[1] ??
    (() => {
      const bytes = text.match(/([\d.]+)\s*(KiB|MiB|GiB)\s*\/\s*([\d.]+)\s*(KiB|MiB|GiB)/)
      if (!bytes) return null
      const unit: Record<string, number> = { KiB: 1 / 1024, MiB: 1, GiB: 1024 }
      const done = Number(bytes[1]) * unit[bytes[2]]
      const total = Number(bytes[3]) * unit[bytes[4]]
      return total > 0 ? String(Math.floor((done / total) * 100)) : null
    })()
  const lower = text.toLowerCase()
  const stage = lower.includes('extracting')
    ? '解压安装'
    : lower.includes('downloading')
      ? '下载 Chromium'
      : null
  return { percent: percent === null ? null : Math.min(99, Math.floor(Number(percent))), stage }
}

export function startDownload(): BrowserDownloadStatus {
  // 已在进行中：幂等返回当前状态，避免双开两个 CLI 抢同一个目录
  if (child) return downloadStatus()

  let cliPath: string
  try {
    cliPath = require.resolve('playwright-core/cli.js')
  } catch {
    setState({ phase: 'failed', error: '找不到 playwright-core CLI（安装不完整）' })
    return downloadStatus()
  }

  const browserDir = getSettings().browserDir
  setState({
    phase: 'downloading',
    percent: 0,
    message: '正在连接下载源…',
    error: null,
    installedPath: null
  })

  child = spawn(process.execPath, [cliPath, 'install', 'chromium', '--no-shell'], {
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      // 装到设置里的浏览器目录：resolve.ts 的查找链第 1 优先级就是这里
      PLAYWRIGHT_BROWSERS_PATH: browserDir
    },
    windowsHide: true
  })
  mainLog.info('开始下载 Chromium 内核', { browserDir })

  let stderrTail = ''
  child.stdout?.on('data', (buf: Buffer) => {
    const { percent, stage } = parseProgress(buf.toString())
    if (stage) setState({ message: stage })
    if (percent !== null && percent > state.percent) setState({ percent })
  })
  child.stderr?.on('data', (buf: Buffer) => {
    // 只留尾部：失败时展示的是最后一句人话，不是整段堆栈
    stderrTail = (stderrTail + buf.toString()).slice(-600)
  })
  child.on('error', (err) => {
    child = null
    setState({ phase: 'failed', error: err.message })
  })
  child.on('close', (code) => {
    const cancelled = state.error === '已取消'
    child = null
    if (code === 0) {
      const installed = findChromiumIn(getSettings().browserDir)
      setState({
        phase: 'done',
        percent: 100,
        message: '下载完成',
        error: null,
        installedPath: installed
      })
      mainLog.info('Chromium 内核下载完成', installed ?? '')
      return
    }
    setState({
      phase: 'failed',
      error: cancelled
        ? '已取消'
        : (stderrTail.trim().split('\n').pop() ?? '').trim() ||
          `下载失败（退出码 ${code ?? '未知'}）`
    })
  })

  return downloadStatus()
}

export function cancelDownload(): BrowserDownloadStatus {
  if (!child) return downloadStatus()
  state.error = '已取消'
  child.kill()
  mainLog.info('用户取消了 Chromium 下载')
  return downloadStatus()
}
