import { existsSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 运行产物清理（磁盘侧的保留策略，随应用启动执行一次）。
 *
 * 两个机器产物堆积源（落盘保留供回看是刻意设计，但没有保留策略就是无限堆积）：
 *  1. browser.upload 的 fileBase64 落盘 <downloadDir>/uploads/ —— 循环流程每轮一张 PNG，
 *     长期运行可累积上千文件；
 *  2. html2png（render 节点 / 脚本内建 API）落盘 <downloadDir>/html2png-<ts>.png；
 *  3. 节点截图与失败取证截图 <downloadDir>/screenshots/ —— fail-<ts>.png 与
 *     <runId>-<nodeId>.png，每次失败/截图节点各一张，同样无限堆积。
 *
 * 只清这三类机器产物：downloadDir 根目录里 browser.download 的用户下载不碰
 * （文件名任意、可能是用户要用的东西），uploads 里的子目录也不递归
 * （可能放了别的东西）。保留期与日志保留策略共用同一配置。
 */
export function cleanupRunArtifacts(downloadDir: string, retentionDays: number): number {
  if (retentionDays <= 0 || !downloadDir) return 0
  const cutoff = Date.now() - retentionDays * 86_400_000
  let removed = 0

  const sweepFile = (full: string): void => {
    try {
      if (statSync(full).mtimeMs < cutoff) {
        unlinkSync(full)
        removed += 1
      }
    } catch {
      // 单个文件失败（占用/权限）不阻断整体
    }
  }

  const readEntries = (dir: string): import('node:fs').Dirent[] => {
    try {
      return readdirSync(dir, { withFileTypes: true })
    } catch {
      return []
    }
  }

  // uploads 子目录：机器落盘的上传产物，全部文件按保留期清
  const uploadsDir = join(downloadDir, 'uploads')
  if (existsSync(uploadsDir)) {
    for (const entry of readEntries(uploadsDir)) {
      if (entry.isFile()) sweepFile(join(uploadsDir, entry.name))
    }
  }

  // screenshots 子目录：节点截图（<runId>-<nodeId>.png）与失败取证（fail-<ts>.png），
  // 全部是机器产物，按保留期清（与 uploads 同策略）
  const screenshotsDir = join(downloadDir, 'screenshots')
  if (existsSync(screenshotsDir)) {
    for (const entry of readEntries(screenshotsDir)) {
      if (entry.isFile()) sweepFile(join(screenshotsDir, entry.name))
    }
  }

  // downloadDir 根：只碰 html2png-<时间戳>.png 的机器产物（与用户下载明确区分）
  for (const entry of readEntries(downloadDir)) {
    if (entry.isFile() && /^html2png-\d+\.png$/.test(entry.name)) {
      sweepFile(join(downloadDir, entry.name))
    }
  }

  return removed
}
