import type { NodeExecutor } from '../registry'
import { clampBackground, clampScale, clampViewportWidth, renderToPngFile } from '../html2png-core'

/**
 * HTML 转图片（render.html2png）节点执行器。
 *
 * 渲染能力在 `html2png-core.ts`（离屏 BrowserWindow 是主进程能力，沙盒子进程
 * 是纯 Node 环境）；本执行器只负责节点语义：取 HTML → 渲染 → 落盘 → 输出。
 * 同一份核心也通过脚本沙盒的 `html2png()` 内建 API 暴露给 JS 数据加工脚本。
 *
 * 典型管线：JS 数据加工节点产出 { res: { html } } → 本节点转 PNG → 下游发文件/上传。
 */

/** 从上游值里提取 HTML：字符串直通；{ html } 或脚本节点常见的 { res: { html } } 自动解包 */
function extractHtml(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) return value
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>
    if (typeof obj.html === 'string' && obj.html.trim()) return obj.html
    const res = obj.res
    if (res && typeof res === 'object') {
      const html = (res as Record<string, unknown>).html
      if (typeof html === 'string' && html.trim()) return html
    }
  }
  return null
}

export const html2ImageExecutor: NodeExecutor = {
  type: 'render.html2png',

  validate(node) {
    const scale = Number(node.config.scale ?? 2)
    if (Number.isNaN(scale) || scale < 1 || scale > 4) return ['缩放倍数必须是 1~4 的数字']
    const width = Number(node.config.width ?? 1280)
    if (Number.isNaN(width) || width < 100 || width > 8000) return ['视口宽度必须是 100~8000 的数字']
    return []
  },

  async run(ctx, node) {
    // HTML 来源：节点内联优先，其次上游输入（字符串 / { html } / { res: { html } }）
    const inline = typeof node.config.html === 'string' ? node.config.html.trim() : ''
    const html = inline || extractHtml(ctx.inputs.input)
    if (!html) {
      throw new Error('没有可渲染的 HTML：请在节点里填写 HTML，或让上游产出 HTML 字符串 / { html } / { res: { html } }')
    }

    const out = await renderToPngFile({
      html,
      viewportWidth: clampViewportWidth(node.config.width),
      scale: clampScale(node.config.scale),
      background: clampBackground(node.config.background),
      downloadDir: ctx.downloadDir,
      signal: ctx.signal,
      onLog: (message) => ctx.logger(message)
    })
    return { ...out }
  }
}
