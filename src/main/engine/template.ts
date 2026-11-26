/**
 * 极简模板替换：`{{input.xxx}}` / `{{run.xxx}}` /
 * `{{vars.xxx}}` / `{{env.KEY}}`。
 *
 * 语义全工作流统一（v18 起不按类型分轨，v19 起移除 entry 根，v20 起移除 out 根）：
 * `input` = 全局数据 —— 工作流入参；项目画布顶层节点则是画布上游喂入的连线数据
 *   （循环体/嵌套工作流内沿用外围那份，见 flow.ts 的 controlRoots 与 runner 的
 *   workflowInput 注入），不随连线收窄变化；
 * `run` = 本节点最近的数据（上游输出；循环体首节点是当前迭代项）。
 *
 * 引擎各执行器共用这一份实现，保证语义一致。
 */
import type { RunContext } from './registry'
import { runView } from './data-roots'

export function resolveTemplate(template: string, ctx: RunContext): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_.$]+)\s*\}\}/g, (match, path: string) => {
    const current = lookup(path, ctx)
    if (current === undefined || current === null) return match
    return typeof current === 'string' ? current : JSON.stringify(current)
  })
}

/**
 * 取值：
 * - `input` = 全局数据。项目画布顶层图：上游完整输出优先（inputFallbacks，不随连线
 *   收窄变化）→ 端口值兜底 → 图级入参兜底；工作流内部：恒为图级入参（画布上游数据
 *   已由 workflow 执行器作为 workflowInput 注入子图，与控制节点 controlRoots 同规则）；
 * - `run` = 本节点最近的数据（端口值 → 上游完整输出兜底，不越级回退到入参）；
 * - `vars` / `env` 与两个主角无关。
 *
 * 兜底顺序的必要性：画布连线会把端口收窄成首端口的值，而上游数据面板按完整输出给路径，
 * 收窄后取不到时回退到上游完整输出（RunContext.inputFallbacks）。
 *
 * 对外导出：`flow.vars` 需要「单个占位符保留原始类型」（数组/对象/数字不被 JSON.stringify
 * 成字符串），而 resolveTemplate 只会返回字符串，所以它直接用这里的原值取值。
 */
export function lookup(path: string, ctx: RunContext): unknown {
  const [root, ...rest] = path.split('.')
  if (root === 'vars') return descend(ctx.vars, rest)
  if (root === 'env') return descend(ctx.env, rest)
  /**
   * `$Global.名字` = 本次运行实例的共享全局变量（HTTP 节点「输出映射暴露」写入）。
   * 同一次运行内所有工作流（含嵌套/循环体/子项目）共享同一份，跨节点免连线引用。
   */
  if (/^\$global$/i.test(root)) return descend(ctx.globals, rest)
  if (root === 'input') {
    // 全局数据：画布顶层 = 连线喂入的上游完整输出优先（inputFallbacks，
    // 不随连线收窄变化），端口收窄值兜底，最后兜图级入参；
    // 工作流内部 = 图级入参（节点间数据走 run 根）。
    if (ctx.topLevelCanvas) {
      const full = descend(ctx.inputFallbacks?.input, rest)
      if (full !== undefined) return full
      const direct = descend(ctx.inputs.input, rest)
      if (direct !== undefined) return direct
    }
    return descend(ctx.runInput, rest)
  }
  /**
   * 最近数据：本节点 input 端口的值（循环体首节点已被引擎换成当前迭代项），
   * 取不到时回退到该端口的上游完整输出（连线收窄的兜底）。
   */
  if (root === 'run') {
    // 作用域变量视图：本图内已执行节点的输出累积（同名后写覆盖），直接上游优先
    const view = runView(ctx)
    const direct = descend(view, rest)
    if (direct !== undefined) return direct
    // 非对象上游（wait 类节点输出布尔、extract 输出行数组）会让 runView 退化成
    // 该值本身、丢掉作用域累积——此时按字段取值必然落空。回退作用域累积再查
    // 一次（如上传节点连在 wait 后面取 {{run.orderNo}} / {{run.img}}）。
    if (rest.length && (!view || typeof view !== 'object' || Array.isArray(view))) {
      const scoped = descend(ctx.runScope, rest)
      if (scoped !== undefined) return scoped
    }
    return descend(ctx.inputFallbacks?.input, rest)
  }
  // 其余根 = 端口名（如 {{status}}），保持宽松语义：端口值 → 上游完整输出
  const direct = descend(ctx.inputs, [root, ...rest])
  if (direct !== undefined) return direct
  const fallback = ctx.inputFallbacks?.[root]
  if (fallback !== undefined) {
    const alt = descend(fallback, rest)
    if (alt !== undefined) return alt
  }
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
  return /\{\{\s*[a-zA-Z0-9_.$]+\s*\}\}/.test(value)
}

/** 返回替换后仍未解析的模板引用，避免把占位符原样发送给远端服务。 */
export function unresolvedTemplates(value: string): string[] {
  return [...value.matchAll(/\{\{\s*([a-zA-Z0-9_.$]+)\s*\}\}/g)].map((match) => match[1])
}
