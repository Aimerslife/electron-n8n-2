/**
 * 看板问数：把看板全部数据卡的当前取数结果摘成紧凑文本，连同用户问题交给
 * AI（复用 ai.service 的非流式 chatCompletion），回答只依据给定数据。
 *
 * 与报告叙述（report.service narrateByAi）同一条 AI 链路，但不做数字白名单硬校验 ——
 * 问数是「人问 AI 答」的探索式交互，回答里允许出现对数据的推导描述；
 * 防幻觉靠系统提示词约束 + 数据全部随提示词给出（AI 看不到任何外部信息）。
 */
import type { BoardWidget } from '@shared/types'
import { aiConfigured, chatCompletion } from './ai.service'
import { getDashboard, runBoardQuery } from './dashboard.service'
import { mainLog } from '../utils/logger'

/** 有指标聚合语义的数据卡类型（与告警绑定口径一致） */
const DATA_TYPES = new Set(['kpi', 'chart', 'table', 'progress', 'kpiGrid'])

/** 单卡最多给 AI 的行数 / 单行长度 / 全部数据总量（防超长截断模型上下文） */
const ROWS_PER_CARD = 15
const ROW_CHAR_LIMIT = 160
const PAYLOAD_CHAR_LIMIT = 15_000

const SYSTEM_PROMPT = `你是数据分析助手。用户会给你一张数据看板里若干数据卡的当前结果（表格文本）和一个问题。
规则：
1. 只依据给出的数据回答，绝不编造或臆测任何数字；
2. 数据不足以回答时直接说明缺什么，不要硬答；
3. 引用数字时保持原样（不要自己重新计算，除非是明确的求和/平均且列出了依据）；
4. 回答用简体中文，简洁直接，可用 markdown 表格/列表组织。`

/** 单卡结果 → 紧凑表格文本（列名 + 前 N 行） */
function cardDigest(widget: BoardWidget, rows: Array<Record<string, unknown>>, total: number): string {
  const title = widget.title || widget.type
  if (!rows.length) return `### ${title}\n（无数据）`
  const columns = Object.keys(rows[0]).filter((k) => k !== '__index')
  const lines: string[] = [`### ${title}（共 ${total} 行）`, columns.join(' | ')]
  for (const row of rows.slice(0, ROWS_PER_CARD)) {
    const cells = columns.map((c) => String(row[c] ?? ''))
    let line = cells.join(' | ')
    if (line.length > ROW_CHAR_LIMIT) line = `${line.slice(0, ROW_CHAR_LIMIT)}…`
    lines.push(line)
  }
  if (rows.length > ROWS_PER_CARD) lines.push(`（还有 ${rows.length - ROWS_PER_CARD} 行未列出）`)
  return lines.join('\n')
}

/** 看板问数入口：取数 → 组装 → AI 回答 */
export async function askBoard(boardId: string, question: string): Promise<{ answer: string; usedCards: number }> {
  if (!aiConfigured()) {
    throw new Error('未配置 AI 服务（设置 → AI 服务里填好接口地址、模型与密钥后重试）')
  }
  const board = getDashboard(boardId)
  if (!board) throw new Error(`看板不存在：${boardId}`)
  const dataCards = board.layout.widgets.filter((w) => DATA_TYPES.has(w.type))
  if (!dataCards.length) throw new Error('看板里还没有数据卡（问数需要至少一张 KPI/图表/表格/进度/指标网格卡）')

  const parts: string[] = [`# 看板「${board.name}」当前数据`]
  let used = 0
  for (const widget of dataCards) {
    try {
      const resultSet = await runBoardQuery({ widgetId: widget.id, query: widget.query, bind: widget.bind })
      parts.push(cardDigest(widget, resultSet.rows, resultSet.total))
      used += 1
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      parts.push(`### ${widget.title || widget.type}\n（取数失败：${msg}）`)
    }
    // 总量护栏：超限截断（后续卡直接跳过，保证前面的卡数据完整）
    if (parts.join('\n').length > PAYLOAD_CHAR_LIMIT) break
  }

  const result = await chatCompletion(
    [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: `${parts.join('\n\n')}\n\n# 用户问题\n${question}` }
    ],
    { disableThinking: true }
  )
  const answer = result.content?.trim()
  if (!answer) throw new Error('AI 返回了空回答（请检查模型配置或稍后重试）')
  mainLog.info('看板问数', { boardId, question: question.slice(0, 100), usedCards: used })
  return { answer, usedCards: used }
}
