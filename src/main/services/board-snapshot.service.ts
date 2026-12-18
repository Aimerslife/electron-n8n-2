/**
 * 看板定时快照推送：cron 到点把看板各数据卡当前值摘成一条飞书卡片消息。
 *
 * 规则随看板 layout.snapshot 落库（webhookUrl + cronExpr + enabled），scheduler tick
 * 驱动（与报告/告警同节拍）。到点判定在内存里做：按 cronExpr 算 nextOccurrence，
 * 推完立刻推进到下一次 —— 应用重启视为重新排期（错过的档不补推，与项目调度边界一致）。
 *
 * 推送内容走文本卡片（复用 report.service 的 pushWebhook，blue header）：飞书群机器人
 * webhook 发不了图片（image_key 上传需要应用凭证，自建机器人没有），数值摘要反而是
 * 手机上一眼能读完的形态。
 */
import type { BoardWidget, ReportPushTarget } from '@shared/types'
import { kpiValueOf } from '@shared/board-data'
import { dashboardDao } from '../store/dao/dashboard.dao'
import { runBoardQuery } from './dashboard.service'
import { pushWebhook } from './reportdoc.service'
import { sendCardToTargets } from './feishu-app.service'
import { nextOccurrence } from './scheduler.service'
import { mainLog } from '../utils/logger'

/** 有指标聚合语义的数据卡类型（与告警/问数口径一致） */
const DATA_TYPES = new Set(['kpi', 'chart', 'table', 'progress', 'kpiGrid'])

/** 快照单卡最多列出的行数（表格/图表卡取前几行示例） */
const ROWS_PER_CARD = 3

interface SnapshotEntry {
  boardId: string
  boardName: string
  /** 群 webhook（与私聊接收人可同时配置，至少一个存在才会被收集） */
  webhookUrl?: string
  /** 飞书私聊接收人 */
  targets?: ReportPushTarget[]
  cronExpr: string
  widgets: BoardWidget[]
}

function hasTargets(targets: ReportPushTarget[] | undefined): boolean {
  return (targets ?? []).some((t) => t.enabled !== false && t.openId.trim())
}

/** 展开所有启用快照推送的看板（webhook 或私聊接收人至少配一个） */
function collectSnapshotBoards(): SnapshotEntry[] {
  const out: SnapshotEntry[] = []
  for (const board of dashboardDao.list()) {
    let layout: {
      widgets?: BoardWidget[]
      snapshot?: { webhookUrl?: string; targets?: ReportPushTarget[]; cronExpr?: string; enabled?: boolean }
    } = {}
    try {
      layout = JSON.parse(board.layoutJson) as typeof layout
    } catch {
      continue
    }
    const snapshot = layout.snapshot
    if (!snapshot?.enabled || !snapshot.cronExpr?.trim()) continue
    if (!snapshot.webhookUrl?.trim() && !hasTargets(snapshot.targets)) continue
    const widgets = (layout.widgets ?? []).filter((w) => DATA_TYPES.has(w.type))
    out.push({
      boardId: board.id,
      boardName: board.name,
      webhookUrl: snapshot.webhookUrl?.trim() || undefined,
      targets: snapshot.targets,
      cronExpr: snapshot.cronExpr.trim(),
      widgets
    })
  }
  return out
}

/** 单卡当前值 → 一行摘要（KPI/进度取聚合值；图表/表格列前几行） */
async function cardLine(widget: BoardWidget): Promise<string> {
  const title = widget.title || widget.type
  try {
    const resultSet = await runBoardQuery({ widgetId: widget.id, query: widget.query, bind: widget.bind })
    if (!resultSet.rows.length) return `- ${title}：（无数据）`
    if (widget.type === 'kpi' || widget.type === 'progress') {
      const value = kpiValueOf(resultSet)
      if (value !== null) {
        const text = Number.isInteger(value) ? String(value) : value.toFixed(2)
        return `- ${title}：${text}`
      }
    }
    // 图表/表格卡：列前几行「维度=值」对（截断防长）
    const sample = resultSet.rows.slice(0, ROWS_PER_CARD).map((row) => {
      const pairs = Object.entries(row)
        .filter(([k]) => k !== '__index')
        .slice(0, 4)
        .map(([k, v]) => `${k}=${v}`)
      return pairs.join('，')
    })
    const suffix = resultSet.rows.length > ROWS_PER_CARD ? `…（共 ${resultSet.total} 行）` : ''
    return `- ${title}：${sample.join(' / ')}${suffix}`.slice(0, 240)
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    return `- ${title}：（取数失败：${msg}）`
  }
}

/** 快照 markdown：看板名 + 时间 + 逐卡摘要 */
async function buildSnapshotMarkdown(entry: SnapshotEntry): Promise<string> {
  const stamp = new Date().toLocaleString('zh-CN', { hour12: false })
  const header = `**${entry.boardName}** · ${stamp}`
  if (!entry.widgets.length) return `${header}\n\n（看板暂无数据卡）`
  const lines: string[] = []
  for (const widget of entry.widgets) {
    lines.push(await cardLine(widget))
  }
  return `${header}\n\n${lines.join('\n')}`
}

/* ---------------- 到点判定（内存态） ----------------
 * key 带上 cronExpr：改节奏自动换挡重新排期，无需手动清状态。 */

const nextAt = new Map<string, number>()

function scheduleKey(entry: SnapshotEntry): string {
  return `${entry.boardId}|${entry.cronExpr}`
}

async function pushSnapshot(entry: SnapshotEntry): Promise<void> {
  const markdown = await buildSnapshotMarkdown(entry)
  const title = `📊 看板快照：${entry.boardName}`
  let ok = true
  if (entry.webhookUrl) {
    const result = await pushWebhook(entry.webhookUrl, markdown, title, 'blue')
    if (!result.ok) {
      ok = false
      mainLog.warn('看板快照群推送失败', { board: entry.boardName, error: result.message })
    }
  }
  const results = await sendCardToTargets(entry.targets, title, markdown, 'blue')
  for (const r of results) {
    if (!r.ok) {
      ok = false
      mainLog.warn('看板快照私聊推送失败', { board: entry.boardName, target: r.name, error: r.message })
    }
  }
  if (ok) mainLog.info('看板快照已推送', { board: entry.boardName })
}

/** scheduler tick 调用：全部快照快扫（到点才真实取数推送，未到点零成本） */
export async function tickBoardSnapshots(): Promise<void> {
  for (const entry of collectSnapshotBoards()) {
    const key = scheduleKey(entry)
    if (!nextAt.has(key)) {
      const next = nextOccurrence(entry.cronExpr, null)
      // 表达式非法：记 0 永久跳过（用户改好 cron 会换新 key 重新排期）
      nextAt.set(key, next?.getTime() ?? 0)
    }
    const at = nextAt.get(key) ?? 0
    if (!at || Date.now() < at) continue
    try {
      await pushSnapshot(entry)
    } catch (error) {
      mainLog.warn('看板快照推送异常', { board: entry.boardName, error: error instanceof Error ? error.message : String(error) })
    }
    // 推完推进到下一档（从当前时刻起算，避免 15s tick 粒度导致的重复触发）
    const next = nextOccurrence(entry.cronExpr, null)
    nextAt.set(key, next?.getTime() ?? 0)
  }
}

/**
 * 快照测试（配置弹窗「立即推送」按钮）：按落库配置立即取数推一次，不碰排期状态。
 * 测试不要求开关已打开（先测通再启用更顺手），但至少要有群 webhook 或私聊接收人已保存落库。
 */
export async function testBoardSnapshot(boardId: string): Promise<{ ok: boolean; message: string }> {
  const row = dashboardDao.get(boardId)
  if (!row) return { ok: false, message: '看板不存在' }
  let layout: {
    name?: string
    widgets?: BoardWidget[]
    snapshot?: { webhookUrl?: string; targets?: ReportPushTarget[]; cronExpr?: string }
  } = {}
  try {
    layout = JSON.parse(row.layoutJson) as typeof layout
  } catch {
    return { ok: false, message: '看板配置损坏，无法推送' }
  }
  const webhookUrl = layout.snapshot?.webhookUrl?.trim()
  const targets = layout.snapshot?.targets
  if (!webhookUrl && !hasTargets(targets)) return { ok: false, message: '请先填写飞书 Webhook 或私聊接收人并保存看板' }
  const entry: SnapshotEntry = {
    boardId,
    boardName: row.name,
    webhookUrl: webhookUrl || undefined,
    targets,
    cronExpr: layout.snapshot?.cronExpr?.trim() ?? '',
    widgets: (layout.widgets ?? []).filter((w) => DATA_TYPES.has(w.type))
  }
  try {
    const markdown = await buildSnapshotMarkdown(entry)
    const title = `📊 看板快照：${entry.boardName}`
    const parts: string[] = []
    let allOk = true
    if (entry.webhookUrl) {
      const result = await pushWebhook(entry.webhookUrl, markdown, title, 'blue')
      allOk = allOk && result.ok
      parts.push(result.ok ? '群 webhook 成功' : `群 webhook 失败：${result.message}`)
    }
    if (hasTargets(entry.targets)) {
      const results = await sendCardToTargets(entry.targets, title, markdown, 'blue')
      const okCount = results.filter((r) => r.ok).length
      const failNames = results.filter((r) => !r.ok).map((r) => r.name)
      allOk = allOk && okCount === results.length
      parts.push(`私聊 ${okCount}/${results.length} 成功${failNames.length ? `（失败：${failNames.join('、')}）` : ''}`)
    }
    return allOk
      ? { ok: true, message: `已推送（${entry.widgets.length} 张数据卡）；${parts.join('；')}` }
      : { ok: false, message: `推送失败：${parts.join('；')}` }
  } catch (error) {
    return { ok: false, message: `推送失败：${error instanceof Error ? error.message : String(error)}` }
  }
}
