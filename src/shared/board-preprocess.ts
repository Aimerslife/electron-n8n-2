/**
 * 预处理引擎：行集进聚合前的声明式步骤链（纯函数，零依赖）。
 *
 * 放 shared 与 board-data 同理：主进程 runBoardQuery 与 tabular.worker
 * 两条取数路径共用同一实现（同源口径），单测直测纯函数。
 *
 * 边界：
 *  - 步骤按序执行，任一步骤抛错 = 整次取数失败（上层 catch 后报可读错误）；
 *  - derive 表达式是**受限四则运算**：只允许列名引用、数字、+ - * / ( )，
 *    自写 tokenizer + 递归下降求值，不走 eval/new Function（无注入面）；
 *  - 列引用数值化用 board-data 的 toNumber（千分位/货币符号自动剥离），
 *    不可解析按 0 —— 与聚合口径一致；
 *  - sort 用 toNumber 宽松比较（数值列按值排，文本列按字符串排）。
 */
import type { JoinDiag, PreprocessStep } from './types'
import { toNumber } from './board-data'

type Row = Record<string, unknown>

/** join 步骤的右侧行集注入表：dataSourceId → 行集（取数入口预读后传入） */
export type JoinSources = Map<string, Row[]>

/** join 步骤诊断收集器（applySteps 内部产生，经 joinDiags 带回调用方） */
export interface StepsOutcome {
  rows: Row[]
  joinDiags: JoinDiag[]
}

/** 键值字符串化：与 filterEx eq 同口径（String() 比较；null/undefined 视为空串不参与匹配） */
function keyOf(row: Row, key: string): string {
  const v = row[key]
  return v === null || v === undefined ? '' : String(v)
}

/**
 * hash join：右侧按键建索引（重复键保留组），左行逐个探测。
 *  - inner：仅输出匹配行；
 *  - left：左行全部保留，未匹配右列置 null；
 *  - right：右行全部保留（键列取右值），未匹配左列置 null；
 *  - full：left ∪ right。
 * 右列引入命名：select 限定列（空 = 全部列）；prefix 处理与左表同名冲突（冲突列强制加前缀）。
 * 返回行集 + 诊断（匹配率/未匹配数/右键重复 —— 连接质量一眼可判）。
 */
function joinRows(
  left: Row[],
  right: Row[],
  step: Extract<PreprocessStep, { op: 'join' }>
): { rows: Row[]; diag: JoinDiag } {
  const type = step.type
  const prefix = step.prefix ?? ''
  const rightColumns = [...new Set(right.flatMap((row) => Object.keys(row)))]
  const selected = step.select?.length
    ? rightColumns.filter((c) => step.select!.includes(c))
    : rightColumns
  // 右列引入命名规则（左列永不被覆盖）：
  //  - 配了 prefix：所有右列 → prefix+列名；
  //  - 无 prefix：右键列与左键列同名 → 不引入（键值冗余，未匹配行还会把左键值清成 null）；
  //    其它同名列 → 列名_right 自动后缀；无冲突 → 原名。
  const leftColumns = new Set(left.flatMap((row) => Object.keys(row)))
  const outName = (col: string): string | null => {
    if (prefix) return `${prefix}${col}`
    if (col === step.rightKey && col === step.leftKey) return null
    if (leftColumns.has(col)) return `${col}_right`
    return col
  }

  const index = new Map<string, Row[]>()
  const dupKeys = new Set<string>()
  for (const row of right) {
    const key = keyOf(row, step.rightKey)
    const bucket = index.get(key)
    if (bucket) {
      bucket.push(row)
      if (bucket.length === 2) dupKeys.add(key)
    } else {
      index.set(key, [row])
    }
  }

  const out: Row[] = []
  let matchedLeft = 0
  const usedRight = new Set<Row>()
  for (const row of left) {
    const matches = index.get(keyOf(row, step.leftKey))
    if (matches?.length) {
      matchedLeft += 1
      for (const right of matches) {
        usedRight.add(right)
        const merged: Row = { ...row }
        for (const col of selected) {
          const name = outName(col)
          if (name) merged[name] = right[col] ?? null
        }
        out.push(merged)
      }
    } else if (type === 'left' || type === 'full') {
      const merged: Row = { ...row }
      for (const col of selected) {
        const name = outName(col)
        if (name) merged[name] = null
      }
      out.push(merged)
    } else if (type === 'right') {
      // right join 的左侧行若未匹配也要丢掉匹配语义（与 SQL 一致：右行全保留）
      continue
    }
  }
  // right/full：未匹配的右行补入（键列取右值，左列置 null）
  if (type === 'right' || type === 'full') {
    for (const row of right) {
      if (usedRight.has(row)) continue
      const merged: Row = { [step.leftKey]: row[step.rightKey] ?? null }
      for (const col of leftColumns) if (!(col in merged)) merged[col] = null
      for (const col of selected) {
        const name = outName(col)
        if (name) merged[name] = row[col] ?? null
      }
      out.push(merged)
    }
  }

  return {
    rows: out,
    diag: {
      rightDataSourceId: step.rightDataSourceId,
      type,
      leftRows: left.length,
      rightRows: right.length,
      matchedLeft,
      unmatchedLeft: left.length - matchedLeft,
      unmatchedRight: right.length - usedRight.size,
      duplicateRightKeys: dupKeys.size,
      emitted: out.length
    }
  }
}

/** 单步行变换；unknown step（旧数据/非法 op）原样跳过，不让整卡挂掉 */
function applyStep(
  rows: Row[],
  step: PreprocessStep,
  joins: JoinSources | undefined,
  diags: JoinDiag[]
): Row[] {
  switch (step.op) {
    case 'join': {
      const right = joins?.get(step.rightDataSourceId)
      if (!right) {
        // 右表缺失按可读错误处理（缺 id / 数据源已删除 / 入口漏注入都归到这里）
        throw new Error(
          `表间连接失败：右侧数据源 ${step.rightDataSourceId} 的数据不可用（请检查该数据源是否仍存在）`
        )
      }
      const { rows: joined, diag } = joinRows(rows, right, step)
      diags.push(diag)
      return joined
    }
    case 'derive': {
      const ast = parseExpr(step.expr)
      return rows.map((row) => {
        const out = { ...row }
        out[step.as] = evalExpr(ast, row)
        return out
      })
    }
    case 'dedupe': {
      const seen = new Set<string>()
      return rows.filter((row) => {
        const key = step.keys.map((k) => String(row[k] ?? '\u0000')).join('\u0001')
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
    }
    case 'dropEmpty':
      return rows.filter((row) =>
        step.keys.every((k) => {
          const v = row[k]
          return v !== null && v !== undefined && String(v).trim() !== ''
        })
      )
    case 'rename':
      return rows.map((row) => {
        const out: Row = {}
        for (const [k, v] of Object.entries(row)) out[step.map[k] ?? k] = v
        return out
      })
    case 'sort': {
      const desc = step.desc ?? false
      return [...rows].sort((a, b) => {
        const na = toNumber(a[step.key])
        const nb = toNumber(b[step.key])
        // 双方可数值化 → 数值比较；否则字符串比较（数字优先于文本的稳定口径）
        if (na !== null && nb !== null) return desc ? nb - na : na - nb
        const sa = String(a[step.key] ?? '')
        const sb = String(b[step.key] ?? '')
        return desc ? sb.localeCompare(sa) : sa.localeCompare(sb)
      })
    }
    case 'filterEx': {
      const want = toNumber(step.value)
      return rows.filter((row) => {
        if (step.cmp === 'eq' || step.cmp === 'ne') {
          const equal = String(row[step.key] ?? '') === String(step.value)
          return step.cmp === 'eq' ? equal : !equal
        }
        const n = toNumber(row[step.key])
        if (n === null || want === null) return false
        switch (step.cmp) {
          case 'gt':
            return n > want
          case 'gte':
            return n >= want
          case 'lt':
            return n < want
          default:
            return n <= want
        }
      })
    }
    default:
      // 未知算子（前向兼容：新版保存的步骤在旧版打开）原样放行
      return rows
  }
}

/**
 * 执行预处理步骤链（≤10 步由 schema 限制；入口再兜一层防御）。
 *
 * 双签名兼容：
 *  - applySteps(rows, steps)：旧调用方（无 join 步骤的链），返回行集；
 *  - applySteps(rows, steps, joins)：链里含 join 时由取数入口传入右侧行集，
 *    返回 StepsOutcome（行集 + join 诊断）。无 join 步骤时即使传了 joins 也返回行集，
 *    保持零开销路径语义。
 */
export function applySteps(
  rows: Row[],
  steps: PreprocessStep[] | undefined,
  joins?: JoinSources
): Row[] | StepsOutcome {
  if (!steps?.length) return rows
  const hasJoin = steps.slice(0, 10).some((step) => step.op === 'join')
  if (!hasJoin) {
    let out = rows
    for (const step of steps.slice(0, 10)) {
      out = applyStep(out, step, undefined, [])
    }
    return out
  }
  const diags: JoinDiag[] = []
  let out = rows
  for (const step of steps.slice(0, 10)) {
    out = applyStep(out, step, joins, diags)
  }
  return { rows: out, joinDiags: diags }
}

/** 运行时判别：applySteps 返回的是纯行集还是带 join 诊断的结果 */
export function isStepsOutcome(value: Row[] | StepsOutcome): value is StepsOutcome {
  return Array.isArray(value) === false
}

/* ------------------------------------------------------------------ */
/* 受限四则表达式：tokenizer + 递归下降（无 eval，无函数调用面）          */
/* ------------------------------------------------------------------ */

type ExprNode =
  | { t: 'num'; v: number }
  | { t: 'col'; name: string }
  | { t: 'bin'; op: '+' | '-' | '*' | '/'; l: ExprNode; r: ExprNode }

interface Token {
  t: 'num' | 'op' | 'paren' | 'ident'
  v: string
}

function tokenize(expr: string): Token[] {
  const tokens: Token[] = []
  let i = 0
  while (i < expr.length) {
    const ch = expr[i]!
    if (/\s/.test(ch)) {
      i += 1
      continue
    }
    if (/[0-9.]/.test(ch)) {
      let j = i
      while (j < expr.length && /[0-9.]/.test(expr[j]!)) j += 1
      tokens.push({ t: 'num', v: expr.slice(i, j) })
      i = j
      continue
    }
    if ('+-*/'.includes(ch)) {
      tokens.push({ t: 'op', v: ch })
      i += 1
      continue
    }
    if (ch === '(' || ch === ')') {
      tokens.push({ t: 'paren', v: ch })
      i += 1
      continue
    }
    // 列名：字母/数字/下划线/CJK 连续段
    if (/[\w\u4e00-\u9fff]/.test(ch)) {
      let j = i
      while (j < expr.length && /[\w\u4e00-\u9fff]/.test(expr[j]!)) j += 1
      tokens.push({ t: 'ident', v: expr.slice(i, j) })
      i = j
      continue
    }
    throw new Error(`预处理表达式含非法字符：${JSON.stringify(ch)}`)
  }
  return tokens
}

function parseExpr(expr: string): ExprNode {
  const tokens = tokenize(expr)
  let pos = 0
  const peek = (): Token | undefined => tokens[pos]
  const next = (): Token => tokens[pos++]!

  const parsePrimary = (): ExprNode => {
    const tk = next()
    if (!tk) throw new Error('预处理表达式意外结束')
    if (tk.t === 'num') {
      const v = Number(tk.v)
      if (!Number.isFinite(v)) throw new Error(`预处理表达式数字非法：${tk.v}`)
      return { t: 'num', v }
    }
    if (tk.t === 'ident') return { t: 'col', name: tk.v }
    if (tk.v === '(') {
      const inner = parseAdd()
      const close = next()
      if (!close || close.v !== ')') throw new Error('预处理表达式括号不闭合')
      return inner
    }
    throw new Error(`预处理表达式语法错误：${tk.v}`)
  }

  const parseMul = (): ExprNode => {
    let l = parsePrimary()
    while (peek()?.t === 'op' && (peek()!.v === '*' || peek()!.v === '/')) {
      const op = next().v as '*' | '/'
      const r = parsePrimary()
      l = { t: 'bin', op, l, r }
    }
    return l
  }

  function parseAdd(): ExprNode {
    let l = parseMul()
    while (peek()?.t === 'op' && (peek()!.v === '+' || peek()!.v === '-')) {
      const op = next().v as '+' | '-'
      const r = parseMul()
      l = { t: 'bin', op, l, r }
    }
    return l
  }

  const ast = parseAdd()
  if (pos < tokens.length) throw new Error(`预处理表达式有多余内容：${tokens[pos]!.v}`)
  return ast
}

function evalExpr(node: ExprNode, row: Row): number {
  switch (node.t) {
    case 'num':
      return node.v
    case 'col': {
      // 列引用必须在行里真实存在（防止拼错列名静默得 0）
      if (!(node.name in row)) throw new Error(`预处理表达式引用了不存在的列：${node.name}`)
      return toNumber(row[node.name]) ?? 0
    }
    case 'bin': {
      const l = evalExpr(node.l, row)
      const r = evalExpr(node.r, row)
      return node.op === '+' ? l + r : node.op === '-' ? l - r : node.op === '*' ? l * r : l / r
    }
  }
}
