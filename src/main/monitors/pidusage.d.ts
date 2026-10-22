/**
 * pidusage 未随包发布类型声明（v4 起仅提供 JS），这里按其实际导出补充最小声明。
 * 之所以不装 @types/pidusage：那是 v2 的类型，与 v4 的 Promise API 不一致。
 */
declare module 'pidusage' {
  export interface PidStat {
    cpu: number
    memory: number
    ppid: number
    pid: number
    ctime: number
    elapsed: number
    timestamp: number
  }

  export interface PidUsageOptions {
    maxage?: number
  }

  function pidusage(pid: number | number[], options?: PidUsageOptions): Promise<Record<string, PidStat>>
  function pidusage(pid: number | number[], callback: (error: Error | null, stats: Record<string, PidStat>) => void): void

  export default pidusage
}
