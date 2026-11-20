/**
 * 沙盒脚本的数据根分配：把「工作流入参」与「本节点最近的数据」绑到
 * `input` / `run` 两个名字上（模板层同规则，见 template.ts）。
 *
 * 语义全工作流统一（v18 起，不再按工作流类型分轨）：
 *  - `input` = 工作流入参（整条工作流全局可见，含循环体）；
 *  - `run` = 本节点最近的数据（端口值 → 上游完整输出兜底；循环体首节点是迭代项）；
 *  - `$item` = 循环体内的当前迭代项（体外为 null）。
 *
 * 为什么集中在这里：页面工作流、数据加工流、请求流共用一套执行器，
 * 六个 `runInSandbox` 调用点若各写一遍，改一次语义就要找六处，必然走样。
 */
import type { RunContext } from './registry'

export interface ScriptRoots {
  /** 脚本里的 `input` */
  input: unknown
  /** 脚本里的 `run` */
  run: unknown
  /** 脚本里的 `$item` */
  item: unknown
  /** 脚本里的 `$index`（循环轮次，0 基；非循环体为 null） */
  index: number | null
  /** 脚本里的 `env`（工作流环境变量表，与 `{{env.KEY}}` 同一份） */
  env: Record<string, string>
}

/**
 * `run` 根的取值视图（模板层与脚本层共用）：
 *
 * - 作用域内已执行节点的输出累积在 `ctx.runScope`（同名后写覆盖，像局部变量）；
 * - **直接上游输出优先**：它是最近一次写入，覆盖累积里的同名字段；
 * - 非对象上游（数组 / 标量）时 `run` 就是该值本身（`items: 'run'` 这类旧用法不变）；
 * - 循环体子图的 runScope 从迭代项重新开始（外层 run 不可见，见 RunGraphOptions.runSeed）。
 *
 * @param payload 本节点最近的数据（默认 input 端口值 → 上游完整输出兜底）
 */
export function runView(ctx: RunContext, payload?: unknown): unknown {
  const upstream =
    payload !== undefined ? payload : (ctx.inputs.input ?? ctx.inputFallbacks?.input ?? null)
  const scope = ctx.runScope
  if (!scope) return upstream ?? null
  if (upstream && typeof upstream === 'object' && !Array.isArray(upstream)) {
    return { ...scope, ...(upstream as Record<string, unknown>) }
  }
  return upstream ?? scope
}

/**
 * @param payload 本节点最近的数据（上游输出）。默认取 input 端口值，
 * 取不到时回退到该端口的上游完整输出（连线收窄的兜底）。
 */
export function scriptRoots(
  ctx: RunContext,
  payload: unknown = ctx.inputs.input ?? ctx.inputFallbacks?.input ?? null
): ScriptRoots {
  return {
    input: ctx.runInput ?? null,
    run: runView(ctx, payload) ?? null,
    item: ctx.item ?? null,
    index: typeof ctx.itemIndex === 'number' ? ctx.itemIndex : null,
    env: ctx.env ?? {}
  }
}
