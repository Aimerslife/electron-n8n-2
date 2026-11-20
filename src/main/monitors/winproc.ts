/**
 * Windows 进程表采样：**一次** PowerShell 调用拿回整张进程表
 * （pid / 父 pid / 工作集 / 累计 CPU 时间），进程树与占用率在本地算。
 *
 * 为什么不直接用 pidtree + pidusage：
 * 这两个库在 Windows 上都先试 `wmic`，Win11 已移除 wmic 时回退到独立启动一个
 * `powershell.exe`。单次 PowerShell 冷启动 + 加载 CIM 约 0.5~1.5s、每个 20~40MB、
 * CPU 2~6% —— 资源采样每 1.5s 一轮，运行面板与全局水位各调一次，进程会滚雪球式
 * 叠积（一次循环测试跑下来能看到十几个 PowerShell 在跑）。
 *
 * 现在同一采样窗口内所有调用共享一次采样（inflight + 短缓存），
 * 稳态下每个采样周期最多一个 PowerShell，且拿到的是一致快照。
 */
import { spawn } from 'node:child_process'

export interface ProcRow {
  pid: number
  ppid: number
  memoryMb: number
  /** kernel + user 累计 CPU 毫秒（单位换算已在 PowerShell 侧完成） */
  cpuMs: number
}

/** 单次采样结果在短窗口内共享：同一采样周期里 owned 树 / 全局水位只用一份快照 */
const CACHE_MS = 700
let cached: { at: number; rows: ProcRow[] } | null = null
let inflight: Promise<ProcRow[] | null> | null = null
let unsupported = false

/**
 * PowerShell 脚本：只输出数字字段，行式 `pid|ppid|ws|cpums`。
 * -NoProfile / -NonInteractive：跳过用户 profile，最快路径。
 * KernelModeTime / UserModeTime 单位 100ns，除 10000 得毫秒。
 */
const PS_SCRIPT =
  '$OutputEncoding=[Console]::OutputEncoding=[Text.Encoding]::UTF8;' +
  'Get-CimInstance Win32_Process | ForEach-Object {' +
  '"$($_.ProcessId)|$($_.ParentProcessId)|$($_.WorkingSetSize)|$(($_.KernelModeTime + $_.UserModeTime) / 10000)"' +
  '}'

function parseRows(out: string): ProcRow[] {
  const rows: ProcRow[] = []
  for (const line of out.split(/\r?\n/)) {
    const text = line.trim()
    if (!text) continue
    const parts = text.split('|')
    if (parts.length < 4) continue
    const pid = Number(parts[0])
    const ppid = Number(parts[1])
    const ws = Number(parts[2])
    const cpuMs = Number(parts[3])
    if (!Number.isFinite(pid) || pid <= 0) continue
    rows.push({
      pid,
      ppid: Number.isFinite(ppid) ? ppid : 0,
      memoryMb: Number.isFinite(ws) ? ws / 1024 / 1024 : 0,
      cpuMs: Number.isFinite(cpuMs) ? cpuMs : 0
    })
  }
  return rows
}

/** 采样整张进程表；非 Windows 或失败返回 null（调用方回退 pidtree/pidusage） */
export async function sampleProcessTable(): Promise<ProcRow[] | null> {
  if (process.platform !== 'win32' || unsupported) return null
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.rows
  if (inflight) return inflight

  inflight = new Promise<ProcRow[] | null>((resolve) => {
    let child
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PS_SCRIPT], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore']
      })
    } catch {
      unsupported = true
      resolve(null)
      return
    }

    let out = ''
    let settled = false
    const done = (rows: ProcRow[] | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(rows)
    }

    // 硬闸：PowerShell 卡住（CIM 服务异常）不能把采样链挂死
    const timer = setTimeout(() => {
      child?.kill()
      done(null)
    }, 8000)

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      out += chunk
    })
    child.on('error', () => done(null))
    child.on('close', (code) => {
      if (code !== 0) return done(null)
      const rows = parseRows(out)
      if (!rows.length) return done(null)
      cached = { at: Date.now(), rows }
      done(rows)
    })
  }).finally(() => {
    inflight = null
  })

  return inflight
}

/** 从进程表按 ppid 展开子树（含给定 pid 自身）；表里没有的 pid 也保留 */
export function expandByTable(rows: ProcRow[], roots: number[]): number[] {
  const childrenOf = new Map<number, number[]>()
  for (const row of rows) {
    const list = childrenOf.get(row.ppid)
    if (list) list.push(row.pid)
    else childrenOf.set(row.ppid, [row.pid])
  }
  const out = new Set<number>()
  const queue = [...roots]
  while (queue.length) {
    const next = queue.shift() as number
    if (out.has(next)) continue
    out.add(next)
    for (const child of childrenOf.get(next) ?? []) queue.push(child)
  }
  return [...out]
}
