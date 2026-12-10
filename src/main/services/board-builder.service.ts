/**
 * AI 搭板：对话式看板搭建（一键生成的「增量版」）。
 *
 * 与 board-generate（一次性全量）互补：这里带看板当前卡片摘要 + 多数据源列摘要 +
 * 对话历史，让 LLM 出增量变更方案（加卡/改卡/删卡），主进程把窄描述物化成完整
 * BoardWidget 并做字段照抄列名校验 —— 渲染层拿到的永远是可以直接应用的卡片。
 *
 * 防幻觉三道闸（与 board-generate 同源思路）：
 *  1. AI 输出走窄 schema（aiChangeSchema）—— 越界字段直接剥掉；
 *  2. 字段名逐一与列型分析比对 —— 不存在的列名整条变更丢弃（不猜测别名）；
 *  3. 物化产物随渲染层应用后走既有 schema 校验落库。
 *
 * AI 未配置 / 调用失败 / 输出格式坏：抛错给渲染层 toast（对话场景静默回退无意义，
 * 用户必须知道这轮没生成）。个别变更校验不过只丢弃该条，不打断整轮。
 */
import { z } from 'zod'
import type { BoardAiChange, BoardAiPlanResult, BoardWidget, DashboardLayout, WidgetBind } from '@shared/types'
import { previewDataSource } from './datasource.service'
import { aiConfigured, chatCompletion, type ChatMessage } from './ai.service'
import { columnDigest, profileColumns, type ColumnProfile } from './board-generate.service'
import { mainLog } from '../utils/logger'

type Row = Record<string, unknown>

/** 每个数据源列型分析的样本行数 */
const SAMPLE_ROWS = 100
/** 列摘要总字符护栏（防超长数据源把模型上下文吃满） */
const DIGEST_CHAR_LIMIT = 12_000
/** 单轮最多变更条数 */
const MAX_CHANGES = 8

/** AI 输出的窄 schema：只描述「要什么」，物化在下面完成 */
const aiChangeSchema = z.object({
  reply: z.string().max(600).optional(),
  changes: z
    .array(
      z.object({
        op: z.enum(['add', 'update', 'remove']),
        /** add：新卡标题；update：新标题（改名时用 matchTitle 定位旧卡） */
        title: z.string().max(120),
        type: z.enum(['kpi', 'chart', 'table', 'progress', 'kpiGrid']).optional(),
        chartKind: z.enum(['line', 'bar', 'pie', 'area', 'scatter', 'combo']).optional(),
        category: z.string().max(120).optional(),
        value: z.array(z.string().max(120)).max(4).optional(),
        seriesBy: z.string().max(120).optional(),
        agg: z.enum(['sum', 'avg', 'max', 'min', 'count', 'none', 'distinctCount', 'median']).optional(),
        topN: z.number().int().min(0).max(100).optional(),
        filters: z
          .array(z.object({ key: z.string().max(120), value: z.string().max(200) }))
          .max(4)
          .optional(),
        reason: z.string().max(200).optional(),
        matchTitle: z.string().max(120).optional()
      })
    )
    .max(MAX_CHANGES)
})

/** 看板数据源引用（渲染层传的候选清单） */
interface SourceRef {
  id: string
  name: string
}

/* ---------------- 摘要组装 ---------------- */

/** 数据源列摘要（列型分析复用 board-generate 的 profileColumns + columnDigest） */
async function sourceDigest(source: SourceRef): Promise<{ text: string; profiles: ColumnProfile[] }> {
  try {
    const preview = await previewDataSource(source.id, SAMPLE_ROWS)
    const rows = preview.rows as Row[]
    if (!rows.length) return { text: `### ${source.name}\n（数据源预览为空）`, profiles: [] }
    const profiles = profileColumns(rows)
    return {
      text: `### ${source.name}（id=${source.id}，共 ${preview.total} 行）\n${columnDigest(profiles, rows)}`,
      profiles
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    return { text: `### ${source.name}\n（取数失败：${msg}）`, profiles: [] }
  }
}

/** 看板现状摘要：一行一卡，AI 靠它做 update/remove 定位 */
function boardDigest(layout: DashboardLayout | null): string {
  if (!layout?.widgets.length) return '（空看板，还没有任何卡片）'
  return layout.widgets
    .map((w) => `- 「${w.title}」（${w.type}${w.chartKind ? `/${w.chartKind}` : ''}）`)
    .join('\n')
}

function buildSystemPrompt(boardPart: string, digests: string[]): string {
  return `你是 BI 看板搭建助手。用户正在编辑一张看板，用自然语言让你调整卡片。
# 当前看板卡片
${boardPart}

# 可用数据源（列清单含类型与样本值）
${digests.join('\n\n')}

# 输出格式（严格 JSON，不要任何其它文字）
{"reply":"给用户的一句话说明","changes":[{"op":"add|update|remove","title":"卡片标题","type":"kpi|chart|table|progress|kpiGrid","chartKind":"line|bar|pie|area|scatter|combo","category":"维度列名","value":["指标列名"],"seriesBy":"拆系列列名","agg":"sum|avg|max|min|count|distinctCount|median","topN":10,"filters":[{"key":"列名","value":"包含匹配值"}],"reason":"一句话变更原因","matchTitle":"update 改名时旧标题"}]}

# 规则
1. op=add 新建卡片（title 必须与现有卡不同名）；op=update 修改现有卡（title 或 matchTitle 精确等于现有卡标题）；op=remove 删卡（title 精确匹配现有卡标题）；
2. category/value/seriesBy/filters.key 必须从数据源列名原样照抄，绝不发明列名；table 的 value 给列清单；
3. 趋势用 chart+line（category 放时间列）；占比构成用 chart+pie；分类对比用 chart+bar；明细用 table（agg:"none"）；单一指标达成用 progress；多指标面板用 kpiGrid（value 给 2-4 个列名）；KPI 用 kpi（不带 category）；
4. 一次对话最多 ${MAX_CHANGES} 条变更；用户没提到的卡片不要动；
5. reply 与 reason 都用简体中文一句话。`
}

/* ---------------- 物化 ---------------- */

/** 现有内容下方新起一行（AI 不重排用户手动摆过的布局） */
function nextY(existing: BoardWidget[]): number {
  if (!existing.length) return 0
  return Math.max(...existing.map((x) => x.grid.y + x.grid.h))
}

/** AI 窄描述 → 完整卡片。字段照抄校验（列名不存在 → null 整条丢弃）。导出供单测 */
export function materialize(
  change: z.infer<typeof aiChangeSchema>['changes'][number],
  sourceId: string,
  profiles: ColumnProfile[],
  existing: BoardWidget[]
): BoardWidget | null {
  const names = new Set(profiles.map((p) => p.name))
  if (!names.size) return null
  const type = change.type ?? 'chart'
  const okValues = (change.value ?? []).filter((v) => names.has(v))
  const category = change.category && names.has(change.category) ? change.category : undefined
  const seriesBy = change.seriesBy && names.has(change.seriesBy) ? change.seriesBy : undefined
  const query = { kind: 'datasource' as const, dataSourceId: sourceId, maxRows: 0 }
  const id = `ai${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`
  const bind: WidgetBind = {}
  if (change.filters?.length) bind.filters = change.filters.filter((f) => names.has(f.key))
  const agg = change.agg === 'none' ? undefined : change.agg

  if (type === 'kpi') {
    if (!okValues.length) return null
    return {
      id,
      type: 'kpi',
      title: change.title,
      grid: { x: 0, y: nextY(existing), w: 3, h: 2 },
      query,
      bind: { ...bind, value: okValues.slice(0, 1), agg: agg ?? 'sum' },
      style: {}
    }
  }
  if (type === 'progress') {
    if (!okValues.length) return null
    return {
      id,
      type: 'progress',
      title: change.title,
      grid: { x: 0, y: nextY(existing), w: 3, h: 2 },
      query,
      bind: { ...bind, value: okValues.slice(0, 1), agg: agg ?? 'avg' },
      style: {}
    }
  }
  if (type === 'kpiGrid') {
    if (okValues.length < 2) return null
    return {
      id,
      type: 'kpiGrid',
      title: change.title,
      grid: { x: 0, y: nextY(existing), w: 6, h: 2 },
      query,
      bind: { ...bind, value: okValues.slice(0, 4), agg: agg ?? 'sum' },
      style: {},
      items: okValues.slice(0, 4).map((v) => ({ label: v, field: v }))
    }
  }
  if (type === 'table') {
    if (!okValues.length) return null
    return {
      id,
      type: 'table',
      title: change.title,
      grid: { x: 0, y: nextY(existing), w: 12, h: 4 },
      query,
      bind: { ...bind, agg: 'none', value: okValues.slice(0, 8) },
      style: {}
    }
  }
  // chart：必须有 category + value
  if (!category || !okValues.length) return null
  const chartBind: WidgetBind = { ...bind, category, value: okValues.slice(0, 2), agg: agg ?? 'sum' }
  if (seriesBy) chartBind.seriesBy = seriesBy
  if (change.topN) chartBind.topN = change.topN
  return {
    id,
    type: 'chart',
    chartKind: change.chartKind ?? 'bar',
    title: change.title,
    grid: { x: 0, y: nextY(existing), w: 6, h: 5 },
    query,
    bind: chartBind,
    style: {}
  }
}

/* ---------------- 入口 ---------------- */

/**
 * AI 搭板入口：组装上下文 → AI 对话 → 解析 → 逐条物化 → 可执行变更清单。
 * 返回的 add/update 带物化产物 widget（渲染层直接应用），remove 带定位标题。
 */
export async function planBoardByAi(payload: {
  boardId: string
  layout: unknown
  sources: SourceRef[]
  message: string
  history?: Array<{ role: 'user' | 'assistant'; content: string }>
}): Promise<BoardAiPlanResult> {
  if (!aiConfigured()) {
    throw new Error('未配置 AI 服务（设置 → AI 服务里填好接口地址、模型与密钥后重试）')
  }

  const layout = (payload.layout ?? {}) as DashboardLayout
  const existing: BoardWidget[] = Array.isArray(layout?.widgets) ? layout.widgets : []

  // 数据源列型分析（并行）：profiles 供物化校验，text 供提示词
  const analyzed = await Promise.all(payload.sources.map((s) => sourceDigest(s)))
  const profilesBySource = new Map<string, ColumnProfile[]>()
  payload.sources.forEach((s, i) => profilesBySource.set(s.id, analyzed[i]?.profiles ?? []))
  const digests: string[] = []
  let digestLen = 0
  for (const a of analyzed) {
    if (digestLen + a.text.length > DIGEST_CHAR_LIMIT) break
    digests.push(a.text)
    digestLen += a.text.length
  }

  const messages: ChatMessage[] = [
    { role: 'system', content: buildSystemPrompt(boardDigest(layout), digests) },
    ...(payload.history ?? []).slice(-8).map((h) => ({ role: h.role, content: h.content }) as ChatMessage),
    { role: 'user', content: payload.message }
  ]

  const result = await chatCompletion(messages, { disableThinking: true, timeoutMs: 60_000 })
  const jsonText = result.content.slice(result.content.indexOf('{'), result.content.lastIndexOf('}') + 1)
  let parsed: z.infer<typeof aiChangeSchema>
  try {
    parsed = aiChangeSchema.parse(JSON.parse(jsonText))
  } catch (error) {
    mainLog.warn('AI 搭板：输出解析失败', error instanceof Error ? error.message : String(error))
    throw new Error('AI 返回的方案格式不对，请换个说法重试（例如明确「加一张什么图、按什么维度、看什么指标」）')
  }

  // 物化循环：add/update 物化成完整卡片，remove 只带定位标题；坏变更丢弃计数
  const changes: BoardAiChange[] = []
  let dropped = 0
  for (const c of parsed.changes) {
    if (c.op === 'remove') {
      const title = c.matchTitle ?? c.title
      if (existing.some((w) => w.title === title)) changes.push({ op: 'remove', title, reason: c.reason })
      else dropped += 1
      continue
    }

    // 定位目标数据源：update 优先沿用被改卡已绑的源；add 按字段归属找命中源，
    // 全都不命中再回退第一个有列信息的源
    let sourceId: string | null = null
    let profiles: ColumnProfile[] = []
    if (c.op === 'update') {
      const target = existing.find((w) => w.title === (c.matchTitle ?? c.title))
      const boundId = target?.query.kind === 'datasource' ? target.query.dataSourceId : undefined
      const hit = boundId ? profilesBySource.get(boundId) : undefined
      if (hit?.length) {
        sourceId = boundId ?? null
        profiles = hit
      }
    }
    if (!sourceId) {
      const fields = [c.category, ...(c.value ?? []), c.seriesBy, ...(c.filters ?? []).map((f) => f.key)].filter(
        Boolean
      ) as string[]
      for (const s of payload.sources) {
        const hit = profilesBySource.get(s.id) ?? []
        if (hit.some((p) => fields.includes(p.name))) {
          sourceId = s.id
          profiles = hit
          break
        }
      }
    }
    if (!sourceId) {
      for (const s of payload.sources) {
        const hit = profilesBySource.get(s.id) ?? []
        if (hit.length) {
          sourceId = s.id
          profiles = hit
          break
        }
      }
    }
    if (!sourceId) {
      dropped += 1
      continue
    }

    const widget = materialize(c, sourceId, profiles, existing)
    if (!widget) {
      dropped += 1
      continue
    }
    // update：保留原卡 id/grid（AI 只改语义配置，不动用户手动摆过的布局）
    if (c.op === 'update') {
      const target = existing.find((w) => w.title === (c.matchTitle ?? c.title))
      if (target) {
        widget.id = target.id
        widget.grid = target.grid
      }
    }
    changes.push({ op: c.op, title: widget.title, reason: c.reason, widget, matchTitle: c.matchTitle })
  }
  if (dropped) mainLog.info('AI 搭板：丢弃无效变更', { boardId: payload.boardId, dropped })

  const reply =
    parsed.reply?.trim() ||
    (changes.length
      ? '已生成变更方案，请确认后应用。'
      : '这轮没有生成可执行的变更，试着说「加一张什么图、按什么维度、看什么指标」。')
  mainLog.info('AI 搭板：方案生成', { boardId: payload.boardId, kept: changes.length, dropped })
  return { reply, changes }
}
