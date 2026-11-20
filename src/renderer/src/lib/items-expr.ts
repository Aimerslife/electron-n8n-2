/**
 * 循环节点 items 表达式的轻量求值。
 *
 * 引擎在运行时解析 `run.a.b` / `input.a.b` 这类表达式，渲染端 CSP 禁 eval/new Function，
 * 这里只做路径取值（`run.a.b`、`run.list[0]`），覆盖数据选取类写法；
 * 函数调用 / 运算等复杂形态返回 undefined，由调用方回退到运行结果。
 *
 * `input` 是连线喂入循环节点的全局数据（循环入口，items 缺省从它取整份数组）；
 * `run` 是体内前序节点数据。预览只有一份数据源，两个根都按它取。
 */
export function evalItemsExpr(expr: string | undefined, input: unknown, defaultRoot = 'input'): unknown {
  const text = (expr ?? '').trim() || defaultRoot
  // `run.list[0]` / `run["rows"]` 归一成点路径；含函数调用、运算符的复杂形态一律放弃
  const normalized = text
    .replace(/\[\s*(['"])(.*?)\1\s*\]/g, '.$2')
    .replace(/\[(\d+)\]/g, '.$1')
  if (/[()+\-*/%!<>=?&|,]/.test(normalized)) return undefined
  const segments = normalized.split('.').filter(Boolean)
  if (segments[0] !== 'run' && segments[0] !== 'input') return undefined
  let value: unknown = input
  for (const seg of segments.slice(1)) {
    if (value === null || typeof value !== 'object') return undefined
    value = (value as Record<string, unknown>)[seg]
  }
  return value
}

/** 取出循环迭代数组的第一项（编辑器预览用），表达式不支持 / 无数据时返回 undefined */
export function firstIterationItem(expr: string | undefined, input: unknown): unknown {
  const value = evalItemsExpr(expr, input)
  return Array.isArray(value) ? value[0] : undefined
}
