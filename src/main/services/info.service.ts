import { app, safeStorage } from 'electron'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import type { AppInfo, WorkspaceStats } from '@shared/types'
import { getDatabasePath } from '../store/db'
import { getSettings } from './config.service'
import { runDao } from '../store/dao/run.dao'
import { projectDao } from '../store/dao/project.dao'
import { workflowDao } from '../store/dao/workflow.dao'
import { runService } from './run.service'
import { resolveBrowserExecutable } from '../playwright/resolve'
import { collectProcessMetrics } from '../monitors/resource'

const require = createRequire(import.meta.url)

function packageVersion(name: string): string {
  try {
    return (require(`${name}/package.json`) as { version: string }).version
  } catch {
    return '—'
  }
}

/**
 * Chromium 状态：playwright-core 不自带浏览器二进制，首次使用需下载。
 * 这里只做「探测」，不做下载，避免冷启动被网络阻塞。
 */
async function probeChromium(): Promise<{ revision: string | null; installed: boolean }> {
  try {
    const { chromium } = await import('playwright-core')
    const executable = chromium.executablePath()
    const revision = executable.match(/chromium-(\d+)/)?.[1] ?? null
    return { revision, installed: existsSync(executable) }
  } catch {
    return { revision: null, installed: false }
  }
}

export async function getAppInfo(): Promise<AppInfo> {
  const chromium = await probeChromium()
  // 实际内核走与运行时同一套解析 —— 设置页显示的必须是「真的在用哪一个」
  const browser = resolveBrowserExecutable()
  return {
    appVersion: app.getVersion(),
    electronVersion: process.versions.electron ?? '—',
    chromeVersion: process.versions.chrome ?? '—',
    nodeVersion: process.versions.node ?? '—',
    platform: process.platform,
    arch: process.arch,
    workspaceDir: getSettings().workspaceDir,
    dbPath: getDatabasePath(),
    encryptionAvailable: safeStorage.isEncryptionAvailable(),
    playwrightVersion: packageVersion('playwright-core'),
    chromiumRevision: chromium.revision,
    chromiumInstalled: chromium.installed,
    browserSource: browser.source,
    browserLabel: browser.label,
    browserPath: browser.resolvedPath
  }
}

export async function getWorkspaceStats(): Promise<WorkspaceStats> {
  const run = runDao.stats()
  const instances = runService.instances()
  // 应用整体水位：与「全局内存上限」比较用的就是这个数（运行卡片上的数字是按运行归因的另一个量）
  const appWide = await collectProcessMetrics(process.pid)
  return {
    projectCount: projectDao.count(),
    workflowCount: workflowDao.all(true).length,
    runCountToday: run.runCountToday,
    successRateToday: run.successRateToday,
    runningCount: instances.filter((i) => i.status === 'running').length,
    queuedCount: instances.filter((i) => i.status === 'queued').length,
    totalMemoryMb: Math.round(instances.reduce((sum, i) => sum + (i.metric?.memoryMb ?? 0), 0)),
    appMemoryMb: Math.round(appWide.memoryMb)
  }
}
