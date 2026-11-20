import { readFile, writeFile } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import { BrowserWindow, dialog } from 'electron'
import { CH } from '@shared/channels'
import type { LogQuery } from '@shared/api'
import type { RunRecord } from '@shared/types'
import {
  zIdPayload,
  zLogExport,
  zLogQuery,
  zManualRespond,
  zPathPayload,
  zRemoveRuns,
  zRunIdPayload,
  zStartRun
} from '@shared/schemas'
import { handle } from './handle'
import { runService } from '../services/run.service'
import { runDao } from '../store/dao/run.dao'
import { workflowService } from '../services/workflow.service'
import { getSettings } from '../services/config.service'
import { truncateForLogSafe } from '../engine/log-truncate'

/** 截图预览的体积上限：超过它说明文件不对（截图 PNG 通常在几百 KB） */
const MAX_SCREENSHOT_BYTES = 12 * 1024 * 1024
/** 单次导出的记录上限：日志中心是万级数据，无上限导出会一次性把主进程内存顶起来 */
const MAX_EXPORT_ROWS = 5000

/**
 * IPC 查询参数 → DAO 参数。
 * 三态 isTest 的语义必须在这里收口：`undefined` = 默认排除测试运行，`null` = 全部。
 */
function toDaoFilters(query: LogQuery, limit: number, offset: number) {
  return {
    status: query.status,
    trigger: query.trigger,
    workflowId: query.workflowId,
    projectId: query.projectId,
    keyword: query.keyword,
    from: query.from,
    to: query.to,
    onlyFailures: query.onlyFailures,
    isTest: query.isTest === undefined ? false : query.isTest,
    limit,
    offset
  }
}

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return ''
  const text = String(value)
  // 引号、逗号、换行都必须整体加引号，否则一行记录会被拆成多列/多行
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

function toCsv(records: RunRecord[]): string {
  const header = [
    'id',
    'project',
    'workflow',
    'trigger',
    'status',
    'isTest',
    'startedAt',
    'endedAt',
    'durationMs',
    'peakMemoryMb',
    'error'
  ]
  const lines = [header.join(',')]
  for (const record of records) {
    lines.push(
      [
        record.id,
        record.projectName ?? '',
        record.workflowName ?? '',
        record.trigger,
        record.status,
        record.isTest ? '1' : '0',
        record.startedAt,
        record.endedAt ?? '',
        record.durationMs ?? '',
        record.peakMemoryMb ?? '',
        record.error?.message ?? ''
      ]
        .map(csvCell)
        .join(',')
    )
  }
  // BOM：Excel 直接双击打开 UTF-8 CSV 时不会把中文变成乱码
  return `\ufeff${lines.join('\r\n')}`
}

function stamp(): string {
  const now = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(
    now.getHours()
  )}${pad(now.getMinutes())}`
}

export function registerRunIpc(): void {
  handle(CH.run.start, (payload) => runService.start(payload), zStartRun)

  handle(CH.run.stop, ({ runId }) => runService.stop(runId), zRunIdPayload)

  handle(CH.run.pause, ({ runId }) => runService.pause(runId), zRunIdPayload)

  handle(CH.run.resume, ({ runId }) => runService.resume(runId), zRunIdPayload)

  // 人工介入响应（manual.confirm 挂起后的确认 / 拒绝）
  handle(
    CH.run.manualRespond,
    ({ runId, nodeKey, action, note }) => {
      runService.respond(runId, nodeKey, action, note)
    },
    zManualRespond
  )

  handle(CH.run.instances, () => runService.instances())

  handle(CH.run.previewScript, ({ id }) => workflowService.previewScript(id), zIdPayload)

  handle(
    CH.log.list,
    (payload) => {
      const query = payload ?? {}
      return runDao.query({
        status: query.status,
        trigger: query.trigger,
        workflowId: query.workflowId,
        projectId: query.projectId,
        keyword: query.keyword,
        from: query.from,
        to: query.to,
        onlyFailures: query.onlyFailures,
        /**
         * 三态要分清：`undefined` = 调用方没提 → 按默认排除测试运行；
         * `null` = 显式要求「全部」（含测试运行）。
         * 用 `?? false` 会把 null 一并折成 false，「含测试运行」筛选因此永远失效。
         */
        isTest: query.isTest === undefined ? false : query.isTest,
        limit: query.limit ?? 100,
        offset: query.offset ?? 0
      })
    },
    zLogQuery
  )

  handle(
    CH.log.detail,
    ({ runId }) => {
      const record = runDao.get(runId)
      if (!record) return null
      // 存量巨条目防护：历史版本裸存的 context 单条实测 23MB，整体走 IPC 序列化
      // 会卡主进程数百 ms。新写入已在 run.service 截断，这里是老数据兜底
      //（叶子截断保结构，「本次产出/上游数据」面板的拖引用不受影响）。
      // record.context 与 events[].payload 都是面板/试运行的功能数据源，不打码。
      if (record.context) {
        record.context = truncateForLogSafe(record.context) as Record<string, unknown>
      }
      const events = runDao
        .events(runId)
        .map((e) => (e.payload ? { ...e, payload: truncateForLogSafe(e.payload) } : e))
      return { record, events }
    },
    zRunIdPayload
  )

  handle(
    CH.log.remove,
    ({ runIds }) => {
      runDao.remove(runIds)
    },
    zRemoveRuns
  )

  handle(CH.log.clear, () => {
    const removed = runDao.clear()
    return { removed }
  })

  /** 日志保留策略的手动触发（设置页「立即清理」）：无参通道，不需要校验器 */
  handle(CH.log.prune, () => {
    const settings = getSettings()
    return { removed: runDao.prune(settings.logRetentionDays, settings.logRetentionCount) }
  })

  /**
   * 读取失败截图，返回 data URL 供 <img> 直接显示。
   *
   * 为什么不用 file:// 或自定义协议：生产环境 CSP 只允许 `img-src 'self' data: blob:`，
   * 而放宽 CSP 给任意本地文件铺路的代价比这条受限通道大得多。
   *
   * 安全约束（必须有）：只允许「工作空间 / 下载目录」内的图片文件 ——
   * 否则这个通道就成了渲染层的任意文件读取原语。
   */
  handle(
    CH.log.screenshot,
    async ({ path }) => {
      const settings = getSettings()
      const target = resolve(path)
      const roots = [settings.workspaceDir, settings.downloadDir].map((dir) => resolve(dir))
      const inside = roots.some((root) => target === root || target.startsWith(root + sep))
      if (!inside) throw new Error('该路径不在工作空间或下载目录内，已拒绝读取')
      if (!/\.(png|jpe?g|webp)$/i.test(target)) throw new Error('只支持读取图片文件（png / jpg / webp）')

      const buffer = await readFile(target)
      if (buffer.byteLength > MAX_SCREENSHOT_BYTES) throw new Error('截图文件过大，无法预览')
      const ext = target.slice(target.lastIndexOf('.') + 1).toLowerCase()
      const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg'
      return { dataUrl: `data:${mime};base64,${buffer.toString('base64')}` }
    },
    zPathPayload
  )

  handle(CH.log.samples, ({ runId }) => runDao.samples(runId), zRunIdPayload)

  /**
   * 导出当前筛选结果（S5 的「M10 完善：导出」）。
   * 与列表共用同一套筛选条件，用户在界面上看到的范围就是导出的范围。
   */
  handle(
    CH.log.export,
    async (payload) => {
      const format = payload.format ?? 'csv'
      const { items } = runDao.query(toDaoFilters(payload, MAX_EXPORT_ROWS, 0))

      const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? null
      const options = {
        title: '导出运行日志',
        defaultPath: `flowpilot-logs-${stamp()}.${format}`,
        filters:
          format === 'csv'
            ? [{ name: 'CSV', extensions: ['csv'] }]
            : [{ name: 'JSON', extensions: ['json'] }]
      }
      const result = win
        ? await dialog.showSaveDialog(win, options)
        : await dialog.showSaveDialog(options)
      if (result.canceled || !result.filePath) return null

      const content =
        format === 'csv' ? toCsv(items) : JSON.stringify(items, null, 2)
      await writeFile(result.filePath, content, 'utf8')
      return result.filePath
    },
    zLogExport
  )
}
