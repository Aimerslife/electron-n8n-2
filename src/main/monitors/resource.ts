/**
 * 资源监控。
 * 关键点（对应开发文档 M1 实现提示）：`pidusage` 只接受单 PID，
 * 必须先递归枚举进程树再逐 PID 汇总，否则浏览器（多进程架构）内存会严重偏低。
 */
import pidusage from 'pidusage'
import { expandTree } from '../utils/proc'

export interface ProcessMetrics {
  cpu: number
  memoryMb: number
  processCount: number
}

/**
 * 对给定 pid 列表取数。
 * 已退出的 pid 直接跳过（浏览器回收后这一帧仍可能在采样），不能让一个死 pid 把整组数字清成 0。
 */
export async function collectPidMetrics(pids: number[]): Promise<ProcessMetrics> {
  if (!pids.length) return { cpu: 0, memoryMb: 0, processCount: 0 }
  let stats: Record<string, { cpu?: number; memory?: number } | undefined>
  try {
    stats = (await pidusage(pids)) as Record<string, { cpu?: number; memory?: number } | undefined>
  } catch {
    // 全部 pid 都查不到时逐个好；逐个失败也算正常（进程刚退出）
    stats = {}
    await Promise.all(
      pids.map(async (pid) => {
        try {
          const single = (await pidusage(pid)) as { cpu?: number; memory?: number }
          stats[String(pid)] = single
        } catch {
          // 忽略已退出的进程
        }
      })
    )
  }

  let cpu = 0
  let memory = 0
  for (const key of Object.keys(stats)) {
    const item = stats[key]
    if (!item) continue
    cpu += item.cpu ?? 0
    memory += item.memory ?? 0
  }
  return { cpu, memoryMb: memory / 1024 / 1024, processCount: pids.length }
}

/** 以某个 pid 为根，采样整棵进程树 */
export async function collectProcessMetrics(rootPid: number): Promise<ProcessMetrics> {
  const pids = await expandTree([rootPid])
  return collectPidMetrics(pids.length ? pids : [rootPid])
}
