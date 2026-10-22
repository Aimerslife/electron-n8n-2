import cronstrue from 'cronstrue/i18n'
import { i18n } from '@/i18n'

/** cron 表达式 → 人类可读描述（跟随界面语言；可视化 cron 生成器的文案来源） */
export function cnCron(expression: string): string {
  if (!expression) return ''
  try {
    const locale = i18n.global.locale.value === 'en-US' ? 'en' : 'zh_CN'
    return cronstrue.toString(expression, { locale, use24HourTimeFormat: true })
  } catch {
    return expression
  }
}

export function isValidCron(expression: string): boolean {
  if (!expression.trim()) return false
  try {
    cronstrue.toString(expression)
    return true
  } catch {
    return false
  }
}

export interface CronTemplate {
  key: string
  label: string
  expression: string
}

/** 可视化 cron 生成器的常用模板（M6 项目级调度直接复用） */
export const CRON_TEMPLATES: CronTemplate[] = [
  { key: 'every-5m', label: '每 5 分钟', expression: '*/5 * * * *' },
  { key: 'every-30m', label: '每 30 分钟', expression: '*/30 * * * *' },
  { key: 'hourly', label: '每小时整点', expression: '0 * * * *' },
  { key: 'daily-9', label: '每天 09:00', expression: '0 9 * * *' },
  { key: 'daily-18', label: '每天 18:00', expression: '0 18 * * *' },
  { key: 'weekday-9', label: '工作日 09:00', expression: '0 9 * * 1-5' },
  { key: 'weekly-mon', label: '每周一 09:00', expression: '0 9 * * 1' }
]
