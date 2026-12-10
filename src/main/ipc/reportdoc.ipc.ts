import { BrowserWindow, dialog } from 'electron'
import { CH } from '@shared/channels'
import {
  zReportDocCreate,
  zReportDocUpdate,
  zReportDocGenerate,
  zReportDocRuns,
  zReportDocPush,
  zReportDocTestWebhook,
  zReportDocNarration,
  zReportDocExportPdf,
  zReportDocExportHtml,
  zReportDocDraft,
  zIdPayload
} from '@shared/schemas'
import { handle } from './handle'
import {
  reportDocService,
  reportDocNarration,
  generateDocRun,
  repushDocRun,
  listDocRuns,
  testWebhook,
  generateReportDraft
} from '../services/reportdoc.service'

/** 文件名安全化：剔除文件系统非法字符（与 dashboard.ipc 同款） */
function safeFileName(name: string): string {
  return (name || 'report').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
}

/** echarts 发行版路径（dev 与打包后都在 node_modules 内；common.min 含全部图表类型） */
function echartsScriptPath(): string {
  return require.resolve('echarts/dist/echarts.common.min.js')
}/** 内容 HTML 里的占位符替换为内联 echarts 脚本（自包含单文件，离线可开） */
function inlineEcharts(html: string): string {
  const src = echartsScriptPath()
  return html.replace('/*__ECHARTS_INLINE__*/', () => {
    // 同步读一次（1MB 级）；读失败导出的图表块退化为提示文字
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('node:fs').readFileSync(src, 'utf8')
  })
}

/** 另存对话框 + 落盘（返回保存路径，取消 = null） */
async function saveBuffer(
  win: BrowserWindow,
  name: string,
  ext: 'pdf' | 'html',
  buffer: Buffer | Uint8Array
): Promise<string | null> {
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
  const result = await dialog.showSaveDialog(win, {
    title: ext === 'pdf' ? '导出报告 PDF' : '导出报告 HTML',
    defaultPath: `${safeFileName(name)}-${stamp}.${ext}`,
    filters:
      ext === 'pdf'
        ? [{ name: 'PDF', extensions: ['pdf'] }]
        : [{ name: 'HTML', extensions: ['html'] }]
  })
  if (result.canceled || !result.filePath) return null
  const { writeFile } = await import('node:fs/promises')
  await writeFile(result.filePath, buffer)
  return result.filePath
}

/** 临时 HTML 文件（隐藏窗口 loadFile 用；PDF 流程结束清理） */
async function writeTempHtml(html: string): Promise<{ tmpFile: string; cleanup: () => Promise<void> }> {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = await mkdtemp(join(tmpdir(), 'flowpilot-report-'))
  const tmpFile = join(dir, 'report.html')
  await writeFile(tmpFile, html, 'utf8')
  return { tmpFile, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

/** 结构化数据叙事报告（ReportDoc）IPC：文档 CRUD + AI 叙述 + PDF + 生成推送 + 调度 */
export function registerReportDocIpc(): void {
  handle(CH.reportdoc.list, () => reportDocService.list())
  handle(CH.reportdoc.create, (payload) => reportDocService.create(payload.name, payload.doc), zReportDocCreate)
  handle(CH.reportdoc.update, (payload) => reportDocService.update(payload.id, { name: payload.name, doc: payload.doc, channels: payload.channels, cronExpr: payload.cronExpr, scheduleArmed: payload.scheduleArmed }), zReportDocUpdate)
  handle(CH.reportdoc.remove, ({ id }) => reportDocService.remove(id), zIdPayload)

  // AI 结论叙述：主进程取数 → 白名单校验 → 回填结论（level 告知渲染层 AI 是否生效）
  handle(
    CH.reportdoc.generateNarration,
    async ({ id, sectionIndex }) => reportDocNarration.generate(id, sectionIndex),
    zReportDocNarration
  )

  // 内容级导出 PDF：渲染层把报告内容（含取数结果与图表配置）构建成自包含 HTML，
  // 主进程用隐藏窗口加载渲染（echarts 真实出图）后对**该窗口** printToPDF ——
  // 分页打印的是报告本体，与用户当前屏幕内容无关（旧实现打印主窗口 = 截图式导出）。
  handle(CH.reportdoc.exportPdf, async ({ name, html }) => {
    const owner = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? null
    if (!owner) return null
    // PDF 与 HTML 共用内联：隐藏窗口里 window.echarts 必须存在，图表才会真实出图
    const finalHtml = inlineEcharts(html)
    const { tmpFile, cleanup } = await writeTempHtml(finalHtml)
    let pdfWin: BrowserWindow | null = null
    try {
      pdfWin = new BrowserWindow({
        show: false,
        width: 1200,
        height: 1600,
        webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true }
      })
      await pdfWin.loadFile(tmpFile)
      // 等图表渲染稳定（echarts init + 动画已关）
      await new Promise((r) => setTimeout(r, 600))
      const buffer = pdfWin.webContents.isCrashed()
        ? null
        : await pdfWin.webContents.printToPDF({
            printBackground: true,
            margins: { top: 0.4, bottom: 0.4, left: 0.4, right: 0.4 }
          })
      if (!buffer || buffer.byteLength === 0) return null
      return await saveBuffer(owner, name, 'pdf', buffer)
    } finally {
      pdfWin?.destroy()
      await cleanup()
    }
  }, zReportDocExportPdf)

  // 内容级导出交互 HTML：自包含单文件直接落盘（echarts 内联，浏览器打开即真实图表，可悬停/缩放）
  handle(CH.reportdoc.exportHtml, async ({ name, html }) => {
    const owner = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? null
    if (!owner) return null
    const finalHtml = inlineEcharts(html)
    return await saveBuffer(owner, name, 'html', Buffer.from(finalHtml, 'utf8'))
  }, zReportDocExportHtml)

  // 生成并推送一次（与定时调度同一管道）
  handle(
    CH.reportdoc.generate,
    ({ id, trigger }) => generateDocRun(id, trigger === 'cron' ? 'cron' : 'manual'),
    zReportDocGenerate
  )
  handle(CH.reportdoc.runs, ({ reportDocId, limit }) => listDocRuns(reportDocId, limit), zReportDocRuns)
  handle(CH.reportdoc.push, ({ runId }) => repushDocRun(runId), zReportDocPush)
  handle(CH.reportdoc.testWebhook, ({ url }) => testWebhook(url), zReportDocTestWebhook)

  // AI 一键生成报告草稿：入参数据源，出初稿（不落库；前端补默认渠道后走 create）
  handle(CH.reportdoc.draft, ({ sourceId }) => generateReportDraft(sourceId), zReportDocDraft)
}
