/**
 * cron 表达式「相位平移」工具 —— 排期微调面板（ScheduleAdjust）的算法层。
 *
 * 场景：多个定时实例都压在整点相位上（如「每 30 分钟」同时在 xx:00 / xx:30 抢跑），
 * 把某个实例的触发相位整体平移 N 分钟即可错峰。平移只改写分钟域：
 *  - step 形态「每 30 分钟」（相位 0、周期 30）→ 平移 +7 → `7,37 * * * *`
 *  - `5,35`（相位 5、周期 30）→ 平移 -3 → `2,32 * * * *`
 *  - `0 * * * *`（每小时，周期 60）→ 平移 +15 → `15 * * * *`
 * 日 / 月 / 周域原样保留，平移在「每个命中的小时内」做相位错峰。
 *
 * 只识别「分钟域为等间隔序列（step 或等差 list）、小时域为通配 *」的表达式；
 * 其余形态（如 `0 9 * * *` 每天固定时刻）平移分钟无错峰意义，返回 null，
 * 由 UI 引导用户去项目页改定时配置。
 */

export interface ShiftableCron {
  /** 周期内的首个触发分钟（0-59） */
  phase: number
  /** 触发周期（分钟）；60 = 每小时一次 */
  period: number
  /** 第 2-5 段原文（小时域恒为通配符，日/月/周域原样保留） */
  tail: string
}

const STEP_RE = /^(?:\*|(\d+)-(\d+)|(\d+))\/(\d+)$/
const LIST_RE = /^\d{1,2}(,\d{1,2})*$/

/**
 * 解析可平移的 cron。返回 null 表示该结构不支持拖动平移。
 * 平移算法不依赖本函数的判定通过 cron-parser 执行 —— 判定只是
 * 「保证平移后的表达式与原表达式语义严格同构（仅相位不同）」。
 */
export function parseShiftableCron(expr: string): ShiftableCron | null {
  const fields = expr.trim().split(/\s+/)
  if (fields.length !== 5) return null
  const [minute, hour] = fields
  if (hour !== '*') return null
  // 后四段（小时域恒为通配符 + 日/月/周），平移输出时原样拼回，保证 5 段完整
  const tail = fields.slice(1).join(' ')

  // 每分钟一次没有可错开的相位
  if (minute === '*') return null

  // step 形态：*/30、5/30、5-59/30 —— 相位即范围起点（通配起点为 0），周期即步长
  const stepMatch = STEP_RE.exec(minute)
  if (stepMatch) {
    const start = Number(stepMatch[1] ?? stepMatch[3] ?? 0)
    const step = Number(stepMatch[4])
    if (!Number.isInteger(start) || !Number.isInteger(step)) return null
    if (start < 0 || start > 59 || step < 2 || step > 59) return null
    return { phase: start, period: step, tail }
  }

  // list 形态：0、5,35、3,13,23 —— 单值按每小时一次处理（小时域恒为 *）
  if (!LIST_RE.test(minute)) return null
  const values = minute.split(',').map(Number)
  if (values.some((value) => !Number.isInteger(value) || value < 0 || value > 59)) return null
  if (values.length === 1) return { phase: values[0], period: 60, tail }

  // 多值必须是等差且首尾环绕闭合（5,35 → 周期 30；0,10,20,30,40,50 → 周期 10），
  // 否则平移无法保持语义同构（如 5,20,50 间隔不均匀；3,13,23 缺 33/43/53 不是完整周期）
  const period = values[1] - values[0]
  if (period <= 0 || period >= 60) return null
  for (let i = 1; i < values.length; i += 1) {
    if (values[i] - values[i - 1] !== period) return null
  }
  if ((values[values.length - 1] + period) % 60 !== values[0]) return null
  return { phase: values[0], period, tail }
}

/**
 * 把表达式平移 delta 分钟（可负），返回新表达式；不可平移或 delta=0 返回 null。
 * 产出统一用显式列表形态 —— range/step 写法不环绕（`58-59/30` 只命中 58，
 * 会静默丢掉环回的 28 分），列表是唯一对所有周期都安全的形态。
 */
export function shiftCron(expr: string, deltaMinutes: number): string | null {
  const plan = parseShiftableCron(expr)
  if (!plan) return null
  const delta = Math.round(deltaMinutes)
  if (!Number.isFinite(delta) || delta === 0) return null

  const phase = (((plan.phase + delta) % 60) + 60) % 60
  if (plan.period >= 60) return `${phase} ${plan.tail}`

  const values: number[] = []
  for (let v = phase; !values.includes(v); v = (v + plan.period) % 60) values.push(v)
  values.sort((a, b) => a - b)
  return `${values.join(',')} ${plan.tail}`
}
