import type { NodeExecutor } from '../registry'
import { runInSandbox } from '../sandbox'

/** M8 数据加工流：Monaco 编写 → 沙盒执行 → return 值即输出 */
export const scriptExecutor: NodeExecutor = {
  type: 'script.js',

  validate(node) {
    const code = String(node.config.code ?? '')
    if (!code.trim()) return ['脚本内容不能为空']
    return []
  },

  async run(ctx, node) {
    const code = String(node.config.code ?? '')
    const timeoutMs = Number(node.config.timeoutMs ?? 0) || ctx.defaultTimeoutMs

    const result = await runInSandbox({
      code,
      input: ctx.inputs.input ?? null,
      timeoutMs,
      onLog: (level, message) => ctx.logger(message, { level })
    })

    if (!result.ok) {
      const error = new Error(result.error ?? '脚本执行失败')
      if (result.stack) error.stack = result.stack
      throw error
    }

    return { result: result.value }
  }
}
