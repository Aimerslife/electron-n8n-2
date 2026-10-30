/**
 * 浏览器内核解析：把「用哪个 Chromium」这件事收敛到一个函数里。
 *
 * 查找顺序（这也是设置项「浏览器目录」的语义）：
 *   1. 用户指定的浏览器目录 —— 立即生效，不需要重启；
 *   2. playwright-core 自带的 Chromium（默认缓存位置）；
 *   3. 系统安装的 Edge / Chrome（回退，功能等价）。
 *
 * 为什么不用 PLAYWRIGHT_BROWSERS_PATH 环境变量：playwright-core 在**模块加载时**
 * 就把该变量读进内部常量，而构建产物会把 `import { chromium }` 提升到 bundle 顶部 ——
 * 任何在模块体里设置环境变量的尝试都晚了一步（实测：注入点在第 31 行，导入在第 9 行）。
 * 显式传 executablePath 没有这个时序问题，也更容易在界面上说清楚「当前用的到底是哪一个」。
 */
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import type { BrowserSource } from '@shared/types'
import { getSettings } from '../services/config.service'

export interface BrowserExecutable {
  /** 传给 chromium.launch 的路径；undefined = 用 playwright 的自带解析 */
  executablePath?: string
  /** 界面展示用的来源说明 */
  label: string
  source: BrowserSource
  /** 实际会使用的可执行文件路径（解析不到时为 null） */
  resolvedPath: string | null
  /** 是否回退到了系统浏览器 */
  isFallback: boolean
}

/**
 * 各平台下 Chromium 可执行文件在 revision 目录内的候选相对路径。
 * playwright 1.53+ 的 Chromium 换成了 Chrome for Testing 构建（chrome-win64 等布局），
 * 旧版内核（chrome-win 等）依然认 —— 新布局优先，旧布局回退，两代内核都能被找到。
 */
function relativeBinaryPaths(): string[] {
  if (process.platform === 'win32') {
    return [join('chrome-win64', 'chrome.exe'), join('chrome-win', 'chrome.exe')]
  }
  if (process.platform === 'darwin') {
    return [
      join(
        'chrome-mac-arm64',
        'Google Chrome for Testing.app',
        'Contents',
        'MacOS',
        'Google Chrome for Testing'
      ),
      join(
        'chrome-mac-x64',
        'Google Chrome for Testing.app',
        'Contents',
        'MacOS',
        'Google Chrome for Testing'
      ),
      join('chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium')
    ]
  }
  return [join('chrome-linux64', 'chrome'), join('chrome-linux', 'chrome')]
}

/**
 * 在指定目录里找 Chromium。
 * 按 `chromium-<revision>` 命名规则扫描并取 revision 最大的一份 ——
 * 不硬编码 revision，因为升级 playwright-core 后它会变。
 */
export function findChromiumIn(browserDir: string): string | null {
  const relatives = relativeBinaryPaths()
  try {
    const revisions = readdirSync(browserDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith('chromium-'))
      .map((entry) => ({ name: entry.name, revision: Number(entry.name.split('-')[1] ?? 0) }))
      .filter((entry) => Number.isFinite(entry.revision))
      .sort((left, right) => right.revision - left.revision)

    for (const entry of revisions) {
      for (const relative of relatives) {
        const candidate = join(browserDir, entry.name, relative)
        if (existsSync(candidate)) return candidate
      }
    }
  } catch {
    // 目录不存在或不可读：视为未在此目录安装
  }
  return null
}

function systemCandidates(): Array<{ path: string; label: string }> {
  const candidates: Array<{ path: string; label: string }> = []
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA ?? ''
    const programFiles = process.env.PROGRAMFILES ?? ''
    const programFilesX86 = process.env['PROGRAMFILES(X86)'] ?? ''
    candidates.push(
      { path: join(localAppData, 'Microsoft/Edge/Application/msedge.exe'), label: '系统 Edge' },
      { path: join(programFiles, 'Microsoft/Edge/Application/msedge.exe'), label: '系统 Edge' },
      { path: join(programFilesX86, 'Microsoft/Edge/Application/msedge.exe'), label: '系统 Edge' },
      { path: join(programFiles, 'Google/Chrome/Application/chrome.exe'), label: '系统 Chrome' },
      { path: join(programFilesX86, 'Google/Chrome/Application/chrome.exe'), label: '系统 Chrome' },
      { path: join(localAppData, 'Google/Chrome/Application/chrome.exe'), label: '系统 Chrome' }
    )
  } else if (process.platform === 'darwin') {
    candidates.push(
      { path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', label: '系统 Chrome' },
      { path: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', label: '系统 Edge' }
    )
  } else {
    candidates.push(
      { path: '/usr/bin/google-chrome', label: 'Chrome' },
      { path: '/usr/bin/chromium', label: 'Chromium' },
      { path: '/usr/bin/microsoft-edge', label: 'Edge' }
    )
  }
  return candidates
}

/** 解析当前应该使用的浏览器内核 */
export function resolveBrowserExecutable(): BrowserExecutable {
  // 1. 用户指定目录优先
  const { browserDir } = getSettings()
  const custom = findChromiumIn(browserDir)
  if (custom) {
    return {
      executablePath: custom,
      label: '自定义浏览器目录',
      source: 'custom',
      resolvedPath: custom,
      isFallback: false
    }
  }

  // 2. playwright-core 自带
  try {
    const bundled = chromium.executablePath()
    if (bundled && existsSync(bundled)) {
      return {
        executablePath: undefined,
        label: 'playwright chromium',
        source: 'bundled',
        resolvedPath: bundled,
        isFallback: false
      }
    }
  } catch {
    // playwright 未安装浏览器时 executablePath() 会抛错
  }

  // 3. 系统浏览器回退
  for (const candidate of systemCandidates()) {
    if (existsSync(candidate.path)) {
      return {
        executablePath: candidate.path,
        label: candidate.label,
        source: 'system',
        resolvedPath: candidate.path,
        isFallback: true
      }
    }
  }

  return {
    executablePath: undefined,
    label: '未找到可用内核',
    source: 'none',
    resolvedPath: null,
    isFallback: true
  }
}
