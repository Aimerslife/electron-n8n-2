import type { NodeExecutor } from '../registry'
import { runInSandbox } from '../sandbox'
import { readDataSourceById } from '../../services/datasource.service'

/**
 * M8 数据加工流：Monaco 编写 → 沙盒执行 → return 值即输出。
 *
 * 数据源读取内置在这里：节点配置了 dataSourceId 就先读一次，把结果作为脚本变量
 * `source` 暴露出去（未配置时为 null）。这样「取数 + 加工」是同一环，
 * 不必在流程里多加一个只负责搬运的 datasource.read 节点。
 */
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
    const dataSourceId = String(node.config.dataSourceId ?? '').trim()
    const maxRows = Math.max(0, Number(node.config.maxRows ?? 0) || 0)
    // 0 = 不限制（node-spec 提示语义）；沙盒内会再 clamp 到硬上限
    const memoryMb = Math.max(0, Number(node.config.memoryMb ?? 0) || 0)

    let source: unknown = null
    if (dataSourceId) {
      source = await readDataSourceById(dataSourceId, maxRows)
      const count = Array.isArray(source) ? source.length : 1
      ctx.logger(`数据源读取完成：${count} 条数据`)
    }

    const result = await runInSandbox({
      code,
      input: ctx.inputs.input ?? null,
      source,
      timeoutMs,
      memoryMb,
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
