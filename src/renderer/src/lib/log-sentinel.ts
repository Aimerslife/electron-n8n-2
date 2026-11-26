/**
 * 日志截断哨兵清洗 —— 试运行回注的数据源卫生。
 *
 * 背景：编辑器试运行（resolveTestInput → loadInputPort）把最近一次测试运行的
 * nodeOutputs 当真实 input 注入 run.start，而落库数据经过 log-truncate 截断：
 * 超长数组带哨兵字符串（`…[其余 N 项已省略]`）。哨兵伪装成数组元素最致命 ——
 * 脚本 map 遍历到它时 `item.fields` 是 undefined，报出与数据本身无关的 TypeError
 * （真机事故：21 项飞书表，第 21 项是哨兵，`item.fields['SKU']` 炸）。
 *
 * 清洗只处理「确知的哨兵形态」，正常数据一律不动。哨兵格式与
 * main/engine/log-truncate.ts 同源，两边改动必须同步。
 */

/** 与 log-truncate.ts 哨兵同源的精确形态（数组项位置才会出现的独立元素） */
const SENTINEL_EXACT_RE =
  /^…\[(?:其余 \d+ 项已省略|循环引用已省略|层级过深已省略)\]$/
/** 深层预览形态：标记前缀 + 紧凑 JSON 预览，只能按前缀识别 */
const SENTINEL_PREFIX = '…[层级过深，保留前 '
/** 脱敏占位（redactForLogSafe 管线的键打码结果，防御性兜底） */
const REDACTED_SENTINEL = '***[已脱敏]'

function isSentinel(item: unknown): boolean {
  if (typeof item !== 'string') return false
  if (SENTINEL_EXACT_RE.test(item)) return true
  return item === REDACTED_SENTINEL || item.startsWith(SENTINEL_PREFIX)
}

/**
 * 递归剔除数组中的哨兵项；对象/嵌套结构继续下钻。
 * 原样返回标量；数组/对象返回新副本（不 mutate 入参）。
 * 注意：叶子文本的 `…[已截断，原 N 字符]` 是拼接在原文本尾部的，不删 ——
 * 它不伪装成独立元素，删除反而会让超长字段凭空丢尾巴。
 */
export function stripLogSentinels(value: unknown, depth = 0): unknown {
  if (depth > 32) return value
  if (Array.isArray(value)) {
    return value
      .filter((item) => !isSentinel(item))
      .map((item) => stripLogSentinels(item, depth + 1))
  }
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = stripLogSentinels(item, depth + 1)
    }
    return out
  }
  return value
}
