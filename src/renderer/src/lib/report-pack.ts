/**
 * 渲染层入口 —— 实现已下沉到 `@shared/report/report-pack`。
 *
 * 下沉原因：主进程定时生成报告需要同一份风格包解析（含内置包定义与阴影档位），
 * 否则导出/推送的观感与预览不一致。
 */
export * from '@shared/report/report-pack'
