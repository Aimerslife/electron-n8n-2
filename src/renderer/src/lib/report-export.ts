/**
 * 渲染层入口 —— 实现已下沉到 `@shared/report/report-export`。
 *
 * 下沉原因：定时推送（主进程）也要把报告渲染成 HTML 再转 PDF/图片，
 * 与手动「导出 PDF / 导出 HTML」必须是同一份 HTML 构建器。
 */
export * from '@shared/report/report-export'
