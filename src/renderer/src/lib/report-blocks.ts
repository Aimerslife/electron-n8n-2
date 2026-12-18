/**
 * 渲染层入口 —— 实现已下沉到 `@shared/report/report-blocks`。
 *
 * 区别：图表主题由调用方传入（`ctx.theme`）。渲染侧传 `readBoardTheme()` 跟随应用主题；
 * 主进程推送/导出不传，缺省走 `EXPORT_LIGHT_THEME`（纸张白底，与导出 PDF 观感一致）。
 */
export * from '@shared/report/report-blocks'
