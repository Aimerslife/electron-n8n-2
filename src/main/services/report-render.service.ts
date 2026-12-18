/**
 * 报告渲染服务（主进程，取数侧）：把「报告本体」取数后交给渲染原语出图/出纸。
 *
 * 与「导出 PDF / 导出 HTML」同一份构建器（`@shared/report/report-export`）与同一套
 * 取数语义（键 `${sIdx}:${bIdx}`、KPI/迷你指标走 kpiValueOf + formatMetric），
 * 保证推送出去的东西和用户在页面上看到、手动导出的完全一致。
 */
import type { BoardResultSet } from '@shared/board-data'
import { kpiValueOf } from '@shared/board-data'
import { formatMetric } from '@shared/board-format'
import type { ReportDocSummary, WidgetBind, WidgetQuery } from '@shared/types'
import { buildReportHtml, type ReportExportContext } from '@shared/report/report-export'
import type { KpiItemView } from '@shared/report/report-blocks'
import { runBoardQuery } from './dashboard.service'
import { htmlToImage, htmlToPdf } from './report-html.service'

export { htmlToPdf, inlineEcharts } from './report-html.service'

/**
 * 报告取数上下文：与渲染层 ReportDocView 的 chartData/kpiViews/miniViews 同构。
 * 单次生成内按 query+bind 去重（同一块被多处引用只取一次数）。
 */
export async function buildExportContext(doc: ReportDocSummary): Promise<ReportExportContext> {
  const chartData: Record<string, BoardResultSet | null> = {}
  const kpiViews: Record<string, KpiItemView[]> = {}
  const miniViews: Record<string, Array<{ label: string; text: string }>> = {}
  const cache = new Map<string, BoardResultSet | null>()

  const fetchOne = async (query: WidgetQuery, bind: WidgetBind): Promise<BoardResultSet | null> => {
    const key = JSON.stringify(query) + '::' + JSON.stringify(bind)
    if (cache.has(key)) return cache.get(key) ?? null
    try {
      const rs = await runBoardQuery({ widgetId: `reportdoc-push:${cache.size}`, query, bind })
      cache.set(key, rs)
      return rs
    } catch {
      // 单块取数失败不阻断整份报告：该块按空数据呈现（与页面渲染一致）
      cache.set(key, null)
      return null
    }
  }

  for (let sIdx = 0; sIdx < doc.doc.sections.length; sIdx++) {
    const section = doc.doc.sections[sIdx]!
    for (let bIdx = 0; bIdx < section.blocks.length; bIdx++) {
      const block = section.blocks[bIdx]!
      const key = `${sIdx}:${bIdx}`
      if (block.kind === 'chart' || block.kind === 'table') {
        chartData[key] = await fetchOne(block.query, block.bind)
      } else if (block.kind === 'heroKpis') {
        const out: KpiItemView[] = []
        for (const item of block.items) {
          const rs = await fetchOne(item.query, item.bind)
          const raw = rs ? kpiValueOf(rs) : null
          let delta: string | null = null
          let deltaUp: boolean | null = null
          if (item.deltaBind) {
            const base = await fetchOne(item.deltaBind.query, item.deltaBind.bind)
            const baseVal = base ? kpiValueOf(base) : null
            if (raw !== null && baseVal !== null && baseVal !== 0) {
              const ratio = (raw - baseVal) / baseVal
              deltaUp = ratio > 0
              delta = `${ratio > 0 ? '+' : ''}${Math.round(Math.abs(ratio) * 100)}%`
            }
          }
          out.push({
            label: item.label,
            text: raw === null ? '—' : formatMetric(raw, { unit: item.unit, decimals: 2 }),
            delta,
            deltaUp
          })
        }
        kpiViews[key] = out
      } else if (block.kind === 'miniMetrics') {
        const out: Array<{ label: string; text: string }> = []
        for (const item of block.items) {
          const rs = await fetchOne(item.query, item.bind)
          const raw = rs ? kpiValueOf(rs) : null
          out.push({
            label: item.label,
            text: raw === null ? '—' : formatMetric(raw, { unit: item.unit, decimals: 2 })
          })
        }
        miniViews[key] = out
      }
    }
  }

  return { chartData, kpiViews, miniViews }
}

/** 取数 + 构建自包含 HTML（echarts 已内联，可直接 loadFile / 落盘） */
export async function renderReportHtml(doc: ReportDocSummary): Promise<string> {
  const ctx = await buildExportContext(doc)
  return buildReportHtml(doc, ctx)
}

/** 渲染 PDF（报告本体）：取数 → HTML → PDF */
export async function renderReportPdf(doc: ReportDocSummary): Promise<Buffer> {
  return htmlToPdf(await renderReportHtml(doc))
}

/** 渲染整页图片（报告本体）：取数 → HTML → 长图 */
export async function renderReportImage(doc: ReportDocSummary): Promise<Buffer> {
  return htmlToImage(await renderReportHtml(doc))
}
