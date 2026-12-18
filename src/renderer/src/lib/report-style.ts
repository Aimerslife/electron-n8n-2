/**
 * 渲染层入口 —— 实现已下沉到 `@shared/report/report-style`。
 *
 * 下沉原因：预览（渲染层）与导出/推送（主进程）必须共用同一套尺寸默认值、
 * 背景拟合与 CSS 变量，任一侧各写一套都会「预览与导出不一致」。
 */
export * from '@shared/report/report-style'
