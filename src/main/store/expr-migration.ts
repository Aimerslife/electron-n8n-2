/**
 * 引用语义 v2 的存量数据迁移：把 `input` 与 `run` 两个引用根互换。
 *
 * 为什么需要它：v2 之前 `input` 指「本节点上游数据」、`run` 指「运行入参」；
 * v2 之后反过来 —— `input` = 工作流入参（全局，含循环体）、`run` = 本节点最近的数据。
 * 语义被整反了，存量配置（模板占位符与沙盒脚本）必须逐条改名，否则老工作流会静默取空。
 *
 * 两类文本分开处理：
 *  - 模板占位符：只交换 `{{...}}` 里的根名，其余字符原样保留；
 *  - 沙盒代码（JS）：交换裸标识符 `input` ↔ `run`。避开 `$item` / `a.input` 这类
 *    属性访问 / 更长标识符（`inputs`、`inputValue` 不动）—— 宁可少改也不误伤。
 *
 * 纯函数、不碰数据库：迁移入口（migrations.ts v16）负责读写行，这里只做文本与结构变换，
 * 便于单测（tests/engine-runner.test.ts）。
 */

/** 模板占位符：`{{ 根.路径 }}`（根/路径字符集与 template.ts 一致） */
const PLACEHOLDER = /\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g

/** 沙盒代码里的裸标识符：前不接 `.`/`$`/单词字符，后不接单词字符 */
const CODE_IDENT = /(?<![.\w$])(input|run)(?![\w$])/g

/** 需要按「JS 代码」处理的节点字段（其余字段一律按模板处理） */
const CODE_FIELDS: Record<string, string[]> = {
  'script.js': ['code'],
  'flow.loop': ['items'],
  'flow.branch': ['expression'],
  'flow.if': ['expression']
}

type Json = Record<string, unknown>

/** 交换单个引用根的语义（其余根原样） */
function swapRoot(path: string): string {
  const parts = path.split('.')
  if (parts[0] === 'input') parts[0] = 'run'
  else if (parts[0] === 'run') parts[0] = 'input'
  else return path
  return parts.join('.')
}

/** 模板文本：只换 `{{...}}` 内的根名，保留原有空格与字面量 */
export function swapTemplateRoots(text: string): string {
  return text.replace(PLACEHOLDER, (match, path: string) => {
    const swapped = swapRoot(path)
    if (swapped === path) return match
    return match.replace(path, swapped)
  })
}

/** 沙盒代码：交换裸标识符 input ↔ run（保留注释/字符串原样，故意不做词法分析） */
export function swapCodeRoots(code: string): string {
  return code.replace(CODE_IDENT, (match) => (match === 'input' ? 'run' : 'input'))
}

/** 递归处理值里的字符串（数组 / 对象逐层下钻） */
function mapStrings(value: unknown, fn: (text: string) => string): unknown {
  if (typeof value === 'string') return fn(value)
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, fn))
  if (value && typeof value === 'object') {
    const out: Json = {}
    for (const [key, item] of Object.entries(value as Json)) out[key] = mapStrings(item, fn)
    return out
  }
  return value
}

function migrateNode(node: Json): void {
  const type = typeof node.type === 'string' ? node.type : ''
  const config = node.config
  if (config && typeof config === 'object' && !Array.isArray(config)) {
    const codeFields = CODE_FIELDS[type] ?? []
    const target = config as Json
    for (const [key, value] of Object.entries(target)) {
      // 循环体子图单独递归（在下面按节点逐条迁移）——
      // 这里再按字符串全量换一次会与递归的结果互相抵消（换了又换回去）
      if (key === 'body' && value && typeof value === 'object' && Array.isArray((value as Json).nodes)) continue
      target[key] = mapStrings(value, codeFields.includes(key) ? swapCodeRoots : swapTemplateRoots)
    }
    // 配置式循环体：`config.body` 是一张子图，里面的节点同样要迁移
    const body = target.body as Json | undefined
    if (body && Array.isArray(body.nodes)) migrateWorkflowGraph(body)
  }
}

/** 迁移一张工作流图（草稿 / 发布快照 / 循环体子图共用） */
export function migrateWorkflowGraph<T extends Json>(graph: T): T {
  const nodes = graph.nodes
  if (Array.isArray(nodes)) {
    for (const node of nodes) {
      if (node && typeof node === 'object') migrateNode(node as Json)
    }
  }
  return graph
}

/** 迁移项目编排画布：控制节点的 items / expression 是沙盒表达式，循环体递归 */
export function migrateProjectCanvas<T extends Json>(canvas: T): T {
  const nodes = canvas.nodes
  if (!Array.isArray(nodes)) return canvas
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue
    const control = (node as Json).control as Json | undefined
    if (!control) continue
    if (typeof control.items === 'string') control.items = swapCodeRoots(control.items)
    if (typeof control.expression === 'string') control.expression = swapCodeRoots(control.expression)
    const body = control.body as Json | undefined
    if (body) migrateProjectCanvas(body)
  }
  return canvas
}

/** 迁移自定义节点定义：`script` 是沙盒代码，其余字段按模板处理 */
export function migrateCustomNodeDef<T extends Json>(def: T): T {
  for (const [key, value] of Object.entries(def)) {
    def[key as keyof T] = mapStrings(value, key === 'script' ? swapCodeRoots : swapTemplateRoots) as T[keyof T]
  }
  return def
}

/* ------------------------------------------------------------------ */
/* v19 / v20：移除 entry 根与 out 根                                     */
/* ------------------------------------------------------------------ */

/**
 * v19 删除了 `entry` 根，v20 删除了 `out` 根，两轮的存量改写都归到现存的根：
 *
 * - `{{entry.*}}` → `{{input.*}}`（v19）：循环体内 `input` 是全局数据
 *   （画布顶层 = 循环节点的完整上游输出，工作流内 = 图级入参），
 *   是「循环入口整份数据」现存的唯一等价引用；
 * - `{{out.<节点key>.<rest>}}` → `{{run.<rest>}}`（v20）：out 按节点寻址、
 *   run 按作用域取值 —— 引擎把每个成功节点的输出按「端口键 + 字段铺平」
 *   合并进 run 作用域，`out.key.result.img` 对应的作用域键就是 `run.result.img`
 *   （铺平字段 `run.img` 同样可取），去掉 `out` 与节点键即等价改写。
 *
 * 沙盒代码里的裸 `entry` 标识符没有语义等价的自动改写，保持原样 ——
 * 引擎删除该根后旧脚本会报「entry is not defined」，报错行号直接指向代码，
 * 按提示改用 `input`（全局数据）即可。
 */

/** 单个模板文本里的 `{{entry...}}` → `{{input...}}` */
function rewriteEntryPlaceholder(text: string): string {
  return text.replace(PLACEHOLDER, (match, path: string) => {
    if (path !== 'entry' && !path.startsWith('entry.')) return match
    return match.replace(path, 'input' + path.slice('entry'.length))
  })
}

/** 单个模板文本里的 `{{out.<节点key>.<rest>}}` → `{{run.<rest>}}`；裸 `out` 与 `out.<key>` 整输出引用保持原样 */
function rewriteOutPlaceholder(text: string): string {
  return text.replace(PLACEHOLDER, (match, path: string) => {
    if (!path.startsWith('out.')) return match
    const rest = path.split('.').slice(2)
    if (!rest.length) return match
    return match.replace(path, `run.${rest.join('.')}`)
  })
}

/** 替换单个节点 config 里的模板字段（body 子图由调用方按层级处理） */
function rewriteRootInConfig(config: Json, rewrite: (text: string) => string): void {
  for (const [key, value] of Object.entries(config)) {
    if (key === 'body') continue
    config[key] = mapStrings(value, rewrite)
  }
}

/** 在一张循环体子图里替换所有节点的模板；嵌套 flow.loop 的 body 递归 */
function rewriteRootInBody(body: unknown, rewrite: (text: string) => string): void {
  if (!body || typeof body !== 'object') return
  const b = body as Json
  const nodes = b.nodes
  if (!Array.isArray(nodes)) return
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue
    const n = node as Json
    const config = n.config
    if (!config || typeof config !== 'object' || Array.isArray(config)) continue
    const cfg = config as Json
    rewriteRootInConfig(cfg, rewrite)
    if (n.type === 'flow.loop') rewriteRootInBody(cfg.body, rewrite)
  }
}

/** 只遍历 flow.loop 的 body 子图（旧根只在循环体内有意义，体外保持原样），嵌套循环递归 */
function rewriteLoopBodyRoots(graph: Json, rewrite: (text: string) => string): void {
  const nodes = graph.nodes
  if (!Array.isArray(nodes)) return
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue
    const n = node as Json
    if (n.type !== 'flow.loop') continue
    const config = n.config
    if (!config || typeof config !== 'object' || Array.isArray(config)) continue
    rewriteRootInBody((config as Json).body, rewrite)
  }
}

/** 迁移一张工作流图：循环体内 `{{entry.*}}` 改写为 `{{input.*}}`（v19） */
export function dropEntryRoot<T extends Json>(graph: T): T {
  rewriteLoopBodyRoots(graph, rewriteEntryPlaceholder)
  return graph
}

/** 迁移一张工作流图：循环体内 `{{out.<key>.<rest>}}` 改写为 `{{run.<rest>}}`（v20） */
export function dropOutRoot<T extends Json>(graph: T): T {
  rewriteLoopBodyRoots(graph, rewriteOutPlaceholder)
  return graph
}
