/**
 * 切页返回的「新鲜度阈值」门：KeepAlive 页面每次 onActivated 都全量重拉
 * 四路 IPC 是快速切页顿挫感的主要来源，而页面数据已由事件订阅
 * （workflowChanged / run 事件）保持更新，全量重拉只是兜底。
 *
 * 返回一个 gate()：距上次放行不足 thresholdMs 时返回 false（跳过本次刷新），
 * 放行时记录时间。首次调用恒为 true（首次激活必须拉一次）。
 */
export function createFreshnessGate(thresholdMs = 3000): () => boolean {
  let lastPass = 0
  return () => {
    const now = Date.now()
    if (now - lastPass < thresholdMs) return false
    lastPass = now
    return true
  }
}
