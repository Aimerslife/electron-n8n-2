import dayjs from 'dayjs'
import { i18n } from '@/i18n'

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '—'
  if (ms < 1000) return `${Math.round(ms)}ms`
  const totalSeconds = Math.floor(ms / 1000)
  const h = Math.floor(totalSeconds / 3600)
  const m = Math.floor((totalSeconds % 3600) / 60)
  const s = totalSeconds % 60
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`
  if (m > 0) return `${m}m ${String(s).padStart(2, '0')}s`
  return `${s}.${String(Math.floor((ms % 1000) / 100))}s`
}

export function formatRelative(iso: string | null | undefined): string {
  if (!iso) return '—'
  const diff = Date.now() - new Date(iso).getTime()
  const abs = Math.abs(diff)
  const { t } = i18n.global
  // [上限毫秒, 除数毫秒, 单位词条]；超过 30 天直接回退日期格式
  const steps: Array<[number, number, string]> = [
    [60_000, 1000, 'format.second'],
    [3_600_000, 60_000, 'format.minute'],
    [86_400_000, 3_600_000, 'format.hour'],
    [2_592_000_000, 86_400_000, 'format.day']
  ]
  for (const [limit, divisor, unit] of steps) {
    if (abs < limit) {
      const n = Math.max(1, Math.round(abs / divisor))
      return t(diff >= 0 ? 'format.ago' : 'format.later', { n, unit: t(unit) })
    }
  }
  return dayjs(iso).format('YYYY-MM-DD')
}

export function formatTime(iso: string | null | undefined): string {
  return iso ? dayjs(iso).format('YYYY-MM-DD HH:mm:ss') : '—'
}

export function formatClock(iso: string | null | undefined): string {
  return iso ? dayjs(iso).format('HH:mm:ss') : '—'
}

/** 毫秒时间戳版（RunTimeline 泳道刻度/触发点用）：withSeconds=false 只到分 */
export function formatClockTs(ts: number, withSeconds = false): string {
  const date = new Date(ts)
  const pad = (value: number): string => String(value).padStart(2, '0')
  const hm = `${pad(date.getHours())}:${pad(date.getMinutes())}`
  return withSeconds ? `${hm}:${pad(date.getSeconds())}` : hm
}

export function formatMemory(mb: number | null | undefined): string {
  if (mb === null || mb === undefined) return '—'
  if (mb < 1024) return `${mb.toFixed(0)} MB`
  return `${(mb / 1024).toFixed(2)} GB`
}

export function formatPercent(value: number): string {
  return `${(value * 100).toFixed(value >= 0.995 || value === 0 ? 0 : 1)}%`
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

export function shortPath(path: string, max = 48): string {
  if (path.length <= max) return path
  const parts = path.split(/[\\/]/)
  const tail = parts.slice(-2).join('/')
  return `…/${tail}`
}

export function ellipsis(text: string, max = 60): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}
