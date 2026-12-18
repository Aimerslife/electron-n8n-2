/**
 * 结构化数据叙事报告（ReportDoc）服务：M9 报告能力已并入。
 *
 * 管道：块级取数（复用 runBoardQuery，AI 只见聚合后小表）→ AI 结论
 * （数字白名单后校验，AI 失败自动降级模板句式）→ Markdown 构建 → 飞书推送
 * → 推送留档；调度由 scheduler tick 驱动（cron + armed + nextRunAt）。
 *
 * 边界：
 *  - 不引入新取数系统：块绑定与看板卡片同构（WidgetQuery + WidgetBind）；
 *  - AI 永远是「锦上添花」：模型挂了/超时/输出不合法 → 模板叙述兜底，报告必达；
 *  - 数字白名单：LLM 正文里出现的每个数值必须能在数据块中找到，否则整条剔除——
 *    防幻觉是纯代码硬校验，不赌模型自觉。
 */
import { createHash } from 'node:crypto'
import { request as undiciRequest } from 'undici'
import { z } from 'zod'
import type {
  ReportBlock,
  ReportDoc,
  ReportDocRun,
  ReportDocSummary,
  ReportPushTarget,
  SectionDoc,
  WidgetBind,
  WidgetQuery
} from '@shared/types'
import type { BoardResultSet } from '@shared/board-data'
import type { ReportDocRow, ReportDocRunRow } from '../store/dao/reportdoc.dao'
import { reportDocDao } from '../store/dao/reportdoc.dao'
import { getDb } from '../store/db'
import { runBoardQuery } from './dashboard.service'
import { aiConfigured, chatCompletion, type ChatMessage } from './ai.service'
import { buildFeishuCard, feishuAppConfigured, sendCardToTargets, sendMediaToTargets, type FeishuOutboundMedia } from './feishu-app.service'
import { inlineEcharts, renderReportHtml, renderReportImage, renderReportPdf } from './report-render.service'
import { nextOccurrence } from './scheduler.service'
import { columnDigest, profileColumns, type ColumnProfile } from './board-generate.service'
import { getDataSource, previewDataSource } from './datasource.service'
import { newId, nowIso } from '../utils/id'
import { mainLog } from '../utils/logger'
import { zReportDoc } from '@shared/schemas'

const AI_TIMEOUT_MS = 90_000

/* ------------------------------------------------------------------ */
/* 行 ↔ 实体                                                            */
/* ------------------------------------------------------------------ */

interface DocChannels {
  webhookUrl?: string
  /** 飞书私聊接收人（应用机器人统一凭据 + 各自 open_id） */
  targets?: ReportPushTarget[]
  /** 推送形式（缺省 card；image/pdf/html 只影响私聊，群 webhook 仍发卡片） */
  format?: 'card' | 'image' | 'pdf' | 'html'
}

function toSummary(row: ReportDocRow): ReportDocSummary {
  let doc: ReportDoc = { theme: {}, sections: [] }
  try {
    doc = JSON.parse(row.docJson) as ReportDoc
  } catch (error) {
    mainLog.warn(`报告文档 ${row.id} doc_json 解析失败，回落空文档`, error instanceof Error ? error.message : String(error))
  }
  let channels: DocChannels = {}
  try {
    channels = row.channelsJson ? (JSON.parse(row.channelsJson) as DocChannels) : {}
  } catch {
    channels = {}
  }
  return {
    id: row.id,
    name: row.name,
    doc,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    channels,
    cronExpr: row.cronExpr ?? undefined,
    scheduleArmed: row.scheduleArmed === 1,
    nextRunAt: row.nextRunAt ?? undefined,
    lastRunAt: row.lastRunAt ?? undefined
  }
}

function rowToRun(row: ReportDocRunRow): ReportDocRun {
  let sections: ReportDocRun['sections'] = []
  try {
    sections = JSON.parse(row.sectionsJson) as ReportDocRun['sections']
  } catch {
    sections = []
  }
  let pushes: ReportDocRun['pushes'] = []
  try {
    pushes = row.pushesJson ? (JSON.parse(row.pushesJson) as ReportDocRun['pushes']) : []
  } catch {
    pushes = []
  }
  return {
    id: row.id,
    reportDocId: row.reportDocId,
    reportDocName: row.reportDocName,
    trigger: row.triggerKind === 'cron' ? 'cron' : 'manual',
    startedAt: row.startedAt,
    status: row.status === 'success' ? 'success' : 'failed',
    narrationLevel: row.narrationLevel === 'ai' ? 'ai' : 'template',
    sections,
    markdown: row.markdown,
    dataHash: row.dataHash ?? '',
    pushes,
    error: row.error ?? undefined
  }
}

/** 同步调度字段到行：cronExpr/armed 变化后重算 nextRunAt（armed+cron 才有点位） */
function syncSchedule(id: string, cronExpr: string | undefined, armed: boolean | undefined): { nextRunAt: string | null } {
  const nextRunAt = armed && cronExpr?.trim() ? (nextOccurrence(cronExpr, null)?.toISOString() ?? null) : null
  reportDocDao.update(id, { cronExpr: cronExpr?.trim() || null, scheduleArmed: armed ? 1 : 0, nextRunAt: nextRunAt ?? null, updatedAt: nowIso() })
  return { nextRunAt }
}

/* ------------------------------------------------------------------ */
/* CRUD                                                                */
/* ------------------------------------------------------------------ */

export const reportDocService = {
  list(): ReportDocSummary[] {
    return reportDocDao.list().map(toSummary)
  },

  get(id: string): ReportDocSummary {
    const row = reportDocDao.get(id)
    if (!row) throw new Error(`报告文档不存在：${id}`)
    return toSummary(row)
  },

  create(name: string, doc: ReportDoc): ReportDocSummary {
    const row: ReportDocRow = {
      id: newId('rdoc'),
      name,
      docJson: JSON.stringify(doc),
      channelsJson: '{}',
      cronExpr: null,
      scheduleArmed: 0,
      nextRunAt: null,
      lastRunAt: null,
      createdAt: nowIso(),
      updatedAt: nowIso()
    }
    reportDocDao.create(row)
    return this.get(row.id)
  },

  update(id: string, patch: { name?: string; doc?: ReportDoc; channels?: DocChannels; cronExpr?: string; scheduleArmed?: boolean }): ReportDocSummary {
    const existing = reportDocDao.get(id)
    if (!existing) throw new Error(`报告文档不存在：${id}`)
    // 调度字段变化走 syncSchedule 重算 nextRunAt；其余字段直接落
    if (patch.cronExpr !== undefined || patch.scheduleArmed !== undefined) {
      const cronExpr = patch.cronExpr !== undefined ? patch.cronExpr : (existing.cronExpr ?? undefined)
      const armed = patch.scheduleArmed !== undefined ? patch.scheduleArmed : existing.scheduleArmed === 1
      syncSchedule(id, cronExpr, armed)
    }
    reportDocDao.update(id, {
      name: patch.name,
      docJson: patch.doc === undefined ? undefined : JSON.stringify(patch.doc),
      channelsJson: patch.channels === undefined ? undefined : JSON.stringify(patch.channels),
      updatedAt: nowIso()
    })
    return this.get(id)
  },

  remove(id: string): void {
    reportDocDao.remove(id)
  }
}

/* ------------------------------------------------------------------ */
/* 块取数 + AI 结论叙述                                                  */
/* ------------------------------------------------------------------ */

/** 章节内全部块的一次取数集（白名单提取与模板叙述共用同一形态） */
interface BlockData {
  label: string
  /** 块形态：kpi=单值带 / chart=图表（推送文字化 Top5）/ table=完整表格 */
  kind: 'kpi' | 'chart' | 'table'
  columns: string[]
  rows: Array<Record<string, unknown>>
}

/** 宽松转数值：与 board-data 同语义（去千分位/货币符号）；不可解析按 0 */
export function toNum(v: unknown): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0
  if (typeof v !== 'string') return 0
  const n = Number(v.replace(/[,\s￥$€£%]/g, ''))
  return Number.isFinite(n) ? n : 0
}

/** 从数据块提取数字白名单：所有数值的字符串形态集合（含千分位/小数变体） */
function buildNumberWhitelist(datasets: BlockData[]): Set<string> {
  const set = new Set<string>()
  for (const d of datasets) {
    for (const row of d.rows) {
      for (const value of Object.values(row)) {
        const n = toNum(value)
        if (n === 0 && !value) continue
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
 * 数字白名单校验：要点里若含任何不在白名单里的数值则整条剔除。
 * 宽松策略：百分比（100 以内带 %）放行——它们是结构性数字不是业务数字。
 */
function enforceWhitelist(items: string[], whitelist: Set<string>): string[] {
  return items.filter((item) => {
    const tokens = item.match(/\d[\d,]*\.?\d+/g) ?? []
    for (const token of tokens) {
      const normalized = token.replace(/,/g, '')
      const n = Number(normalized)
      if (!Number.isFinite(n)) continue
      const rest = item.slice(item.indexOf(token) + token.length)
      const isPercent = n <= 100 && /^\s*%/.test(rest)
      if (isPercent) continue
      if (whitelist.has(normalized) || whitelist.has(token)) continue
      if (whitelist.has(n.toLocaleString('zh-CN'))) continue
      if (whitelist.has(String(Math.round(n)))) continue
      return false
    }
    return true
  })
}

/** 把块数据序列化成紧凑 markdown 表（AI 输入形态，与白名单提取同源） */
function blocksToText(datasets: BlockData[]): string {
  return datasets
    .map((d) => {
      const head = `### ${d.label}`
      if (!d.rows.length) return `${head}\n（无数据）`
      const lines = [`| ${d.columns.join(' | ')} |`, `| ${d.columns.map(() => '---').join(' | ')} |`]
      for (const row of d.rows) {
        lines.push(`| ${d.columns.map((c) => String(row[c] ?? '')).join(' | ')} |`)
      }
      return `${head}\n${lines.join('\n')}`
    })
    .join('\n\n')
}

/** 取章节内所有数据块（heroKpis 展开每项；miniMetrics 展开每项；chart/table 各一份；note/insights 跳过） */
async function collectSectionData(section: SectionDoc): Promise<BlockData[]> {
  const out: BlockData[] = []
  for (const block of section.blocks) {
    if (block.kind === 'note' || block.kind === 'insights') continue
    if (block.kind === 'heroKpis') {
      for (const item of block.items) {
        out.push(await fetchOne(`${section.title} · ${item.label}`, 'kpi', item.query, item.bind))
      }
    } else if (block.kind === 'miniMetrics') {
      for (const item of block.items) {
        out.push(await fetchOne(`${section.title} · ${item.label}`, 'kpi', item.query, item.bind))
      }
    } else {
      out.push(await fetchOne(`${section.title} · ${block.kind}`, block.kind, block.query, block.bind))
    }
  }
  return out
}

async function fetchOne(label: string, kind: BlockData['kind'], query: WidgetQuery, bind: WidgetBind): Promise<BlockData> {
  const rs: BoardResultSet = await runBoardQuery({
    widgetId: `reportdoc:${label}`,
    query,
    bind
  })
  return { label, kind, columns: rs.columns, rows: rs.rows }
}

/** 模板结论：确定性句式（AI 未配置/失败时的兜底） */
function templateConclusions(section: SectionDoc, datasets: BlockData[]): string[] {
  const out: string[] = []
  for (const d of datasets) {
    if (!d.rows.length) {
      out.push(`「${d.label}」暂无数据。`)
      continue
    }
    const valueCols = d.columns.slice(1)
    const parts: string[] = [`共 ${d.rows.length} 行`]
    for (const col of valueCols.slice(0, 2)) {
      const values = d.rows.map((r) => toNum(r[col]))
      const total = values.reduce((a, b) => a + b, 0)
      parts.push(`${col} 合计 ${total.toLocaleString('zh-CN', { maximumFractionDigits: 2 })}`)
    }
    if (valueCols.length) {
      const top = [...d.rows].sort((a, b) => toNum(b[valueCols[0] ?? '']) - toNum(a[valueCols[0] ?? '']))[0]
      if (top) out.push(`「${d.label}」${parts.join('，')}，首位为「${String(top[d.columns[0] ?? ''] ?? '—')}」。`)
      continue
    }
    out.push(`「${d.label}」${parts.join('，')}。`)
  }
  if (!out.length) out.push(`「${section.title}」本章无数据块，暂无结论。`)
  return out.slice(0, 6)
}

const NARRATION_SYSTEM_PROMPT = [
  '你是严谨的数据分析师。你会收到一份报告章节的若干数据块（markdown 表格）。',
  '任务：为该章生成 2-5 条结论要点，供管理层阅读。',
  '',
  '硬性要求：',
  '- 只输出一个 JSON 对象：{"conclusions": string[]}；',
  '- 每条 ≤100 字，必须引用数据表中的具体数字；',
  '- 所有数字必须直接来自给出的数据表，禁止推算出数据表中不存在的数值，禁止编造；',
  '- 不输出 JSON 以外的任何文字。'
].join('\n')

/** AI 结论生成：白名单校验，失败返回 null（调用方降级模板） */
async function narrateSection(
  docName: string,
  section: SectionDoc,
  datasets: BlockData[]
): Promise<string[] | null> {
  if (!aiConfigured()) return null
  const userLines = [
    `【报告主题】${docName}`,
    `【章节】${section.title}${section.subtitle ? ` —— ${section.subtitle}` : ''}`,
    '【完整数据】',
    blocksToText(datasets)
  ]
  const messages: ChatMessage[] = [
    { role: 'system', content: NARRATION_SYSTEM_PROMPT },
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
    const parsed = JSON.parse(body) as { conclusions?: unknown }
    if (!Array.isArray(parsed.conclusions)) return null
    const whitelist = buildNumberWhitelist(datasets)
    const items = parsed.conclusions
      .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      .slice(0, 6)
    const passed = enforceWhitelist(items, whitelist)
    if (!passed.length) return null
    return passed
  } catch (error) {
    mainLog.warn('报告文档 AI 结论失败，降级模板', error instanceof Error ? error.message : String(error))
    return null
  }
}

export const reportDocNarration = {
  /** 生成某章 conclusions：AI 过白名单 → 不过/失败降级模板句式 */
  async generate(id: string, sectionIndex: number): Promise<{ conclusions: string[]; level: 'ai' | 'template' }> {
    const summary = reportDocService.get(id)
    const section = summary.doc.sections[sectionIndex]
    if (!section) throw new Error(`章节不存在：index=${sectionIndex}`)
    const datasets = await collectSectionData(section)
    const ai = await narrateSection(summary.name, section, datasets)
    if (ai && ai.length) return { conclusions: ai, level: 'ai' }
    return { conclusions: templateConclusions(section, datasets), level: 'template' }
  }
}

/* ------------------------------------------------------------------ */
/* Markdown 构建                                                        */
/* ------------------------------------------------------------------ */

function buildMarkdown(doc: ReportDocSummary, datasets: Map<string, BlockData[]>, startedAt: string): string {
  const lines: string[] = []
  const time = new Date(startedAt)
  const pad = (n: number): string => String(n).padStart(2, '0')
  const timeStr = `${time.getFullYear()}-${pad(time.getMonth() + 1)}-${pad(time.getDate())} ${pad(time.getHours())}:${pad(time.getMinutes())}`
  lines.push(`## 📊 ${doc.name}`)
  lines.push('')
  for (const section of doc.doc.sections) {
    lines.push(`### ${section.title}`)
    lines.push('')
    if (section.conclusions.length) {
      for (const c of section.conclusions) lines.push(`- ${c}`)
      lines.push('')
    }
    const ds = datasets.get(section.title) ?? []
    for (const d of ds) {
      if (!d.rows.length) continue
      // KPI：单值行；图表：Top5 摘要行（飞书不渲染图，文字化保信息）；表格：完整 markdown 表
      if (d.kind === 'kpi') {
        const first = d.rows[0]
        const col = d.columns.find((c) => c !== '__index') ?? ''
        const raw = first?.[col]
        const n = toNum(raw)
        const shown = typeof raw === 'number' || toNum(raw) !== 0 || String(raw ?? '') === '0' ? n.toLocaleString('zh-CN', { maximumFractionDigits: 2 }) : String(raw ?? '—')
        lines.push(`**${d.label.split(' · ').at(-1)}**：${shown}`)
        lines.push('')
        continue
      }
      if (d.kind === 'chart') {
        const valueCol = d.columns.slice(1).find((c) => d.rows.some((r) => toNum(r[c]) !== 0)) ?? d.columns[1] ?? d.columns[0] ?? ''
        const top5 = [...d.rows]
          .sort((a, b) => toNum(b[valueCol]) - toNum(a[valueCol]))
          .slice(0, 5)
        const dimCol = d.columns[0] ?? ''
        const parts = top5.map((r) => `${String(r[dimCol] ?? '—')} ${toNum(r[valueCol]).toLocaleString('zh-CN', { maximumFractionDigits: 2 })}`)
        lines.push(`**${d.label.split(' · ').at(-1)}**：${parts.join('，')}${d.rows.length > 5 ? ` 等 ${d.rows.length} 项` : ''}`)
        lines.push('')
        continue
      }
      lines.push(`| ${d.columns.join(' | ')} |`)
      lines.push(`| ${d.columns.map(() => '---').join(' | ')} |`)
      for (const row of d.rows) {
        lines.push(`| ${d.columns.map((c) => String(row[c] ?? '')).join(' | ')} |`)
      }
      lines.push('')
    }
    if (section.subtitle) {
      lines.push(`> ${section.subtitle}`)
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

/** 飞书卡片 webhook 推送（报告/告警/快照共用发送器；告警侧 header 配 danger 红模板） */
export async function pushWebhook(url: string, markdown: string, title: string, headerTemplate = 'blue'): Promise<{ ok: boolean; message: string }> {
  try {
    const response = await undiciRequest(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        msg_type: 'interactive',
        card: buildFeishuCard(title, markdown, headerTemplate)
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

/** 文件名安全化（临时附件名用；与导出对话框同款） */
function safeFileName(name: string): string {
  return (name || 'report').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0, 80)
}

/** 渲染推送附件：图片 = 整页长图；pdf = 报告 PDF；html = 自包含交互 HTML */
async function buildPushMedia(
  doc: ReportDocSummary,
  format: 'image' | 'pdf' | 'html'
): Promise<FeishuOutboundMedia> {
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
  const base = `${safeFileName(doc.name)}-${stamp}`
  if (format === 'image') {
    const buffer = await renderReportImage(doc)
    // 超长报告截图会退化为 JPEG，扩展名按 PNG 魔数判定（飞书按 MIME 校验）
    const isPng = buffer[0] === 0x89 && buffer[1] === 0x50
    return { kind: 'image', buffer, fileName: `${base}.${isPng ? 'png' : 'jpg'}` }
  }
  if (format === 'pdf') {
    return { kind: 'pdf', buffer: await renderReportPdf(doc), fileName: `${base}.pdf` }
  }
  // HTML 附件必须内联 echarts：对方下载后离线打开也要有可交互图表
  return { kind: 'html', buffer: Buffer.from(inlineEcharts(await renderReportHtml(doc)), 'utf8'), fileName: `${base}.html` }
}

/**
 * 统一投递：群 webhook + 飞书私聊逐人（各自独立成败，一个失败不影响其它渠道）。
 * 群 webhook 只支持卡片（飞书自定义机器人没有文件消息）；私聊按 channels.format
 * 发卡片 / 整页图片 / PDF 附件 / HTML 附件，附件渲染或上传失败时降级回卡片。
 * 私聊结果逐条入留档（channel='feishu'，message 前缀接收人名），
 * 便于推送历史里直接看出「谁收到了 / 谁没收」。
 */
async function deliverPush(
  doc: ReportDocSummary,
  markdown: string,
  title: string,
  headerTemplate = 'blue'
): Promise<ReportDocRun['pushes']> {
  const channels = doc.channels
  const pushes: ReportDocRun['pushes'] = []
  const webhookUrl = channels.webhookUrl?.trim()
  if (webhookUrl) {
    const result = await pushWebhook(webhookUrl, markdown, title, headerTemplate)
    pushes.push({ channel: 'webhook', ...result, at: nowIso() })
  }

  const format = channels.format ?? 'card'
  const mediaTargets = (channels.targets ?? []).filter((t) => t.enabled !== false && t.openId.trim())
  // 只有「选了非卡片形式 + 有私聊接收人 + 应用机器人可用」才走附件链路；
  // 其余情形保持原来的卡片语义（含「未配置」的明确报错）
  let results: Array<{ name: string; ok: boolean; message: string }>
  if (format === 'card' || !mediaTargets.length || !feishuAppConfigured()) {
    results = await sendCardToTargets(channels.targets, title, markdown, headerTemplate)
  } else {
    try {
      const media = await buildPushMedia(doc, format)
      results = await sendMediaToTargets(channels.targets, media, { title, markdown, headerTemplate })
    } catch (error) {
      // 报告渲染失败不该让用户一无所获：降级发卡片并注明原因。
      // ok 保持 false —— 用户选了附件形式却没收到附件，不能报成功。
      const reason = error instanceof Error ? error.message : String(error)
      const fallback = await sendCardToTargets(channels.targets, title, markdown, headerTemplate)
      results = fallback.map((r) => ({
        name: r.name,
        ok: false,
        message: r.ok
          ? `报告渲染失败（${reason}）；已降级为卡片送达`
          : `报告渲染失败（${reason}）；卡片也未送达：${r.message}`
      }))
    }
  }
  for (const r of results) {
    pushes.push({ channel: 'feishu', ok: r.ok, message: `${r.name}：${r.message}`, at: nowIso() })
  }
  return pushes
}

/** 是否至少配置了一个推送对象（webhook 或启用的私聊接收人） */
function hasAnyChannel(channels: DocChannels): boolean {
  if (channels.webhookUrl?.trim()) return true
  return (channels.targets ?? []).some((t) => t.enabled !== false && t.openId.trim())
}

/* ------------------------------------------------------------------ */
/* 生成推送管道                                                         */
/* ------------------------------------------------------------------ */

function dataHashOf(datasets: BlockData[]): string {
  const hash = createHash('sha256')
  for (const d of datasets) {
    hash.update(d.label)
    hash.update(JSON.stringify(d.rows))
  }
  return hash.digest('hex').slice(0, 16)
}

/** 生成并推送一次：取数 → 每章结论（AI→白名单→降级模板）→ markdown → 推送 → 留档 */
export async function generateDocRun(reportDocId: string, trigger: 'manual' | 'cron'): Promise<ReportDocRun> {
  const row = reportDocDao.get(reportDocId)
  if (!row) throw new Error(`报告文档不存在：${reportDocId}`)
  const doc = toSummary(row)
  const startedAt = nowIso()
  const runId = newId()

  // 先落一条 failed 占位：进程中途崩溃也有痕迹
  reportDocDao.insertRun({
    id: runId,
    reportDocId,
    reportDocName: doc.name,
    triggerKind: trigger,
    startedAt,
    status: 'failed',
    narrationLevel: 'template',
    sectionsJson: '[]',
    markdown: '',
    dataHash: null,
    pushesJson: '[]',
    error: '生成中断'
  })

  try {
    // 1. 每章取数 + 结论（AI 失败降级模板，与 narration 一致）
    const datasets = new Map<string, BlockData[]>()
    const sectionSnapshots: ReportDocRun['sections'] = []
    let anyAi = false
    for (const section of doc.doc.sections) {
      const ds = await collectSectionData(section)
      datasets.set(section.title, ds)
      const ai = await narrateSection(doc.name, section, ds)
      const level: 'ai' | 'template' = ai && ai.length ? 'ai' : 'template'
      if (level === 'ai') anyAi = true
      const conclusions = level === 'ai' ? ai! : templateConclusions(section, ds)
      sectionSnapshots.push({ title: section.title, conclusions })
    }

    // 2. Markdown
    const allFlat = [...datasets.values()].flat()
    const markdown = buildMarkdown(doc, datasets, startedAt)
    const dataHash = dataHashOf(allFlat)

    // 2.5 定时触发判重：数据指纹与上一条成功留档相同 → 不重复打扰群（手动生成不判重）
    if (trigger === 'cron') {
      const recent = reportDocDao.listRuns(reportDocId, 10).find((r) => r.status === 'success')
      if (recent?.dataHash && recent.dataHash === dataHash) {
        const pushes: ReportDocRun['pushes'] = [
          { channel: 'webhook', ok: true, message: '数据与上次推送相比无变化，已跳过推送', at: nowIso() }
        ]
        reportDocDao.updateRun(runId, {
          status: 'success',
          narrationLevel: anyAi ? 'ai' : 'template',
          sectionsJson: JSON.stringify(sectionSnapshots),
          markdown,
          dataHash,
          pushesJson: JSON.stringify(pushes),
          error: null
        })
        reportDocDao.update(reportDocId, { lastRunAt: nowIso(), updatedAt: nowIso() })
        pruneRuns(reportDocId)
        mainLog.info('定时叙事报告数据无变化，跳过推送', { report: doc.name })
        const finalRow = reportDocDao.getRun(runId)
        if (!finalRow) throw new Error('推送留档读取失败')
        return rowToRun(finalRow)
      }
    }

    // 3. 推送（群 webhook + 飞书私聊逐人，各自独立成败）
    // 附件（图片/PDF/HTML）用带本次 AI 结论快照的文档构建，保证与 markdown/留档一致
    const pushes = await deliverPush(
      { ...doc, doc: { ...doc.doc, sections: withRunConclusions(doc, sectionSnapshots) } },
      markdown,
      `📊 ${doc.name}`
    )
    if (!pushes.length) {
      // 没有接收人 ≠ 推送成功：明确报错语义，否则用户只看到「成功」却什么都没收到
      pushes.push({
        channel: 'webhook',
        ok: false,
        message: '未配置推送接收人（群 webhook 或飞书私聊），本次只生成留档未发送；请到报告设置里添加接收人',
        at: nowIso()
      })
    }

    // 4. 留档终态
    const narrationLevel: 'ai' | 'template' = anyAi ? 'ai' : 'template'
    reportDocDao.updateRun(runId, {
      status: 'success',
      narrationLevel,
      sectionsJson: JSON.stringify(sectionSnapshots),
      markdown,
      dataHash,
      pushesJson: JSON.stringify(pushes),
      error: null
    })
    reportDocDao.update(reportDocId, { lastRunAt: nowIso(), updatedAt: nowIso() })
    pruneRuns(reportDocId)
    const finalRow = reportDocDao.getRun(runId)
    if (!finalRow) throw new Error('推送留档读取失败')
    return rowToRun(finalRow)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    reportDocDao.updateRun(runId, { error: message })
    throw new Error(`报告生成失败：${message}`)
  }
}

/** 留档清理：每文档只留最近 100 条成功/失败记录，防止 reportdoc_run 无限膨胀 */
const RUN_KEEP_LIMIT = 100

function pruneRuns(reportDocId: string): void {
  try {
    getDb()
      .prepare(
        `DELETE FROM reportdoc_run
         WHERE report_doc_id = ?
           AND id NOT IN (
             SELECT id FROM reportdoc_run WHERE report_doc_id = ?
             ORDER BY started_at DESC LIMIT ?
           )`
      )
      .run(reportDocId, reportDocId, RUN_KEEP_LIMIT)
  } catch (error) {
    mainLog.warn('推送留档清理失败', error instanceof Error ? error.message : String(error))
  }
}

/** 用本次运行的结论快照替换章节结论（附件导出与 markdown 同源，避免用库里旧结论） */
function withRunConclusions(
  doc: ReportDocSummary,
  snapshots: ReportDocRun['sections']
): SectionDoc[] {
  return doc.doc.sections.map((section, sIdx) => {
    const snapshot = snapshots[sIdx]
    return snapshot ? { ...section, conclusions: snapshot.conclusions } : section
  })
}

/** 重推历史运行：把已生成的 markdown 按当前渠道再发一遍（不改状态，只追加推送记录） */
export async function repushDocRun(runId: string): Promise<ReportDocRun> {
  const run = reportDocDao.getRun(runId)
  if (!run) throw new Error(`推送留档不存在：${runId}`)
  if (!run.markdown.trim()) throw new Error('该次运行没有可推送的报告内容')
  const row = reportDocDao.get(run.reportDocId)
  if (!row) throw new Error(`报告文档不存在：${run.reportDocId}`)
  const doc = toSummary(row)
  if (!hasAnyChannel(doc.channels)) throw new Error('该报告未配置推送渠道（飞书群 webhook 或私聊接收人），无法推送')
  // 附件用留档里的章节结论重建（markdown 就是那次运行生成的），重推内容与历史一致
  let snapshots: ReportDocRun['sections'] = []
  try {
    snapshots = JSON.parse(run.sectionsJson || '[]') as ReportDocRun['sections']
  } catch {
    snapshots = []
  }
  const results = await deliverPush(
    { ...doc, doc: { ...doc.doc, sections: withRunConclusions(doc, snapshots) } },
    run.markdown,
    `📊 ${doc.name}`
  )
  const pushes: ReportDocRun['pushes'] = [
    ...(run.pushesJson ? (JSON.parse(run.pushesJson) as ReportDocRun['pushes']) : []),
    ...results
  ]
  reportDocDao.updateRun(runId, { pushesJson: JSON.stringify(pushes) })
  const updated = reportDocDao.getRun(runId)
  if (!updated) throw new Error(`推送留档不存在：${runId}`)
  return rowToRun(updated)
}

/* ------------------------------------------------------------------ */
/* 推送留档查询                                                         */
/* ------------------------------------------------------------------ */

export function listDocRuns(reportDocId: string, limit?: number): ReportDocRun[] {
  return reportDocDao.listRuns(reportDocId, limit).map(rowToRun)
}

/* ------------------------------------------------------------------ */
/* 调度钩子：scheduler tick 调用                                         */
/* ------------------------------------------------------------------ */

const generating = new Set<string>()

/** 调度 tick：所有到点的 armed 文档依次生成（串行，单份失败不影响后续） */
export async function tickScheduledReportDocs(): Promise<void> {
  const due = reportDocDao.listDue(nowIso())
  for (const row of due) {
    if (generating.has(row.id)) continue
    generating.add(row.id)
    try {
      // 先推进 nextRunAt 再生成：生成耗时不应让同一 tick 重复触发
      const cronExpr = row.cronExpr ?? ''
      const next = cronExpr.trim() ? (nextOccurrence(cronExpr, null)?.toISOString() ?? null) : null
      reportDocDao.update(row.id, { nextRunAt: next, lastRunAt: nowIso(), updatedAt: nowIso() })
      await generateDocRun(row.id, 'cron')
      mainLog.info('定时叙事报告已生成推送', { report: row.name })
    } catch (error) {
      mainLog.warn('定时叙事报告生成失败', { report: row.name, error: error instanceof Error ? error.message : String(error) })
    } finally {
      generating.delete(row.id)
    }
  }
}

/** 应用启动：同步所有文档的 nextRunAt（配置在别的会话改过 cron 的场景） */
export function syncReportDocSchedules(): void {
  for (const row of reportDocDao.list()) {
    if (row.scheduleArmed === 1 && row.cronExpr?.trim()) {
      const next = nextOccurrence(row.cronExpr, null)?.toISOString() ?? null
      if (next !== row.nextRunAt) reportDocDao.update(row.id, { nextRunAt: next, updatedAt: nowIso() })
    }
  }
}

/* ------------------------------------------------------------------ */
/* AI 一键生成报告草稿（列型分析 → AI 大纲 → 启发式回退）                  */
/* ------------------------------------------------------------------ */

interface DraftKpiPlan {
  label: string
  value: string
  agg?: 'sum' | 'avg' | 'max' | 'min' | 'count'
}

interface DraftChartPlan {
  chartKind?: 'line' | 'bar' | 'pie' | 'area'
  title: string
  category: string
  value: string
  agg?: 'sum' | 'avg' | 'max' | 'min' | 'count'
  topN?: number
}

/** 报告大纲计划：组装器把字段名映射成块级 WidgetQuery/WidgetBind（可选字段对齐 AI schema） */
interface DraftPlan {
  name: string
  sections: Array<{
    title: string
    subtitle?: string
    kpis?: DraftKpiPlan[]
    charts?: DraftChartPlan[]
    tableColumns?: string[]
  }>
}

const aiDraftSchema = z.object({
  name: z.string().max(120),
  sections: z
    .array(
      z.object({
        title: z.string().min(1).max(120),
        subtitle: z.string().max(200).optional(),
        kpis: z
          .array(
            z.object({
              label: z.string().max(120),
              value: z.string().max(120),
              agg: z.enum(['sum', 'avg', 'max', 'min', 'count']).optional()
            })
          )
          .max(4)
          .optional(),
        charts: z
          .array(
            z.object({
              chartKind: z.enum(['line', 'bar', 'pie', 'area']).optional(),
              title: z.string().max(120),
              category: z.string().max(120),
              value: z.string().max(120),
              agg: z.enum(['sum', 'avg', 'max', 'min', 'count']).optional(),
              topN: z.number().int().min(0).max(100).optional()
            })
          )
          .max(2)
          .optional(),
        tableColumns: z.array(z.string().max(120)).max(8).optional()
      })
    )
    .min(1)
    .max(6)
})

/** 启发式大纲（永远可用）：概览（KPI + 明细表）→ 维度分析 → 趋势分析（有时间列才出） */
function heuristicDraftPlan(sourceName: string, profiles: ColumnProfile[]): DraftPlan {
  const numerics = profiles.filter((p) => p.type === 'numeric').slice(0, 3)
  const categoricals = profiles.filter((p) => p.type === 'categorical').slice(0, 2)
  const temporals = profiles.filter((p) => p.type === 'temporal').slice(0, 1)
  const sections: DraftPlan['sections'] = [
    {
      title: '总体概览',
      kpis: numerics.map((c) => ({ label: `${c.name} 合计`, value: c.name, agg: 'sum' as const })),
      charts: [],
      tableColumns: [...numerics.map((p) => p.name), ...categoricals.map((p) => p.name), ...temporals.map((p) => p.name)].slice(0, 8)
    }
  ]
  if (categoricals.length && numerics.length) {
    sections.push({
      title: '维度分析',
      kpis: [],
      charts: [
        {
          chartKind: 'bar',
          title: `${numerics[0].name} 按 ${categoricals[0].name}`,
          category: categoricals[0].name,
          value: numerics[0].name,
          agg: 'sum',
          topN: 10
        },
        ...(categoricals.length > 1
          ? [
              {
                chartKind: 'pie' as const,
                title: `${numerics[0].name} 构成（${categoricals[1].name}）`,
                category: categoricals[1].name,
                value: numerics[0].name,
                agg: 'sum' as const,
                topN: 8
              }
            ]
          : [])
      ],
      tableColumns: []
    })
  }
  if (temporals.length && numerics.length) {
    sections.push({
      title: '趋势分析',
      kpis: [],
      charts: [
        {
          chartKind: 'line',
          title: `${numerics[0].name} 按 ${temporals[0].name}`,
          category: temporals[0].name,
          value: numerics[0].name,
          agg: 'sum',
          topN: 0
        }
      ],
      tableColumns: []
    })
  }
  return { name: `${sourceName} 数据报告`, sections }
}

/** AI 大纲（启发式之上的提升，失败静默回退） */
async function aiDraftPlan(rows: Array<Record<string, unknown>>, profiles: ColumnProfile[]): Promise<DraftPlan | null> {
  if (!aiConfigured() || !profiles.length) return null
  const system = `你是数据报告架构师。给你一张表的列清单（类型与样本），输出 JSON 报告大纲：
{"name":"报告名","sections":[{"title":"章节名","subtitle":"一句话说明","kpis":[{"label":"中文指标名","value":"列名","agg":"sum"}],"charts":[{"chartKind":"line|bar|pie|area","title":"中文标题","category":"维度列","value":"指标列","agg":"sum","topN":10}],"tableColumns":["列名"]}]}
规则：1-3 章；首章放 KPI 与明细表，后续章放图表；category/value/tableColumns 的字段名必须从给出的列名原样照抄；不要输出任何其它文字。`
  try {
    const result = await chatCompletion(
      [
        { role: 'system', content: system },
        { role: 'user', content: `列清单：\n${columnDigest(profiles, rows)}` }
      ],
      { disableThinking: true, timeoutMs: 60_000 }
    )
    const jsonText = result.content.slice(result.content.indexOf('{'), result.content.lastIndexOf('}') + 1)
    return aiDraftSchema.parse(JSON.parse(jsonText))
  } catch (error) {
    mainLog.warn('AI 报告草稿失败，回退启发式', error instanceof Error ? error.message : String(error))
    return null
  }
}

/** 大纲 → ReportDoc：字段名逐个对照真实列（LLM 照抄走样的直接丢弃），空章剔除 */
function assembleDraftDoc(sourceId: string, plan: DraftPlan, profiles: ColumnProfile[]): ReportDoc {
  const names = new Set(profiles.map((p) => p.name))
  const q = (): WidgetQuery => ({ kind: 'datasource', dataSourceId: sourceId, maxRows: 0 })
  const sections = plan.sections
    .map((s) => {
      const blocks: ReportBlock[] = []
      const kpis = (s.kpis ?? []).filter((k) => names.has(k.value)).slice(0, 4)
      if (kpis.length) {
        blocks.push({
          kind: 'heroKpis',
          items: kpis.map((k) => ({
            label: k.label,
            query: q(),
            bind: { value: [k.value], agg: k.agg ?? 'sum' } as WidgetBind
          }))
        })
      }
      for (const c of s.charts ?? []) {
        if (!names.has(c.category) || !names.has(c.value)) continue
        blocks.push({
          kind: 'chart',
          chartKind: c.chartKind ?? 'bar',
          query: q(),
          bind: { category: c.category, value: [c.value], agg: c.agg ?? 'sum', topN: c.topN ?? 0 } as WidgetBind,
          caption: c.title
        })
      }
      const tableCols = (s.tableColumns ?? []).filter((c) => names.has(c))
      if (tableCols.length) {
        blocks.push({ kind: 'table', query: q(), bind: { agg: 'none', value: tableCols } as WidgetBind })
      }
      return { title: s.title, subtitle: s.subtitle, conclusions: [] as string[], blocks }
    })
    .filter((s) => s.blocks.length)
    .slice(0, 12)
  return { theme: {}, sections }
}

/** AI 一键生成报告草稿入口：预览 → 列型分析 → AI（可选）→ 启发式 → schema 校验 */
export async function generateReportDraft(sourceId: string): Promise<{ name: string; doc: ReportDoc }> {
  const sourceName = getDataSource(sourceId)?.name?.trim() || '数据报告'
  const preview = await previewDataSource(sourceId, 200)
  const rows = preview.rows as Array<Record<string, unknown>>
  if (!rows.length) throw new Error('数据源预览为空（先确认数据源配置正确）')
  const profiles = profileColumns(rows)
  if (!profiles.length) throw new Error('数据源没有可分析的列')

  const plan = (await aiDraftPlan(rows, profiles)) ?? heuristicDraftPlan(sourceName, profiles)
  const name = plan.name.trim().slice(0, 120) || `${sourceName} 数据报告`

  let doc = assembleDraftDoc(sourceId, plan, profiles)
  if (!doc.sections.length) doc = assembleDraftDoc(sourceId, heuristicDraftPlan(sourceName, profiles), profiles)
  // schema 兜底：AI 输出再离谱也到不了落库这一步
  if (!zReportDoc.safeParse(doc).success) {
    mainLog.warn('报告草稿校验失败，回退启发式')
    doc = assembleDraftDoc(sourceId, heuristicDraftPlan(sourceName, profiles), profiles)
  }
  return { name, doc }
}
