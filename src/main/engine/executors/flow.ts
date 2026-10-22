import type { NodeExecutor } from '../registry'
import { runInSandbox } from '../sandbox'

/**
 * 条件分支执行器。
 *
 * 只做一件事：对 `expression` 求值，然后通过 `__active` 告诉引擎「本次命中了哪个出口」。
 * 跳过的分支由引擎（runner）负责整段剪掉 —— 执行器拿不到图，也不该关心图。
 */
export const branchExecutor: NodeExecutor = {
  type: 'flow.branch',

  validate(node) {
    const expression = String(node.config.expression ?? '').trim()
    if (!expression) return ['条件表达式不能为空']
    return []
  },

  async run(ctx, node) {
    const expression = String(node.config.expression ?? '').trim()
    const configured = Number(node.config.timeoutMs ?? 0)
    const timeoutMs = configured > 0 ? configured : Math.min(ctx.defaultTimeoutMs, 5000)

    // 上游完整输出优先：分支经常要看 {{input.xxx}} 里的任意字段
    const payload = ctx.inputs.input ?? ctx.inputFallbacks?.input ?? null

    const result = await runInSandbox({
      code: `return Boolean(${expression})`,
      input: payload,
      timeoutMs,
      onLog: (level, message) => ctx.logger(message, { level })
    })

    if (!result.ok) {
      const error = new Error(`条件求值失败：${result.error ?? '未知错误'}`)
      if (result.stack) error.stack = result.stack
      throw error
    }

    const matched = Boolean(result.value)
    const route = matched ? 'true' : 'false'
    ctx.logger(matched ? '条件成立，走「满足」分支' : '条件不成立，走「不满足」分支', {
      expression
    })

    return { [route]: payload, __active: [route] }
  }
}

/**
 * 循环执行器只负责「把数组求出来」，真正的迭代由引擎做。
 *
 * 为什么不在执行器里迭代：执行器拿不到图，也不该拿 —— 循环体是一个子图，
 * 需要按拓扑重跑 N 次；让引擎统一调度才能复用暂停/停止、事件与失败语义。
 */
export const loopExecutor: NodeExecutor = {
  type: 'flow.loop',

  validate(node) {
    if (!String(node.config.items ?? '').trim()) return ['数组表达式不能为空']
    return []
  },

  async run(ctx, node) {
    const expression = String(node.config.items ?? '').trim()
    const payload = ctx.inputs.input ?? ctx.inputFallbacks?.input ?? null
    const configured = Number(node.config.timeoutMs ?? 0)
    const timeoutMs = configured > 0 ? configured : Math.min(ctx.defaultTimeoutMs, 5000)

    const result = await runInSandbox({
      code: `return (${expression})`,
      input: payload,
      timeoutMs,
      onLog: (level, message) => ctx.logger(message, { level })
    })

    if (!result.ok) {
      const error = new Error(`循环数据求值失败：${result.error ?? '未知错误'}`)
      if (result.stack) error.stack = result.stack
      throw error
    }

    if (!Array.isArray(result.value)) throw new Error('数组表达式的结果不是数组')

    const maxIterations = Number(node.config.maxIterations ?? 0) || 100
    if (result.value.length > maxIterations) {
      throw new Error(`待循环数据有 ${result.value.length} 项，超过最大迭代次数 ${maxIterations}`)
    }

    ctx.logger(`循环共 ${result.value.length} 项`)
    return { items: result.value, count: result.value.length }
  }
}
