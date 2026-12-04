import type { WorkflowSummary } from '@shared/types'

/**
 * 工作流卡片栏排序（按最近活动正序：card.syncedAt 优先，无卡回退 updatedAt）。
 * workflow store 的 cards 与 ChatView 未关联项目分支共用同一口径
 * （此前两处各写一份 sort，2026-12-03 收敛）。
 */
export function sortSummariesByCardActivity(list: WorkflowSummary[]): WorkflowSummary[] {
  return [...list].sort((a, b) =>
    (a.card?.syncedAt ?? a.updatedAt).localeCompare(b.card?.syncedAt ?? b.updatedAt)
  )
}
