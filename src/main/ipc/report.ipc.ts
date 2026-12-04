import { CH } from '@shared/channels'
import {
  zIdPayload,
  zReportCreate,
  zReportUpdate,
  zReportGenerate,
  zReportRuns,
  zReportPush,
  zReportTestWebhook
} from '@shared/schemas'
import { handle } from './handle'
import {
  createReport,
  generateReport,
  listReportRuns,
  listReports,
  removeReport,
  repushRun,
  testWebhook,
  updateReport
} from '../services/report.service'

/** M9 AI 数据分析报告 IPC */
export function registerReportIpc(): void {
  handle(CH.report.list, () => listReports())
  handle(CH.report.create, (payload) => createReport(payload), zReportCreate)
  handle(CH.report.update, (payload) => updateReport(payload), zReportUpdate)
  handle(CH.report.remove, ({ id }) => removeReport(id), zIdPayload)
  handle(
    CH.report.generate,
    ({ id, trigger }) => generateReport(id, trigger === 'cron' ? 'cron' : 'manual'),
    zReportGenerate
  )
  handle(CH.report.runs, ({ reportId, limit }) => listReportRuns(reportId, limit), zReportRuns)
  handle(CH.report.push, ({ runId }) => repushRun(runId), zReportPush)
  handle(CH.report.testWebhook, ({ url }) => testWebhook(url), zReportTestWebhook)
}
