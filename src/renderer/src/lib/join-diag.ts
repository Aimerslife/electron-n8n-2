/**
 * join 诊断行格式化（共用）。
 *
 * 卡片配置抽屉（bind.steps 试跑）与数据源页（view 预览回传 joinDiags）
 * 都要把 JoinDiag[] 渲染成「标题 + 详情 + 告警色调」的行，格式化逻辑同源。
 */
import type { JoinDiag } from '@shared/types'

export interface JoinDiagRow {
  label: string
  detail: string
  tone: 'neutral' | 'warning' | 'danger'
}

type TFn = (key: string, params?: Record<string, unknown>) => string

/** 连接类型 → i18n 标签（复用 board.ppJoin* 的 key 约定） */
function joinTypeLabel(type: JoinDiag['type'], t: TFn): string {
  const key = `board.ppJoin${type[0]!.toUpperCase()}${type.slice(1)}`
  return t(key)
}

/** 串一行诊断：左/右行数、匹配率、未匹配数、右键重复（重复即可能一对多放大） */
export function joinDiagRows(diags: JoinDiag[], t: TFn): JoinDiagRow[] {
  return diags.map((d) => {
    const typeLabel = joinTypeLabel(d.type, t)
    const rate = d.leftRows > 0 ? `${Math.round((d.matchedLeft / d.leftRows) * 100)}%` : '—'
    const innerHole = d.unmatchedLeft > 0 && d.type === 'inner'
    return {
      label: t('board.ppJoinDiagTitle', { type: typeLabel }),
      detail: t('board.ppJoinDiagDetail', {
        left: d.leftRows,
        right: d.rightRows,
        rate,
        unmatchedLeft: d.unmatchedLeft,
        unmatchedRight: d.unmatchedRight,
        dup: d.duplicateRightKeys
      }),
      tone: innerHole ? 'danger' : d.duplicateRightKeys > 0 ? 'warning' : 'neutral'
    }
  })
}
