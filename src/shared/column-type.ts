/**
 * 列类型推断：数据预览表头的类型徽标 + 排序/筛选语义共用。
 *
 * 纯函数零依赖（shared 定位与 board-data/board-preprocess 同理）：
 * 按非空值样本推断 boolean / temporal / numeric / text 四类 ——
 * 推断规则与 board-generate.service 的 profileColumns 同口径
 * （那边面向布局生成带 avg/cardinality，这里只出类型，够用且更轻）。
 */

export type PreviewColumnType = 'boolean' | 'temporal' | 'numeric' | 'text'

type Row = Record<string, unknown>

/** 分类列基数上限：不同值太多按文本处理（与 profileColumns 同口径） */
const CARDINALITY_LIMIT = 50

const TEMPORAL_RE = /(date|time|day|month|year|日期|时间|年|月|日)/i
const TEMPORAL_VALUE_RE = /^\d{4}[-/年]\d{1,2}([-/月]\d{1,2}([日T ]|$))?/
const BOOL_VALUE_SET = new Set(['true', 'false', '是', '否', 'yes', 'no', 'y', 'n', '1', '0'])

/** 宽松转数值：去千分位/货币符号/百分号（与 board-data.toNumber 同清洗规则） */
function toNum(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value !== 'string') return null
  const cleaned = value.replace(/[,\s￥$€£%]/g, '')
  if (!cleaned) return null
  const parsed = Number(cleaned)
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * 推断一列的类型：
 *  1. 列名/取值命中时间形态 → temporal（列名优先，比 profileColumns 更早拦截「日期」这类数字列名）；
 *  2. ≥80% 可解析为数值 → numeric；
 *  3. 全部取值落在布尔词表且基数 ≤2 → boolean；
 *  4. 其余（含高基数）→ text。
 * 时间形态优先于数值：'20250101' 这种纯数字日期串靠列名兜底。
 */
export function inferColumnType(name: string, rows: Row[]): PreviewColumnType {
  const values = rows
    .map((r) => r[name])
    .filter((v) => v !== null && v !== undefined && String(v).trim() !== '')
  if (!values.length) return 'text'

  const unique = new Set(values.map((v) => String(v)))
  const nameIsTemporal = TEMPORAL_RE.test(name)
  const valueIsTemporal = values.every((v) => TEMPORAL_VALUE_RE.test(String(v)))

  if (nameIsTemporal || valueIsTemporal) return 'temporal'

  const nums = values.map((v) => toNum(v)).filter((n): n is number => n !== null)
  if (nums.length / values.length > 0.8) return 'numeric'

  if (
    unique.size <= 2 &&
    values.every((v) => BOOL_VALUE_SET.has(String(v).trim().toLowerCase()))
  ) {
    return 'boolean'
  }

  return 'text'
}

/** 整表逐列推断（预览表头一次算齐；50 列 × 50 行量级毫无压力） */
export function inferColumnTypes(columns: string[], rows: Row[]): Record<string, PreviewColumnType> {
  const out: Record<string, PreviewColumnType> = {}
  for (const col of columns) out[col] = inferColumnType(col, rows)
  return out
}

/**
 * 列值基数（筛选下拉「是否值得给候选」用）：≤ CARDINALITY_LIMIT 的列才收集 distinct 值。
 * 返回 null = 基数过高，不给候选（用户走 contains 输入框）。
 */
export function distinctValues(name: string, rows: Row[], limit = CARDINALITY_LIMIT): string[] | null {
  const values = new Set<string>()
  for (const row of rows) {
    const v = row[name]
    if (v === null || v === undefined || String(v).trim() === '') continue
    values.add(String(v))
    if (values.size > limit) return null
  }
  return [...values]
}
