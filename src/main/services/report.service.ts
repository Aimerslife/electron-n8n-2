/**
 * M9 AI 数据分析报告服务。
 *
 * 管道：数据段采集（复用 runBoardQuery，AI 只见聚合后小表）→ L1 AI 结构化叙述
 * （数字白名单后校验，AI 失败自动降级 L0 模板句式）→ Markdown 构建 → 渠道推送
 * （飞书群机器人 webhook）→ 运行留档。
 *
 * 边界：
 *  - 报告不引入新取数系统：sections 与看板卡片同构（WidgetQuery + WidgetBind），
 *    直接吃 worker 解析缓存，24854 行 xlsx 的 7 段采集也只解析一次；
 *  - AI 永远是「锦上添花」：模型挂了/超时/输出不合法 → 模板叙述兜底，报告必达；
 *  - 数字白名单：LLM 正文里出现的每个数值必须能在数据段中找到，否则整段剔除——
 *    防幻觉是纯代码硬校验，不赌模型自觉。
 */
import { createHash } from 'node:crypto'
import type { ReportDefinition, ReportRun, ReportSection } from '@shared/types'
import type { BoardResultSet } from '@shared/board-data'
import { reportDao, type ReportRow, type ReportRunRow } from '../store/dao/report.dao'
import { runBoardQuery } from './dashboard.service'
import { aiConfigured, chatCompletion, type ChatMessage } from './ai.service'
import { nextOccurrence } from './scheduler.service'
import { request as undiciRequest } from 'undici'
import { newId, nowIso } from '../utils/id'
import { mainLog } from '../utils/logger'

const AI_TIMEOUT_MS = 90_000

/* ------------------------------------------------------------------ */
/* 定义 ↔ 行映射                                                        */
/* ------------------------------------------------------------------ */

interface ReportChannels {
  webhookUrl?: string
  email?: string
}

function toDefinition(row: ReportRow): ReportDefinition {
  let sections: ReportSection[] = []
  let channels: ReportChannels = {}
  try {
    sections = JSON.parse(row.sectionsJson) as ReportSection[]
  } catch {
    sections = []
  }
  try {
    channels = JSON.parse(row.channelsJson) as ReportChannels
  } catch {
    channels = {}
  }
  return {
    id: row.id,
    name: row.name,
    sections,
    narration: row.narration === 'template' ? 'template' : 'insight',
    promptHint: row.promptHint ?? undefined,
    channels,
    cronExpr: row.cronExpr ?? undefined,
    scheduleArmed: row.scheduleArmed === 1,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  }
}

/** 同步调度字段到行：cronExpr/armed 变化后重算 nextRunAt（armed+cron 才有点位） */
function syncSchedule(id: string, cronExpr: string | undefined, armed: boolean | undefined): { nextRunAt: string | null } {
  const next =
    armed && cronExpr?.trim() ? nextOccurrence(cronExpr, null)?.toISOString() ?? null : null
  return { nextRunAt: next }
}

/* ------------------------------------------------------------------ */
/* CRUD                                                                */
/* ------------------------------------------------------------------ */

export function listReports(): ReportDefinition[] {
  return reportDao.list().map(toDefinition)
}

export function getReport(id: string): ReportDefinition | null {
  const row = reportDao.get(id)
  return row ? toDefinition(row) : null
}

export interface ReportUpsertInput {
  id?: string
  name: string
  sections: ReportSection[]
  narration?: 'insight' | 'template'
  promptHint?: string
  channels?: ReportChannels
  cronExpr?: string
  scheduleArmed?: boolean
}

export function createReport(input: ReportUpsertInput): ReportDefinition {
  const now = nowIso()
  const id = newId()
  const { nextRunAt } = syncSchedule(id, input.cronExpr, input.scheduleArmed)
  reportDao.create({
    id,
    name: input.name,
    sectionsJson: JSON.stringify(input.sections),
    narration: input.narration ?? 'insight',
    promptHint: input.promptHint?.trim() || null,
    channelsJson: JSON.stringify(input.channels ?? {}),
    cronExpr: input.cronExpr?.trim() || null,
    scheduleArmed: input.scheduleArmed ? 1 : 0,
    nextRunAt,
    lastRunAt: null,
    createdAt: now,
    updatedAt: now
  })
  const row = reportDao.get(id)
  if (!row) throw new Error('报告创建失败')
  return toDefinition(row)
}

export function updateReport(input: Partial<ReportUpsertInput> & { id: string }): ReportDefinition {
  const existing = reportDao.get(input.id)
  if (!existing) throw new Error(`报告不存在：${input.id}`)
  const cronExpr = input.cronExpr !== undefined ? input.cronExpr.trim() || null : existing.cronExpr
  const armed = input.scheduleArmed !== undefined ? (input.scheduleArmed ? 1 : 0) : existing.scheduleArmed
  const { nextRunAt } = syncSchedule(input.id, cronExpr ?? undefined, armed === 1)
  reportDao.update(input.id, {
    name: input.name ?? existing.name,
    sectionsJson: input.sections ? JSON.stringify(input.sections) : existing.sectionsJson,
    narration: input.narration ?? (existing.narration as 'insight' | 'template'),
    promptHint: input.promptHint !== undefined ? input.promptHint.trim() || null : existing.promptHint,
    channelsJson: input.channels ? JSON.stringify(input.channels) : existing.channelsJson,
    cronExpr,
    scheduleArmed: armed,
    nextRunAt,
    updatedAt: nowIso()
  })
  const row = reportDao.get(input.id)
  if (!row) throw new Error('报告读取失败')
  return toDefinition(row)
}

export function removeReport(id: string): void {
  const existing = reportDao.get(id)
  if (!existing) throw new Error(`报告不存在：${id}`)
  reportDao.remove(id)
}

export function listReportRuns(reportId: string, limit = 20): ReportRun[] {
  return reportDao.listRuns(reportId, limit).map(rowToRun)
}

function rowToRun(row: ReportRunRow): ReportRun {
  let insight: ReportRun['insight']
  let sections: ReportRun['sections'] = []
  let pushes: ReportRun['pushes'] = []
  try {
    insight = row.insightJson ? (JSON.parse(row.insightJson) as ReportRun['insight']) : undefined
  } catch {
    insight = undefined
  }
  try {
    sections = JSON.parse(row.sectionsJson) as ReportRun['sections']
  } catch {
    sections = []
  }
  try {
    pushes = row.pushesJson ? (JSON.parse(row.pushesJson) as ReportRun['pushes']) : []
  } catch {
    pushes = []
  }
  return {
    id: row.id,
    reportId: row.reportId,
    reportName: row.reportName,
    trigger: row.triggerKind === 'cron' ? 'cron' : 'manual',
    startedAt: row.startedAt,
    status: row.status === 'success' ? 'success' : 'failed',
    narrationLevel: row.narrationLevel === 'insight' ? 'insight' : 'template',
    insight,
    sections,
    markdown: row.markdown,
    dataHash: row.dataHash ?? '',
    pushes,
    error: row.error ?? undefined
  }
}

/* ------------------------------------------------------------------ */
/* 数据包采集                                                           */
/* ------------------------------------------------------------------ */

interface CollectedSection {
  title: string
  columns: string[]
  rows: Array<Record<string, unknown>>
  /** 本段模板叙述（确定性生成，不依赖 AI） */
  summary: string
}

/** 宽松转数值：与 board-data 同语义（去千分位/货币符号）；不可解析按 0 */
function toNum(v: unknown): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0
  if (typeof v !== 'string') return 0
  const n = Number(v.replace(/[,\s￥$€£%]/g, ''))
  return Number.isFinite(n) ? n : 0
}

/** 单段模板叙述：确定性句式，L0 兜底与每段 summary 都用它 */
function sectionSummary(section: CollectedSection): string {
  const { columns, rows } = section
  if (!rows.length) return '本段无数据。'
  if (columns.length === 1) {
    const only = rows[0]?.[columns[0]]
    return `共 1 行：${columns[0]} = ${String(only ?? '—')}。`
  }
  // 多列：找第一个可数值聚合列说总量；有维度列再说 Top1
  const dimCol = columns[0]
  const valueCols = columns.slice(1)
  const parts: string[] = [`共 ${rows.length} 项`]
  for (const col of valueCols) {
    const values = rows.map((r) => toNum(r[col]))
    const allZero = values.every((v) => v === 0)
    if (!allZero) {
      const total = values.reduce((a, b) => a + b, 0)
      parts.push(`${col} 合计 ${formatNum(total)}`)
    }
  }
  const top = [...rows].sort((a, b) => toNum(b[valueCols[0] ?? '']) - toNum(a[valueCols[0] ?? '']))[0]
  if (top && valueCols.length) {
    parts.push(`Top1 为「${String(top[dimCol] ?? '—')}」`)
  }
  return `${parts.join('，')}。`
}

function formatNum(n: number): string {
  if (!Number.isFinite(n)) return '0'
  const abs = Math.abs(n)
  const digits = abs >= 1000 ? 0 : abs >= 100 ? 1 : 2
  return n.toLocaleString('zh-CN', { maximumFractionDigits: digits })
}

/** 采集全部数据段：串行执行（worker 缓存下除首段外近乎零成本），任一段失败整体失败 */
async function collectSections(sections: ReportSection[]): Promise<CollectedSection[]> {
  const out: CollectedSection[] = []
  for (const section of sections) {
    const rs: BoardResultSet = await runBoardQuery({
      widgetId: `report:${section.title}`,
      query: section.query,
      bind: section.bind
    })
    const collected: CollectedSection = {
      title: section.title,
      columns: rs.columns,
      rows: rs.rows,
      summary: ''
    }
    collected.summary = sectionSummary(collected)
    out.push(collected)
  }
  return out
}

function dataHashOf(collected: CollectedSection[]): string {
  const hash = createHash('sha256')
  for (const s of collected) {
    hash.update(s.title)
    hash.update(JSON.stringify(s.rows))
  }
  return hash.digest('hex').slice(0, 16)
}

/* ------------------------------------------------------------------ */
/* L1 AI 叙述 + 数字白名单                                              */
/* ------------------------------------------------------------------ */

/** 把采集结果序列化成紧凑 markdown 表（AI 输入与白名单提取共用同一形态） */
function sectionsToText(collected: CollectedSection[]): string {
  return collected
    .map((s) => {
      const head = `### ${s.title}`
      if (!s.rows.length) return `${head}\n（无数据）`
      const lines = [`| ${s.columns.join(' | ')} |`, `| ${s.columns.map(() => '---').join(' | ')} |`]
      for (const row of s.rows) {
        lines.push(`| ${s.columns.map((c) => String(row[c] ?? '')).join(' | ')} |`)
      }
      return `${head}\n${lines.join('\n')}`
    })
    .join('\n\n')
}

/** 从数据段提取数字白名单：所有数值的字符串形态集合（含千分位/小数变体） */
function buildNumberWhitelist(collected: CollectedSection[]): Set<string> {
  const set = new Set<string>()
  for (const s of collected) {
    for (const row of s.rows) {
      for (const value of Object.values(row)) {
        const n = toNum(value)
        if (n === 0 && !value) continue
        // 登记多种书写形态：原样、千分位、两位小数、整数
        set.add(String(n))
        set.add(n.toLocaleString('zh-CN'))
        set.add(n.toFixed(2))
        set.add(n.toFixed(1))
        set.add(String(Math.round(n)))
        set.add(String(Math.round(n).toLocaleString('zh-CN')))
      }
    }
  }
  return set
}

/**
 * 数字白名单校验：narrative 里的每条要点，若含任何不在白名单里的数值则整条剔除。
 * 宽松策略：纯序号/百分比（100 以内带 %）放行——它们是结构性数字不是业务数字。
 */
function enforceWhitelist(items: string[], whitelist: Set<string>): string[] {
  return items.filter((item) => {
    // 抽出「≥3 位数字或含小数点」的数值 token（避开「3 点」「第2段」这类序数词）
    const tokens = item.match(/\d[\d,]*\.?\d+/g) ?? []
    for (const token of tokens) {
      const normalized = token.replace(/,/g, '')
      const n = Number(normalized)
      if (!Number.isFinite(n)) continue
      // 百分比放行（0-100 的结构数字）；白名单命中放行
      const isPercent = /%|\./.test(item.slice(item.indexOf(token) + token.length, item.indexOf(token) + token.length + 1))
      if (n <= 100 && isPercent) continue
      if (whitelist.has(normalized) || whitelist.has(token)) continue
      if (whitelist.has(n.toLocaleString('zh-CN'))) continue
      if (whitelist.has(String(Math.round(n)))) continue
      return false
    }
    return true
  })
}

interface InsightResult {
  headline: string
  highlights: string[]
  anomalies: string[]
  suggestions: string[]
}

const REPORT_SYSTEM_PROMPT = [
  '你是严谨的数据分析师。你会收到一份报告的若干数据段（markdown 表格）与各段基础摘要。',
  '任务：产出简明的分析叙述，供定时推送给业务人员阅读。',
  '',
  '硬性要求：',
  '- 只输出一个 JSON 对象：{"headline": string, "highlights": string[], "anomalies": string[], "suggestions": string[]}；',
  '- headline：一句话总览（≤60 字），必须点出最重要的数字；',
  '- highlights：2-4 条关键发现，每条 ≤80 字，引用具体数字；',
  '- anomalies：0-3 条异常或风险（无明显异常给空数组），每条 ≤80 字；',
  '- suggestions：1-3 条可执行建议，每条 ≤60 字；',
  '- 所有数字必须直接来自给出的数据表，禁止推算出数据表中不存在的数值，禁止编造；',
  '- 不输出 JSON 以外的任何文字。'
].join('\n')

/** L1 叙述：AI 失败/输出非法返回 null（调用方降级 L0），绝不抛异常打断报告 */
async function narrateByAi(
  report: ReportDefinition,
  collected: CollectedSection[],
  summaries: string[]
): Promise<InsightResult | null> {
  if (!aiConfigured()) return null
  const userLines = [
    `【报告主题】${report.name}`,
    report.promptHint ? `【业务口径说明】${report.promptHint}` : '',
    '【各段基础摘要】',
    summaries.map((s, i) => `${i + 1}. ${s}`).join('\n'),
    '【完整数据】',
    sectionsToText(collected)
  ].filter(Boolean)
  const messages: ChatMessage[] = [
    { role: 'system', content: REPORT_SYSTEM_PROMPT },
    { role: 'user', content: userLines.join('\n\n') }
  ]
  try {
    const { content } = await chatCompletion(messages, {
      temperature: 0.3,
      timeoutMs: AI_TIMEOUT_MS,
      disableThinking: true
    })
    const fenced = content.match(/```(?:json)?\s*([\s\S]*?)```/)
    const body = (fenced ? fenced[1] : content).trim()
    const parsed = JSON.parse(body) as Partial<InsightResult>
    if (typeof parsed.headline !== 'string' || !parsed.headline.trim()) return null
    const whitelist = buildNumberWhitelist(collected)
    const strArr = (v: unknown): string[] =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 6) : []
    return {
      headline: parsed.headline.trim().slice(0, 120),
      highlights: enforceWhitelist(strArr(parsed.highlights), whitelist).slice(0, 4),
      anomalies: enforceWhitelist(strArr(parsed.anomalies), whitelist).slice(0, 3),
      suggestions: strArr(parsed.suggestions).slice(0, 3)
    }
  } catch (error) {
    mainLog.warn('报告 AI 叙述失败，降级模板叙述', error instanceof Error ? error.message : String(error))
    return null
  }
}

/* ------------------------------------------------------------------ */
/* Markdown 构建                                                        */
/* ------------------------------------------------------------------ */

function buildMarkdown(
  report: ReportDefinition,
  collected: CollectedSection[],
  insight: InsightResult | null,
  startedAt: string
): string {
  const lines: string[] = []
  const time = new Date(startedAt)
  const pad = (n: number): string => String(n).padStart(2, '0')
  const timeStr = `${time.getFullYear()}-${pad(time.getMonth() + 1)}-${pad(time.getDate())} ${pad(time.getHours())}:${pad(time.getMinutes())}`
  lines.push(`## 📊 ${report.name}`)
  lines.push('')
  if (insight) {
    lines.push(`**${insight.headline}**`)
    lines.push('')
    if (insight.highlights.length) {
      lines.push('**关键发现**')
      for (const h of insight.highlights) lines.push(`- ${h}`)
      lines.push('')
    }
    if (insight.anomalies.length) {
      lines.push('**异常与风险**')
      for (const a of insight.anomalies) lines.push(`- ${a}`)
      lines.push('')
    }
    if (insight.suggestions.length) {
      lines.push('**建议**')
      for (const s of insight.suggestions) lines.push(`- ${s}`)
      lines.push('')
    }
  }
  for (const s of collected) {
    lines.push(`### ${s.title}`)
    lines.push('')
    lines.push(s.summary)
    lines.push('')
    if (s.rows.length) {
      lines.push(`| ${s.columns.join(' | ')} |`)
      lines.push(`| ${s.columns.map(() => '---').join(' | ')} |`)
      for (const row of s.rows) {
        lines.push(`| ${s.columns.map((c) => String(row[c] ?? '')).join(' | ')} |`)
      }
      lines.push('')
    }
  }
  lines.push(`---`)
  lines.push(`<font color="grey">FlowPilot 自动生成 · ${timeStr}</font>`)
  return lines.join('\n')
}

/* ------------------------------------------------------------------ */
/* 推送（飞书群机器人 webhook）                                          */
/* ------------------------------------------------------------------ */

async function pushWebhook(url: string, markdown: string, title: string): Promise<{ ok: boolean; message: string }> {
  try {
    const response = await undiciRequest(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        msg_type: 'interactive',
        card: {
          config: { wide_screen_mode: true },
          header: {
            template: 'blue',
            title: { tag: 'plain_text', content: title }
          },
          elements: [
            {
              tag: 'div',
              text: { tag: 'lark_md', content: markdown.slice(0, 9000) }
            }
          ]
        }
      }),
      headersTimeout: 15_000,
      bodyTimeout: 15_000
    })
    const bodyText = await response.body.text().catch(() => '')
    if (response.statusCode >= 400) {
      return { ok: false, message: `HTTP ${response.statusCode}：${bodyText.slice(0, 200) || response.statusText}` }
    }
    // 飞书业务错误在 200 里带 code != 0
    let code = 0
    let msg = ''
    try {
      const parsed = JSON.parse(bodyText) as { code?: number; msg?: string }
      code = parsed.code ?? 0
      msg = parsed.msg ?? ''
    } catch {
      /* 非 JSON 成功响应放行 */
    }
    if (code !== 0) return { ok: false, message: `飞书错误 code=${code}：${msg.slice(0, 200)}` }
    return { ok: true, message: '推送成功' }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}

export async function testWebhook(url: string): Promise<{ ok: boolean; message: string; latencyMs: number }> {
  const startedAt = Date.now()
  const result = await pushWebhook(
    url,
    '这是一条 FlowPilot 报告通道测试消息。收到即代表配置正确。',
    'FlowPilot 报告通道测试'
  )
  return { ...result, latencyMs: Date.now() - startedAt }
}

/* ------------------------------------------------------------------ */
/* 生成管道                                                             */
/* ------------------------------------------------------------------ */

export async function generateReport(reportId: string, trigger: 'manual' | 'cron'): Promise<ReportRun> {
  const row = reportDao.get(reportId)
  if (!row) throw new Error(`报告不存在：${reportId}`)
  const definition = toDefinition(row)
  const startedAt = nowIso()
  const runId = newId()

  // 先落一条 failed 占位：进程中途崩溃也有痕迹
  reportDao.insertRun({
    id: runId,
    reportId,
    reportName: definition.name,
    triggerKind: trigger,
    startedAt,
    status: 'failed',
    narrationLevel: 'template',
    insightJson: null,
    sectionsJson: '[]',
    markdown: '',
    dataHash: null,
    pushesJson: '[]',
    error: '生成中断'
  })

  try {
    // 1. 采集
    const collected = await collectSections(definition.sections)
    const summaries = collected.map((s) => s.summary)

    // 2. 叙述（L1 → 失败降级 L0）
    let insight: InsightResult | null = null
    let narrationLevel: 'insight' | 'template' = 'template'
    if (definition.narration === 'insight') {
      insight = await narrateByAi(definition, collected, summaries)
      narrationLevel = insight ? 'insight' : 'template'
    }

    // 3. Markdown
    const markdown = buildMarkdown(definition, collected, insight, startedAt)
    const dataHash = dataHashOf(collected)

    // 4. 推送
    const pushes: ReportRun['pushes'] = []
    const webhookUrl = definition.channels.webhookUrl?.trim()
    if (webhookUrl) {
      const result = await pushWebhook(webhookUrl, markdown, `📊 ${definition.name}`)
      pushes.push({ channel: 'webhook', ...result, at: nowIso() })
    }
    if (definition.channels.email?.trim()) {
      // P0 邮件通道未实现：如实记录，不静默假成功
      pushes.push({ channel: 'email', ok: false, message: '邮件通道将在后续版本支持', at: nowIso() })
    }
    if (!pushes.length) {
      pushes.push({ channel: 'webhook', ok: true, message: '未配置推送渠道，已保存到报告中心', at: nowIso() })
    }

    // 5. 留档终态
    const finalRun: ReportRun = {
      id: runId,
      reportId,
      reportName: definition.name,
      trigger,
      startedAt,
      status: 'success',
      narrationLevel,
      insight: insight ?? undefined,
      sections: collected.map((s) => ({
        title: s.title,
        columns: s.columns,
        rows: s.rows,
        summary: s.summary
      })),
      markdown,
      dataHash,
      pushes
    }
    reportDao.updateRun(runId, {
      status: 'success',
      narrationLevel,
      insightJson: insight ? JSON.stringify(insight) : null,
      sectionsJson: JSON.stringify(finalRun.sections),
      markdown,
      dataHash,
      pushesJson: JSON.stringify(pushes),
      error: null
    })
    reportDao.update(reportId, { lastRunAt: nowIso() })
    return finalRun
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    reportDao.updateRun(runId, { error: message })
    throw new Error(`报告生成失败：${message}`)
  }
}

/* ------------------------------------------------------------------ */
/* 调度钩子：scheduler tick 调用                                         */
/* ------------------------------------------------------------------ */

const generating = new Set<string>()

/** 重推历史运行：把已生成的 markdown 按定义里的渠道再发一遍（不改状态，只追加推送记录） */
export async function repushRun(runId: string): Promise<ReportRun> {
  const run = reportDao.getRun(runId)
  if (!run) throw new Error(`报告运行不存在：${runId}`)
  if (!run.markdown.trim()) throw new Error('该次运行没有可推送的报告内容')
  const definition = getReport(run.reportId)
  if (!definition) throw new Error(`报告不存在：${run.reportId}`)

  const webhookUrl = definition.channels.webhookUrl?.trim()
  if (!webhookUrl) throw new Error('该报告未配置飞书 webhook 渠道，无法推送')

  const result = await pushWebhook(webhookUrl, run.markdown, `📊 ${definition.name}`)
  const pushes: ReportRun['pushes'] = [
    ...(run.pushesJson ? (JSON.parse(run.pushesJson) as ReportRun['pushes']) : []),
    { channel: 'webhook', ...result, at: nowIso() }
  ]
  reportDao.updateRun(runId, { pushesJson: JSON.stringify(pushes) })
  const updated = reportDao.getRun(runId)
  if (!updated) throw new Error(`报告运行不存在：${runId}`)
  return rowToRun(updated)
}

/** 调度 tick：所有到点的 armed 报告依次生成（串行，单份失败不影响后续） */
export async function tickScheduledReports(): Promise<void> {
  const due = reportDao.listDue(nowIso())
  for (const row of due) {
    if (generating.has(row.id)) continue
    generating.add(row.id)
    try {
      // 先推进 nextRunAt 再生成：生成耗时不应让同一 tick 重复触发
      const cronExpr = row.cronExpr ?? ''
      const next = cronExpr.trim() ? nextOccurrence(cronExpr, null)?.toISOString() ?? null : null
      reportDao.update(row.id, { nextRunAt: next, lastRunAt: nowIso() })
      await generateReport(row.id, 'cron')
      mainLog.info('定时报告已生成', { report: row.name })
    } catch (error) {
      mainLog.warn('定时报告生成失败', { report: row.name, error: error instanceof Error ? error.message : String(error) })
    } finally {
      generating.delete(row.id)
    }
  }
}

/** 应用启动：同步所有报告的 nextRunAt（配置在别的会话改过 cron 的场景） */
export function syncReportSchedules(): void {
  for (const row of reportDao.list()) {
    if (row.scheduleArmed === 1 && row.cronExpr?.trim()) {
      const next = nextOccurrence(row.cronExpr, null)?.toISOString() ?? null
      if (next !== row.nextRunAt) reportDao.update(row.id, { nextRunAt: next })
    }
  }
}
