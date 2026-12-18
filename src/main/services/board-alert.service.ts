/**
 * M8 看板数据告警服务：规则随看板 layout 落库，scheduler tick 周期评估。
 *
 * 每条规则绑定一张数据卡（取其 query/bind 聚合出单值），越限（>max / <min）时：
 *  - 桌面 toast（始终弹，点击聚焦主窗口）；
 *  - 飞书群机器人 webhook（规则里配了才发，复用 report.service 的推送器，红 header）。
 *
 * 防抖：规则进入越限态只推一次，恢复（回区间）后重新武装 —— 与 Grafana 的
 * alert pending→firing→resolved 节奏一致，避免每个 tick 重复轰炸。
 * 卡片被删/取数失败：跳过本轮（取数失败不清除越限态，恢复后如仍越限按已推送处理）。
 */
import type { BoardAlert, BoardWidget } from '@shared/types'
import { kpiValueOf } from '@shared/board-data'
import { dashboardDao } from '../store/dao/dashboard.dao'
import { runBoardQuery } from './dashboard.service'
import { pushWebhook } from './reportdoc.service'
import { sendCardToTargets } from './feishu-app.service'
import { notifyBoardAlert } from './run-notify'
import { mainLog } from '../utils/logger'

/** 最小评估间隔（规则 intervalSec 下限，防止 tick 节拍内被高频规则打爆） */
const CHECK_GAP_MS = 60_000

interface RuleState {
  /** 上次评估时刻（epoch ms；0 = 从未） */
  lastCheckAt: number
  /** 当前是否处于越限态（true = 已推送过，恢复前不再推） */
  breaching: boolean
}

const states = new Map<string, RuleState>()

function stateOf(ruleId: string): RuleState {
  let s = states.get(ruleId)
  if (!s) {
    s = { lastCheckAt: 0, breaching: false }
    states.set(ruleId, s)
  }
  return s
}

/** 展开所有看板的全部启用规则，附带卡片与规则信息 */
function collectRules(): Array<{ alert: BoardAlert; widget: BoardWidget; boardId: string; boardName: string }> {
  const out: Array<{ alert: BoardAlert; widget: BoardWidget; boardId: string; boardName: string }> = []
  for (const board of dashboardDao.list()) {
    let layout: { widgets?: BoardWidget[]; alerts?: BoardAlert[] } = {}
    try {
      layout = JSON.parse(board.layoutJson) as typeof layout
    } catch {
      continue
    }
    if (!layout.alerts?.length || !layout.widgets?.length) continue
    for (const alert of layout.alerts) {
      if (alert.enabled === false) continue
      const widget = layout.widgets.find((w) => w.id === alert.widgetId)
      if (!widget) continue
      out.push({ alert, widget, boardId: board.id, boardName: board.name })
    }
  }
  return out
}

/** 单规则评估：到点取数 → 比较 → 状态迁移与推送 */
async function checkRule(entry: { alert: BoardAlert; widget: BoardWidget; boardId: string; boardName: string }): Promise<void> {
  const { alert, widget, boardName } = entry
  const state = stateOf(alert.id)
  const interval = Math.max(CHECK_GAP_MS, (alert.intervalSec ?? 300) * 1000)
  const now = Date.now()
  if (now - state.lastCheckAt < interval) return
  state.lastCheckAt = now

  let raw: number | null = null
  try {
    const result = await runBoardQuery({
      widgetId: widget.id,
      query: widget.query,
      bind: widget.bind
    })
    raw = kpiValueOf(result)
  } catch (error) {
    // 取数失败：跳过本轮，不清除既有越限态（避免抖动反复推/撤）
    mainLog.warn('告警取数失败', { alert: alert.name, error: error instanceof Error ? error.message : String(error) })
    return
  }
  if (raw === null || !Number.isFinite(raw)) return

  const overMax = alert.max !== undefined && raw > alert.max
  const underMin = alert.min !== undefined && raw < alert.min
  const breachingNow = overMax || underMin

  if (!breachingNow) {
    // 恢复：重新武装（下次越限可再推）
    if (state.breaching) {
      state.breaching = false
      mainLog.info('告警恢复', { alert: alert.name, value: raw })
    }
    return
  }
  if (state.breaching) return // 越限中：只推一次
  state.breaching = true

  const severity = overMax ? 'danger' : 'warn'
  const bound = overMax ? `上限 ${alert.max}` : `下限 ${alert.min}`
  const detail = `「${widget.title || alert.name}」当前值 ${Number.isInteger(raw) ? raw : raw.toFixed(2)}，${overMax ? '超过' : '低于'}${bound}（看板：${boardName}）`

  notifyBoardAlert({
    severity,
    title: alert.name,
    detail
  })

  const webhookUrl = alert.webhookUrl?.trim()
  if (webhookUrl) {
    void pushWebhook(
      webhookUrl,
      `${detail}\n\n> 规则：${alert.name} · 检查间隔 ${(alert.intervalSec ?? 300) / 60} 分钟`,
      `🔴 数据告警：${alert.name}`,
      'red'
    ).then((r) => {
      if (!r.ok) mainLog.warn('告警飞书推送失败', { alert: alert.name, error: r.message })
    })
  }
  // 飞书私聊逐人推送（与 webhook 并行；单人失败只记日志，不影响其它人）
  if (alert.targets?.length) {
    void sendCardToTargets(
      alert.targets,
      `🔴 数据告警：${alert.name}`,
      `${detail}\n\n> 规则：${alert.name} · 检查间隔 ${(alert.intervalSec ?? 300) / 60} 分钟`,
      'red'
    ).then((results) => {
      for (const r of results) {
        if (!r.ok) mainLog.warn('告警飞书私聊推送失败', { alert: alert.name, target: r.name, error: r.message })
      }
    })
  }
  mainLog.info('数据告警触发', { alert: alert.name, value: raw, severity })
}

/** scheduler tick 调用：全部规则快扫（各自按 intervalSec 排期，未到点的零成本跳过） */
export async function tickBoardAlerts(): Promise<void> {
  const rules = collectRules()
  for (const entry of rules) {
    await checkRule(entry)
  }
}

/**
 * 告警测试（配置弹窗「测试」按钮）：立即按规则取数评估一次并推送，不碰规则状态。
 * 返回人类可读结果：越限/正常/取数失败三类，附当前值与推送结果。
 */
export async function testBoardAlert(alert: BoardAlert, widget: BoardWidget, boardName: string): Promise<{ ok: boolean; message: string }> {
  let raw: number | null
  try {
    const result = await runBoardQuery({ widgetId: widget.id, query: widget.query, bind: widget.bind })
    raw = kpiValueOf(result)
  } catch (error) {
    return { ok: false, message: `取数失败：${error instanceof Error ? error.message : String(error)}` }
  }
  if (raw === null || !Number.isFinite(raw)) {
    return { ok: false, message: '取数成功但拿不到数值（检查卡片的维度/指标绑定）' }
  }
  const overMax = alert.max !== undefined && raw > alert.max
  const underMin = alert.min !== undefined && raw < alert.min
  const breaching = overMax || underMin
  const valueText = Number.isInteger(raw) ? String(raw) : raw.toFixed(2)

  if (!breaching) {
    return { ok: true, message: `当前值 ${valueText}，在阈值区间内（未触发推送）` }
  }

  const severity = overMax ? 'danger' : 'warn'
  const bound = overMax ? `上限 ${alert.max}` : `下限 ${alert.min}`
  const detail = `「${widget.title || alert.name}」当前值 ${valueText}，${overMax ? '超过' : '低于'}${bound}（看板：${boardName}）`
  notifyBoardAlert({ severity, title: alert.name, detail })

  const webhookUrl = alert.webhookUrl?.trim()
  const hasTargets = (alert.targets ?? []).some((t) => t.enabled !== false && t.openId.trim())
  if (webhookUrl || hasTargets) {
    const body = detail
    const title = `🔴 数据告警：${alert.name}`
    const parts: string[] = []
    if (webhookUrl) {
      const push = await pushWebhook(webhookUrl, body, title, 'red')
      parts.push(`群 webhook 推送${push.ok ? '成功' : `失败：${push.message}`}`)
    }
    if (hasTargets) {
      const results = await sendCardToTargets(alert.targets, title, body, 'red')
      const okCount = results.filter((r) => r.ok).length
      const failNames = results.filter((r) => !r.ok).map((r) => r.name)
      parts.push(
        okCount === results.length && failNames.length === 0
          ? `私聊推送成功（${okCount} 人）`
          : `私聊推送 ${okCount}/${results.length} 成功${failNames.length ? `（失败：${failNames.join('、')}）` : ''}`
      )
    }
    const allOk = parts.every((p) => !p.includes('失败'))
    return {
      ok: allOk,
      message: `已触发（当前值 ${valueText}，越${overMax ? '上' : '下'}限）；${parts.join('；')}`
    }
  }
  return { ok: true, message: `已触发（当前值 ${valueText}，越${overMax ? '上' : '下'}限），桌面提醒已弹出（未配推送渠道）` }
}
