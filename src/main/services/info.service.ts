import { app, safeStorage } from 'electron'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import type { AppInfo, WorkspaceStats } from '@shared/types'
import { getDatabasePath } from '../store/db'
import { getSettings } from './config.service'
import { runDao } from '../store/dao/run.dao'
import { projectDao } from '../store/dao/project.dao'
import { workflowDao } from '../store/dao/workflow.dao'
import { runService } from './run.service'
import { resolveBrowserExecutable } from '../playwright/resolve'
import { SANDBOX_LIBS } from '../engine/sandbox'
import { collectProcessMetrics } from '../monitors/resource'
import { mcpService } from './mcp.service'

const require = createRequire(import.meta.url)

/**
 * 系统钥匙串可用性探测（带兜底）。
 * Linux 无 keyring 服务（如最小化桌面/容器）时 isEncryptionAvailable 可能抛异常，
 * 统一折叠为 false —— 与 credential.service 的降级口径一致。
 */
function encryptionAvailableSafe(): boolean {
  try {
    return safeStorage.isEncryptionAvailable()
  } catch {
    return false
  }
}

/**
 * 整机 CPU 采样：os.cpus() 给的是累计时间片，必须两次取样做差。
 * 模块加载时先存一份基线，第一次 app:stats 就能拿到真实区间占用。
 */
interface CpuTimes {
  idle: number
  total: number
}

function readCpuTimes(): CpuTimes {
  let idle = 0
  let total = 0
  for (const cpu of os.cpus()) {
    idle += cpu.times.idle
    total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.idle + cpu.times.irq
  }
  return { idle, total }
}

let lastCpuTimes = readCpuTimes()

function readSystemCpu(): number {
  const next = readCpuTimes()
  const idle = next.idle - lastCpuTimes.idle
  const total = next.total - lastCpuTimes.total
  lastCpuTimes = next
  if (total <= 0) return 0
  return Math.min(100, Math.max(0, Math.round((1 - idle / total) * 100)))
}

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
    // Linux 部分环境（无 keyring 服务）调用可能抛异常，兜底为不可用
    encryptionAvailable: encryptionAvailableSafe(),
    playwrightVersion: packageVersion('playwright-core'),
    sandboxLibs: SANDBOX_LIBS.map((lib) => ({ ...lib, version: packageVersion(lib.name) })),
    chromiumRevision: chromium.revision,
    chromiumInstalled: chromium.installed,
    browserSource: browser.source,
    browserLabel: browser.label,
    browserPath: browser.resolvedPath,
    // MCP 服务器实时状态（设置页 MCP 区块的徽标与连接指引）
    mcp: mcpService.status()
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
    dailyRuns: runDao.daily(7),
    totalMemoryMb: Math.round(instances.reduce((sum, i) => sum + (i.metric?.memoryMb ?? 0), 0)),
    appMemoryMb: Math.round(appWide.memoryMb),
    // pidusage 会把进程树的 CPU 逐进程相加（多核可超过 100）：展示层按 0–100 归一
    appCpuPercent: Math.min(100, Math.round(Math.max(0, appWide.cpu))),
    // 整机指标：与「应用自身占用」分开，页面展示的是电脑真实负载
    systemCpuPercent: readSystemCpu(),
    systemMemoryUsedMb: Math.round((os.totalmem() - os.freemem()) / 1024 / 1024),
    systemMemoryTotalMb: Math.round(os.totalmem() / 1024 / 1024)
  }
}
