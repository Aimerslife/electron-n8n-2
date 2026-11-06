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
    // 常见误填：把工作流节点的 {{input.x}} 模板语法带进沙盒表达式 ——
    // 这里是纯 JS 求值（input 即上游完整输出），花括号会直接语法错误，提前给出可读提示
    if (expression.includes('{{')) {
      throw new Error(
        `数组表达式是 JS 表达式，不要用 {{ }} 模板语法：请写「${expression.replace(/\{\{|\}\}/g, '').trim()}」`
      )
    }
    const payload = ctx.inputs.input ?? ctx.inputFallbacks?.input ?? null
    if (
      (payload === null || payload === undefined) &&
      /\binput\b/.test(expression)
    ) {
      // 表达式引用了 input 而它确认为空：必然抛 TypeError（reading 'x' of null），
      // 把排查方向提前说清楚。常量表达式（如测试用的字面量数组）不引用 input，不拦。
      throw new Error(
        '循环没有可迭代的数据（input 为空）：请在项目画布中把上游数据源连到本节点，或从编排上下文进入测试运行；表达式里的 input 即上游节点的完整输出'
      )
    }
    const configured = Number(node.config.timeoutMs ?? 0)
    const timeoutMs = configured > 0 ? configured : Math.min(ctx.defaultTimeoutMs, 5000)

    const result = await runInSandbox({
      code: `return (${expression})`,
      input: payload,
      timeoutMs,
      onLog: (level, message) => ctx.logger(message, { level })
    })

    // 求值失败时回退运行级输入重试：根层「打开页面」这类上游节点接入后，
    // input 变成上游输出（如 goto 的 {url}），items 表达式引用的运行输入
    // 字段（如 input.result.imgList）会取空 —— 与 template.ts 的 runInput
    // 兜底语义对齐：数据来自运行输入，导航等动作节点不该「遮住」它。
    let finalResult = result
    if (!result.ok && ctx.runInput !== undefined && ctx.runInput !== payload) {
      finalResult = await runInSandbox({
        code: `return (${expression})`,
        input: ctx.runInput,
        timeoutMs,
        onLog: (level, message) => ctx.logger(message, { level })
      })
    }

    if (!finalResult.ok) {
      const error = new Error(`循环数据求值失败：${finalResult.error ?? '未知错误'}`)
      if (finalResult.stack) error.stack = finalResult.stack
      throw error
    }

    if (!Array.isArray(finalResult.value)) throw new Error('数组表达式的结果不是数组')

    const maxIterations = Number(node.config.maxIterations ?? 0) || 100
    if (finalResult.value.length > maxIterations) {
      throw new Error(`待循环数据有 ${finalResult.value.length} 项，超过最大迭代次数 ${maxIterations}`)
    }

    ctx.logger(`循环共 ${finalResult.value.length} 项`)
    return { items: finalResult.value, count: finalResult.value.length }
  }
}
