import type { NodeExecutor, RunContext } from '../registry'
import { runInSandbox } from '../sandbox'
import { runView } from '../data-roots'

/**
 * 沙盒里可见的变量快照：剥掉 `__` 开头的引擎内部键（浏览器会话 id 之类）。
 *
 * 「设置变量」（flow.vars）写进 ctx.vars 的值要能被条件分支 / 循环表达式判断，
 * 就得按快照传进沙盒 —— 沙盒是独立子进程，不共享 ctx。
 */
function sandboxVars(ctx: RunContext): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(ctx.vars)) {
    if (!key.startsWith('__')) out[key] = value
  }
  return out
}

/**
 * 控制节点（条件 / 循环）的全局数据根，与引用语义规格对齐：
 *  - 项目画布顶层：`input` = 连线喂入的数据 —— 画布上游工作流传入的就是全局数据
 *    （与工作流节点的子图 `input` = 连线数据同规则）。取完整上游输出（inputFallbacks）
 *    优先：画布连线会按 sourceHandle 收窄端口，而用户写 `input.result.order_list`
 *    期望按上游工作流的完整输出取路径；
 *  - 工作流内部：`input` = 图级工作流入参（workflowInput）。
 * `run` 恒为连线喂入的端口值（旧写法兼容别名）。
 */
function controlRoots(ctx: RunContext, payload: unknown): { input: unknown; run: unknown } {
  const input = ctx.topLevelCanvas ? (ctx.inputFallbacks?.input ?? payload) : (ctx.runInput ?? null)
  // `run` 与脚本节点同一套作用域视图：控制节点的表达式也要能读到
  // 「本图内已执行节点的累积输出」（同名后写覆盖），而不是只有直接上游 ——
  // 循环体内的条件分支判断前序节点算出的字段，就是靠这一条。
  return { input: input ?? null, run: runView(ctx, payload) ?? null }
}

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

    // 分支出口要原样往下传「本节点最近的数据」（含连线收窄的上游完整输出兜底）
    const payload = ctx.inputs.input ?? ctx.inputFallbacks?.input ?? null
    // input=全局数据（画布=连线喂入 / 工作流=入参）、run=连线数据
    const roots = controlRoots(ctx, payload)

    const result = await runInSandbox({
      code: `return Boolean(${expression})`,
      input: roots.input,
      run: roots.run,
      // 表达式里可以直接判断 {{vars.x}} 写进去的值（如 vars.status === '待审批'）
      vars: sandboxVars(ctx),
      // 条件表达式支持 $Global.x（其他工作流暴露的运行级全局变量）
      global: ctx.globals,
      timeoutMs,
      signal: ctx.signal,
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

    // 分支只负责判断，数据要「直接流过」：把本节点收到的完整上游旁挂在 __upstream，
    // 引擎取走后作为下游端口的完整输出兜底（inputFallbacks）——下游的 input.* 引用
    // 与「不经过分支直连」完全一致，不会被出口键（true/false）包一层。
    const fullUpstream = ctx.inputFallbacks?.input ?? payload
    return { [route]: payload, __active: [route], __upstream: fullUpstream }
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
    // 常见误填：把工作流节点的 {{run.x}} 模板语法带进沙盒表达式 ——
    // 这里是纯 JS 求值（input=全局数据、run=连线喂入的数据），花括号会直接语法错误，提前给出可读提示
    if (expression.includes('{{')) {
      throw new Error(
        `数组表达式是 JS 表达式，不要用 {{ }} 模板语法：请写「${expression.replace(/\{\{|\}\}/g, '').trim()}」`
      )
    }
    const payload = ctx.inputs.input ?? ctx.inputFallbacks?.input ?? null
    const roots = controlRoots(ctx, payload)
    // 表达式引用的那个名字确认为空时，提前把排查方向说清楚：
    // 否则必然抛 TypeError（reading 'x' of null），报错完全看不出是数据没接上
    if (
      (roots.run === null || roots.run === undefined) &&
      /\brun\b/.test(expression)
    ) {
      throw new Error(
        '循环没有可迭代的数据（run 为空）：请把上游数据源连到本节点；表达式里的 run 是连线喂入的数据，全局数据请用 input'
      )
    }
    if ((roots.input === null || roots.input === undefined) && /\binput\b/.test(expression)) {
      throw new Error('循环没有可迭代的数据（input 为空）：请把上游数据源连到本节点，或检查本次运行的输入数据')
    }
    const configured = Number(node.config.timeoutMs ?? 0)
    const timeoutMs = configured > 0 ? configured : Math.min(ctx.defaultTimeoutMs, 5000)

    const result = await runInSandbox({
      code: `return (${expression})`,
      input: roots.input,
      run: roots.run,
      vars: sandboxVars(ctx),
      // 循环数据表达式支持 $Global.x（如 items: $Global.orderList）
      global: ctx.globals,
      timeoutMs,
      signal: ctx.signal,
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
