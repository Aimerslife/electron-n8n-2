/**
 * 极简模板替换：`{{input.xxx}}` / `{{vars.xxx}}`。
 *
 * 这是编排数据流的引用语法：上游节点的输出以 `initialInput` 喂给下游首节点的
 * `input` 端口，下游在任意文本配置里写 `{{input.a.b}}` 即可引用。
 * 引擎各执行器（页面流 / 请求流）共用这一份实现，保证语义一致。
 */
import type { RunContext } from './registry'

export function resolveTemplate(template: string, ctx: RunContext): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g, (match, path: string) => {
    const current = lookup(path, ctx)
    if (current === undefined || current === null) return match
    return typeof current === 'string' ? current : JSON.stringify(current)
  })
}

/**
 * 取值：`vars.a.b` 走全局变量，`env.KEY` 走当前环境变量，其余（`input.a.b`）走上游输出。
 * 主路径取不到时回退到该端口的「上游完整输出」（见 RunContext.inputFallbacks）：
 * 画布连线会把 input 收窄成首端口的值，而上游数据面板按完整输出给路径。
 */
function lookup(path: string, ctx: RunContext): unknown {
  const [root, ...rest] = path.split('.')
  if (root === 'vars') return descend(ctx.vars, rest)
  if (root === 'env') return descend(ctx.env, rest)

  const direct = descend(ctx.inputs, [root, ...rest])
  if (direct !== undefined) return direct
  const fallback = ctx.inputFallbacks?.[root]
  if (fallback !== undefined) {
    const alt = descend(fallback, rest)
    if (alt !== undefined) return alt
  }
  /**
   * 运行级输入兜底（最后手段）：动作类节点只输出自己的结果。
   * 页面工作流里「打开页面 → 点击 → 上传」这条链上，订单号 / 文件内容在第二跳
   * 就会消失，用户只能靠假节点来回搬运。这里让 `{{input.xxx}}` 在整个工作流内
   * 都能解析到本次运行的输入；端口值与上游完整输出仍然优先。
   * 只对 input 根路径生效，其余根路径（端口名 / 未知路径）保持原语义。
   */
  if (root === 'input') return descend(ctx.runInput, rest)
  return direct
}

/** 沿路径逐级下钻；中途遇到非对象即视为取不到（保持与旧实现一致的宽松语义） */
function descend(base: unknown, segments: string[]): unknown {
  let current: unknown = base
  for (const key of segments) {
    if (current === null || current === undefined || typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[key]
  }
  return current
}

/** 是否包含模板占位（用于校验放宽：带占位的值要等运行时替换后再检查格式） */
export function hasTemplate(value: string): boolean {
  return /\{\{\s*[a-zA-Z0-9_.]+\s*\}\}/.test(value)
}

/** 返回替换后仍未解析的模板引用，避免把占位符原样发送给远端服务。 */
export function unresolvedTemplates(value: string): string[] {
  return [...value.matchAll(/\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g)].map((match) => match[1])
}
