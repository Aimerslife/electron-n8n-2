/**
 * 「设置变量」执行器 —— 把上游数据 / 页面数据收进本次运行的变量表。
 *
 * 解决的问题：数据在链路上只能「一跳」存活。`browser.goto`、`click` 这类动作节点
 * 只输出自己的结果，提取到的页面文本在下游第二个节点就取不到了；而本次运行的输入
 * （编排上游传进来的订单号等）靠工作流入参 `input`（RunContext.runInput）全程可见，页面数据
 * 却没有同等机制。这个节点把两者按模板写进 `RunContext.vars`，之后任意节点写
 * `{{vars.键名}}` 就能取到 —— 变量的生命期是整次运行（循环体与循环节点共用同一份
 * 变量表，见 runner 的 sharedVars）。
 *
 * 为什么用模板而不是沙盒表达式：
 *  - 这个节点做的是「搬运」而不是「计算」，模板语法与其余节点的配置完全一致
 *    （`{{run.x}}` / `{{input.x}}` / `{{vars.x}}` / `{{env.X}}`），用户不用学第二套语法；
 *  - 沙盒是独立子进程 + JSON 序列化，把整个运行上下文（含浏览器会话）搬进去
 *    既慢又要过滤内部键，收益不成正比。
 */
import type { NodeExecutor, RunContext } from '../registry'
import type { WorkflowNode } from '@shared/types'
import { lookup, resolveTemplate, unresolvedTemplates } from '../template'

/**
 * 变量名只允许字母 / 数字 / 下划线，且不以数字开头。
 *
 * 这不是洁癖而是引用语法限制：template.ts 的占位符正则是 `[a-zA-Z0-9_.]+`，
 * 带 `-`、`$`、空格的键名写不进 `{{vars.xxx}}`，设了也取不到 —— 与其让用户
 * 在运行时看到「取不到值」，不如在配置阶段直接拦下来。
 */
const KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

/** 一个值「只由一个占位符构成」：此时保留原始类型，而不是字符串化 */
// 与 template.ts 的根路径字符类保持一致：$Global.x 这类整值占位必须保留原始类型（数组/对象）
const ONLY_PLACEHOLDER = /^\s*\{\{\s*([a-zA-Z0-9_.$]+)\s*\}\}\s*$/

/** 引擎内部键前缀（如 `__browserSessionId`）：既不允许用户覆盖，也不对外输出 */
const RESERVED_PREFIX = '__'

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 递归替换值里的模板。
 *
 * 与 resolveTemplate 的差别只有一处、但很关键：整值就是一个占位符时返回**原值**。
 * 页面提取的多列文本是数组、属性值可能是数字，若统一走 resolveTemplate 会被
 * JSON.stringify 成字符串（`"[\"a\",\"b\"]"`），下游再想当数组遍历就废了。
 */
function resolveValue(value: unknown, ctx: RunContext, unresolved: Set<string>): unknown {
  if (typeof value === 'string') {
    const only = value.match(ONLY_PLACEHOLDER)
    if (only) {
      const resolved = lookup(only[1], ctx)
      // 取不到就原样保留（与 resolveTemplate 一致）：变量表里能直接看到未解析的引用，
      // 比悄悄写成 null 好排查
      if (resolved === undefined) {
        unresolved.add(only[1])
        return value
      }
      return resolved
    }
    for (const path of unresolvedTemplates(value)) {
      if (lookup(path, ctx) === undefined) unresolved.add(path)
    }
    return resolveTemplate(value, ctx)
  }
  if (Array.isArray(value)) return value.map((item) => resolveValue(item, ctx, unresolved))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = resolveValue(item, ctx, unresolved)
    }
    return out
  }
  return value
}

/** 变量表对外快照：剥掉引擎内部键，避免把浏览器会话 id 写进输出与运行记录 */
function publicVars(vars: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(vars)) {
    if (!key.startsWith(RESERVED_PREFIX)) out[key] = value
  }
  return out
}

function assertKey(key: string): void {
  if (key.startsWith(RESERVED_PREFIX)) {
    throw new Error(`变量名「${key}」以 __ 开头：这是引擎保留前缀，请换一个名字`)
  }
  if (!KEY_PATTERN.test(key)) {
    throw new Error(
      `变量名「${key}」不合法：只能用字母、数字、下划线，且不能以数字开头（{{vars.${key}}} 的引用语法限制）`
    )
  }
}

/** `key=value` 行写法：值里可以随便出现引号、逗号、花括号（页面文本常见） */
function parseLines(raw: string): Array<[string, string]> {
  const rows: Array<[string, string]> = []
  const seen = new Set<string>()
  raw.split(/\r?\n/).forEach((line, index) => {
    const text = line.trim()
    if (!text || text.startsWith('#')) return
    const eq = text.indexOf('=')
    if (eq <= 0) {
      throw new Error(`第 ${index + 1} 行不是 key=value 形式：${text}`)
    }
    const key = text.slice(0, eq).trim()
    if (seen.has(key)) throw new Error(`变量「${key}」在第 ${index + 1} 行重复定义`)
    seen.add(key)
    rows.push([key, text.slice(eq + 1).trim()])
  })
  return rows
}

/** JSON 写法：值可以是嵌套对象 / 数组，键名与值同样会做模板替换 */
function parseJson(raw: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(
      `变量内容不是合法 JSON：${messageOf(error)}。页面文本里带双引号或换行时，改用每行一个 key=value 的写法`,
      { cause: error }
    )
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('JSON 写法必须是一个对象，例如 {"orderNo":"{{run.orderNo}}"}')
  }
  return parsed as Record<string, unknown>
}

/**
 * 解析配置里的变量内容。
 *
 * 两种写法按首字符自动识别：`{` 开头按 JSON，其余按 key=value 行。
 * 为什么不只留一种：行写法对「页面文本」最友好（值里有引号也不会破坏结构），
 * JSON 写法对嵌套结构最友好；两者都想覆盖，而首字符足够区分，不给用户加旋钮。
 */
function collectValues(
  raw: string,
  ctx: RunContext,
  unresolved: Set<string>
): Record<string, unknown> {
  const values: Record<string, unknown> = {}
  // 数组也交给 JSON 解析：报「必须是一个对象」比报「第 1 行不是 key=value」有用
  if (raw.startsWith('{') || raw.startsWith('[')) {
    for (const [key, value] of Object.entries(parseJson(raw))) {
      assertKey(key)
      values[key] = resolveValue(value, ctx, unresolved)
    }
    return values
  }
  for (const [key, value] of parseLines(raw)) {
    assertKey(key)
    values[key] = resolveValue(value, ctx, unresolved)
  }
  return values
}

export const setVarsExecutor: NodeExecutor = {
  type: 'flow.vars',
  validate: (node: WorkflowNode) =>
    String(node.config.payload ?? '').trim() ? [] : ['变量内容不能为空'],

  async run(ctx, node) {
    const raw = String(node.config.payload ?? '').trim()
    if (!raw) throw new Error('变量内容不能为空：请写「key=value」或一个 JSON 对象')

    const unresolved = new Set<string>()
    const values = collectValues(raw, ctx, unresolved)
    const keys = Object.keys(values)
    if (!keys.length) {
      throw new Error('没有解析到任何变量：每行写一个 key=value，或写一个 JSON 对象')
    }

    // 合并语义：同名键覆盖，未提及的变量保留 —— 这就是「设置」与「合并」的同一个动作
    Object.assign(ctx.vars, values)

    if (unresolved.size) {
      ctx.logger(`以下引用没有取到值，已按原文保留：${[...unresolved].join('、')}`, { level: 'warn' })
    }
    ctx.logger(`已设置 ${keys.length} 个变量：${keys.join('、')}`, { values })
    return { values, vars: publicVars(ctx.vars) }
  }
}
