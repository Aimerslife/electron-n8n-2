/**
 * 资源监控。
 * 关键点（对应开发文档 M1 实现提示）：单个 pid 的占用远远不够 ——
 * 必须先递归枚举进程树再逐 PID 汇总，否则浏览器（多进程架构）内存会严重偏低。
 *
 * Windows 上**不走** pidtree/pidusage：它们在 wmic 缺失（Win11）时每次调用都
 * 独立启动一个 PowerShell，采样周期又短，进程会叠积。这里改为一次采样整张进程表
 * （monitors/winproc.ts），进程树与 CPU 增量都在本地算；其它平台仍走原库。
 */
import pidusage from 'pidusage'
import { expandTree } from '../utils/proc'
import { expandByTable, sampleProcessTable, type ProcRow } from './winproc'

export interface ProcessMetrics {
  cpu: number
  memoryMb: number
  processCount: number
}

/** 上一次进程表：CPU 占用率按两次采样的累计 CPU 时间差计算（与 pidusage 同口径） */
let lastTable: { at: number; rows: Map<number, ProcRow> } | null = null

interface TableStats {
  rows: ProcRow[]
  /** pid → 本周期 CPU 百分比 / 内存 MB */
  stats: Map<number, { cpu: number; memoryMb: number }>
}

/** 取一份带 CPU 百分比的进程表；非 Windows / 采样失败返回 null */
async function readTable(): Promise<TableStats | null> {
  const rows = await sampleProcessTable()
  if (!rows) return null
  const now = Date.now()
  const prev = lastTable
  lastTable = { at: now, rows: new Map(rows.map((row) => [row.pid, row])) }
  const stats = new Map<number, { cpu: number; memoryMb: number }>()
  for (const row of rows) {
    const before = prev?.rows.get(row.pid)
    const elapsed = prev ? now - prev.at : 0
    const delta = before && elapsed > 0 ? row.cpuMs - before.cpuMs : 0
    // 单位：单核百分比（可 >100），与 pidusage 返回口径一致
    const cpu = elapsed > 0 ? Math.max(0, (100 * delta) / elapsed) : 0
    stats.set(row.pid, { cpu, memoryMb: row.memoryMb })
  }
  return { rows, stats }
}

function sumPids(list: number[], stats: Map<number, { cpu: number; memoryMb: number }>): ProcessMetrics {
  let cpu = 0
  let memoryMb = 0
  for (const pid of list) {
    const item = stats.get(pid)
    if (!item) continue
    cpu += item.cpu
    memoryMb += item.memoryMb
  }
  return { cpu, memoryMb, processCount: list.length }
}

/**
 * 对给定 pid 列表取数。
 * 已退出的 pid 直接跳过（浏览器回收后这一帧仍可能在采样），不能让一个死 pid 把整组数字清成 0。
 */
export async function collectPidMetrics(pids: number[]): Promise<ProcessMetrics> {
  if (!pids.length) return { cpu: 0, memoryMb: 0, processCount: 0 }

  const table = await readTable()
  if (table) return sumPids(pids, table.stats)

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
  return collectTreeMetrics([rootPid])
}

/**
 * 以一组 pid 为根，采样各自进程树的总和。
 * Windows 上走一次进程表快照（展开在本地做），其它平台回退 pidtree + pidusage。
 */
export async function collectTreeMetrics(rootPids: number[]): Promise<ProcessMetrics> {
  if (!rootPids.length) return { cpu: 0, memoryMb: 0, processCount: 0 }
  const table = await readTable()
  if (table) {
    const pids = new Set<number>()
    for (const root of rootPids) {
      for (const pid of expandByTable(table.rows, [root])) pids.add(pid)
    }
    return sumPids([...pids], table.stats)
  }

  const expanded = new Set<number>()
  for (const root of rootPids) {
    for (const pid of await expandTree([root])) expanded.add(pid)
  }
  return collectPidMetrics(expanded.size ? [...expanded] : rootPids)
}
