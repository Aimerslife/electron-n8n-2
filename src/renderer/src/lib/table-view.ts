/**
 * 数组 → 表格的公共推导：把输出里的「对象数组」摊平成行 × 列。
 *
 * 日志详情、上游数据面板、项目输出面板、表格弹窗共用同一套规则，
 * 避免各处各写一份「取哪个数组、取哪些列、单元格怎么显示」，结果不一致。
 */

export interface TableSource {
  /** 数据来源路径：根数组为 `$`，对象字段为 `result.imgList` 这样的点路径 */
  path: string
  /** 用于渲染的行（已按上限截断） */
  rows: Array<Record<string, unknown>>
  /** 截断前的真实行数 */
  total: number
}

/** 单表渲染上限：再多也看不过来，DataTable 会明显变卡 */
export const TABLE_ROW_LIMIT = 500

const MAX_SOURCES = 8
const MAX_DEPTH = 3
/** 引擎旁挂的步骤明细不参与表格推导，它在输出面板里有专门的位置 */
const SIDECAR_PREFIX = '__'

/**
 * 一段数组能否摊成表格。
 * 元素是对象的按列展开；原始值数组折成单列 `value`，这样 `['a','b']` 也能看。
 */
export function toTableRows(value: unknown): { rows: Array<Record<string, unknown>>; total: number } | null {
  if (!Array.isArray(value) || !value.length) return null
  const objects = value.filter(
    (item) => item !== null && typeof item === 'object' && !Array.isArray(item)
  )
  if (objects.length) {
    return {
      rows: objects.slice(0, TABLE_ROW_LIMIT) as Array<Record<string, unknown>>,
      total: objects.length
    }
  }
  return {
    rows: value.slice(0, TABLE_ROW_LIMIT).map((item) => ({ value: item })),
    total: value.length
  }
}

/** 收集一段输出里所有可表格化的数组（自身是数组，或对象里的数组字段） */
export function collectTableSources(value: unknown): TableSource[] {
  const sources: TableSource[] = []
  const seen = new Set<unknown>()

  const walk = (node: unknown, path: string, depth: number): void => {
    if (sources.length >= MAX_SOURCES || depth > MAX_DEPTH) return
    if (node === null || node === undefined || typeof node !== 'object') return
    // 同一段数组被多处引用时只收一次，防止循环引用把递归拖死
    if (seen.has(node)) return
    seen.add(node)

    if (Array.isArray(node)) {
      const table = toTableRows(node)
      if (table) sources.push({ path, ...table })
      return
    }

    for (const [key, item] of Object.entries(node as Record<string, unknown>)) {
      if (key.startsWith(SIDECAR_PREFIX)) continue
      walk(item, path === '$' ? key : `${path}.${key}`, depth + 1)
    }
  }

  walk(value, '$', 0)
  // 浅层的数组更像「主数据」（顶层 imgList 优先于深层 body.data.fields），默认展示第一个
  return sources.sort((a, b) => a.path.split('.').length - b.path.split('.').length)
}

/** 该输出是否有可表格化的数据（决定入口按钮是否出现） */
export function hasTableData(value: unknown): boolean {
  return collectTableSources(value).length > 0
}

/** 列 = 前若干行对象键的并集：行之间字段不齐时也不会丢列 */
export function columnsOf(rows: Array<Record<string, unknown>>): string[] {
  const columns: string[] = []
  for (const row of rows.slice(0, 50)) {
    for (const key of Object.keys(row)) {
      if (!columns.includes(key)) columns.push(key)
    }
  }
  return columns
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/**
 * 单元格文本：对象/数组折成紧凑 JSON，超长截断。
 * base64 图片单独处理——几百 KB 的 data URL 铺在单元格里既看不清也拖慢渲染，
 * 换成 `data:image/png;base64,…（1.2 MB）` 这样的摘要，完整内容走行展开。
 */
export function cellText(value: unknown, limit = 160): string {
  if (value === null || value === undefined) return '—'
  if (typeof value === 'object') {
    // 对象/数组先折成紧凑 JSON，但把里面的 base64 串换成摘要：
    // 否则 `{image: 'data:image/png;base64,AAAA…', path}` 会把整格占满
    const json = (JSON.stringify(value) ?? '').replace(
      /data:[\w/+.-]+;base64,[A-Za-z0-9+/=]+/g,
      (match) => {
        const mime = match.slice(5, match.indexOf(';'))
        return `data:${mime};base64,…（${formatBytes(Math.round((match.length * 3) / 4))}）`
      }
    )
    return json.length > limit ? `${json.slice(0, limit)}…` : json
  }
  const text = String(value)
  if (/^data:[\w/+.-]+;base64,/.test(text)) {
    const mime = text.slice(5, text.indexOf(';'))
    // base64 每 4 字符对应 3 字节
    return `data:${mime};base64,…（${formatBytes(Math.round((text.length * 3) / 4))}）`
  }
  return text.length > limit ? `${text.slice(0, limit)}…（${text.length} 字符）` : text
}

/** 该行是否有对象/数组字段（决定行首展开箭头的显示） */
export function rowHasNested(row: Record<string, unknown>): boolean {
  return Object.values(row).some((item) => item !== null && typeof item === 'object')
}
