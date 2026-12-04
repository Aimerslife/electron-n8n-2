/**
 * 看板数值/日期格式化纯函数（shared：主进程与渲染层共用）。
 *
 * WidgetStyle 的 thousands / percent / decimals / unit / dateFormat 在这里收口：
 * KPI 卡、表格卡、图表轴与 tooltip 各自调用，显示口径一致。
 */
import type { WidgetStyle } from './types'

/** 数值显示格式化：percent（0.12 → 12%）> thousands 千分位 > 原值；decimals 控制小数位 */
export function formatMetric(value: unknown, style: WidgetStyle): string {
  const raw = typeof value === 'number' ? value : Number(String(value ?? '').replace(/[,\s￥$€£%]/g, ''))
  if (!Number.isFinite(raw)) return String(value ?? '—')
  const decimals = style.decimals ?? 0
  if (style.percent) {
    const pct = raw * 100
    return `${pct.toLocaleString(undefined, { maximumFractionDigits: decimals })}%`
  }
  if (style.thousands === false) {
    return raw.toFixed(decimals)
  }
  return raw.toLocaleString(undefined, { maximumFractionDigits: decimals })
}

/** 极简日期格式化：dayjs token 子集（YYYY/MM/DD/HH/mm/ss），不做完整日期库依赖 */
export function formatDate(value: unknown, style: WidgetStyle): string {
  const format = style.dateFormat?.trim()
  if (!format) return String(value ?? '')
  const d = new Date(String(value ?? ''))
  if (Number.isNaN(d.getTime())) return String(value ?? '')
  const pad = (n: number): string => String(n).padStart(2, '0')
  return format
    .replace(/YYYY/g, String(d.getFullYear()))
    .replace(/MM/g, pad(d.getMonth() + 1))
    .replace(/DD/g, pad(d.getDate()))
    .replace(/HH/g, pad(d.getHours()))
    .replace(/mm/g, pad(d.getMinutes()))
    .replace(/ss/g, pad(d.getSeconds()))
}

/** 单元格综合格式化：数值列走 formatMetric，配了 dateFormat 走 formatDate，其余原样 */
export function formatCell(value: unknown, style: WidgetStyle, isDateColumn = false): string {
  if (style.dateFormat && isDateColumn) return formatDate(value, style)
  if (typeof value === 'number' || (typeof value === 'string' && value !== '' && Number.isFinite(Number(value.replace(/[,\s￥$€£%]/g, ''))))) {
    return formatMetric(value, style)
  }
  return String(value ?? '')
}
