import type { NodeExecutor } from '../registry'

/**
 * 人工介入执行器（P2 开放）：流程到这里挂起，等运行面板上的用户操作。
 *
 * 典型场景（文档 R3）：登录态过期 / 验证码 / 风控弹窗 —— 用户在内嵌浏览器
 * 里人工处理完，回到运行卡片点「确认」，流程从「确认」出口继续；点「拒绝」
 * 或等待超时则走「拒绝」出口，供流程编排兜底分支。
 *
 * 输出语义与 flow.branch 同构：`__active` 告诉引擎本次命中哪个出口，
 * 分支剪枝由引擎负责。等待本身不占 runner 的节点超时（本节点不配 timeoutMs）。
 */
export const manualConfirmExecutor: NodeExecutor = {
  type: 'manual.confirm',

  validate(node) {
    return String(node.config.prompt ?? '').trim() ? [] : ['提示文案不能为空']
  },

  async run(ctx, node) {
    if (!ctx.manual) {
      // 「发送测试」等旁路路径没有运行服务桥：直接报错，避免流程卡死在假挂起
      throw new Error('当前运行方式不支持人工介入，请通过「运行」发起后使用')
    }

    const prompt = String(node.config.prompt ?? '').trim()
    const minutes = Number(node.config.timeoutMinutes ?? 30)
    const timeoutMs = Number.isFinite(minutes) && minutes > 0 ? Math.round(minutes * 60_000) : 0
    const requireNote = node.config.requireNote === true

    ctx.logger('等待人工处理…')
    const response = await ctx.manual.waitFor({ prompt, requireNote, timeoutMs })

    const route = response.action === 'confirm' ? 'confirm' : 'reject'
    const actionLabel = route === 'confirm' ? '人工确认' : '人工拒绝'
    ctx.logger(response.note ? `${actionLabel}：${response.note}` : actionLabel)
    return { [route]: { prompt, note: response.note ?? '' }, __active: [route] }
  }
}
