/**
 * 「响应 JSON 树 → 输出映射」的拖拽协议。
 *
 * 为什么单独成文件：JsonTree 只负责产出路径，输出映射面板只负责接收路径，
 * 两边需要一个共用的 MIME 与路径拼装规则 —— 各写一份一定会漂移
 * （例如数组下标写成 `.0` 还是 `[0]`，jsonpath-plus 只认后者）。
 */

/** 拖拽承载的 MIME：避免和上游数据面板的 `{{input.x}}` 表达式拖拽互相污染 */
export const JSON_PATH_MIME = 'application/x-jsonpath'

export interface JsonPathDragPayload {
  /** 完整 JSONPath，如 `$.data.items[0].name` */
  path: string
  /** 末段名：对象字段名或数组下标，用于推导输出名 */
  key: string
}

/**
 * 子节点的 JSONPath。
 *  - 数组一律用下标：`$[0]`（jsonpath-plus 不支持 `$.0`）；
 *  - 对象字段在「是合法标识符」时用点号，否则退回方括号，避免 `a-b` / `a b` 这类字段名把路径写坏。
 */
export function childJsonPath(parent: string, key: string, isIndex: boolean): string {
  if (isIndex) return `${parent}[${key}]`
  if (/^[A-Za-z_][\w$]*$/.test(key)) return `${parent}.${key}`
  return `${parent}['${key.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}']`
}

/**
 * 由 JSONPath 推导输出名：
 *  - `$.data.total` → `total`
 *  - `$.items[0].name` → `name`
 *  - `$.items[0]` → `items0`（末段是下标时带上父级，否则输出名全是 `0`/`1`）
 */
export function suggestOutputKey(path: string): string {
  if (!path || path === '$') return 'body'

  const indexed = path.match(/\.?([A-Za-z_$][\w$]*)\[(\d+)\]$/)
  // 根数组直接拖某一项时没有父级字段名：用 value0 / value1，不要生成 `$0` 这种名字
  if (indexed) return sanitize(`${indexed[1] === '$' ? 'value' : indexed[1]}${indexed[2]}`)

  const bracket = path.match(/\[['"](.+?)['"]\]$/)
  if (bracket) return sanitize(bracket[1]) || 'value'

  const last = path.split('.').pop() ?? ''
  const cleaned = sanitize(last)
  return cleaned && cleaned !== '$' ? cleaned : 'value'
}

/** 输出名最终会变成端口 key / 模板变量名：只保留字母数字下划线中文，且不能以数字开头 */
function sanitize(raw: string): string {
  return raw
    .replace(/[^\w$\u4e00-\u9fa5]/g, '_')
    .replace(/^(\d)/, '_$1')
    .replace(/^_+$/, '')
}

/** 从 dragstart 写入的载荷里解析路径；解析失败返回 null（外部拖入的脏数据一律忽略） */
export function readJsonPathDrag(dataTransfer: DataTransfer | null): JsonPathDragPayload | null {
  const raw = dataTransfer?.getData(JSON_PATH_MIME)
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<JsonPathDragPayload>
    if (typeof parsed.path !== 'string' || !parsed.path) return null
    return { path: parsed.path, key: typeof parsed.key === 'string' ? parsed.key : '' }
  } catch {
    return null
  }
}

/** 当前拖拽是否携带 JSONPath（dragover 阶段读不到 getData，只能看 types） */
export function hasJsonPathDrag(dataTransfer: DataTransfer | null): boolean {
  if (!dataTransfer) return false
  return Array.from(dataTransfer.types).includes(JSON_PATH_MIME)
}
