import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applySteps, isStepsOutcome } from '../src/shared/board-preprocess'
import { applyBind } from '../src/shared/board-data'
import type { PreprocessStep } from '../src/shared/types'

type Row = Record<string, unknown>

const rows: Row[] = [
  { 品类: 'A', 金额: '1,200', 数量: 10, 日期: '2025-01-05' },
  { 品类: 'B', 金额: 800, 数量: 4, 日期: '2025-01-08' },
  { 品类: 'A', 金额: 300, 数量: 2, 日期: '2025-02-01' },
  { 品类: '', 金额: 999, 数量: 1, 日期: '2025-02-03' },
  { 品类: 'B', 金额: 800, 数量: 4, 日期: '2025-01-08' }
]

test('derive：四则表达式 + 千分位列 + 中文列名', () => {
  const out = applySteps(rows, [{ op: 'derive', expr: '金额 / 数量', as: '单价' }])
  assert.equal(out.length, rows.length)
  assert.equal(out[0]!.单价, 120)
  // 空品类行也照常计算（金额 999 / 1）
  assert.equal(out[3]!.单价, 999)
})

test('derive：括号优先级与数字字面量', () => {
  const out = applySteps([{ a: 10, b: 2 }], [{ op: 'derive', expr: '(a - b) * 1.5 + 1', as: 'x' }])
  assert.equal(out[0]!.x, 13) // (10-2)*1.5+1
})

test('derive：引用不存在的列报可读错误', () => {
  assert.throws(() => applySteps(rows, [{ op: 'derive', expr: '不存在列 * 2', as: 'x' }]), /不存在的列/)
})

test('derive：非法字符 / 括号不闭合报错', () => {
  assert.throws(() => applySteps(rows, [{ op: 'derive', expr: '金额; drop', as: 'x' }]), /非法字符/)
  assert.throws(() => applySteps(rows, [{ op: 'derive', expr: '(金额 + 数量', as: 'x' }]), /括号不闭合/)
})

test('dedupe：按单列/多列组合去重，保留首行', () => {
  const out1 = applySteps(rows, [{ op: 'dedupe', keys: ['品类'] }])
  assert.equal(out1.length, 3) // A / B / 空品类
  const out2 = applySteps(rows, [{ op: 'dedupe', keys: ['品类', '金额'] }])
  assert.equal(out2.length, 4) // B 800 重复行被去
})

test('dropEmpty：任一键列为空的行剔除', () => {
  const out = applySteps(rows, [{ op: 'dropEmpty', keys: ['品类'] }])
  assert.equal(out.length, 4)
  assert.ok(out.every((r) => String(r.品类) !== ''))
})

test('rename：旧列名换新名（值保留）', () => {
  const out = applySteps([{ a: 1 }], [{ op: 'rename', map: { a: '甲' } }])
  assert.deepEqual(out, [{ 甲: 1 }])
})

test('sort：数值降序 / 文本升序', () => {
  const desc = applySteps(rows, [{ op: 'sort', key: '金额', desc: true }])
  assert.equal(desc[0]!.金额, '1,200')
  const asc = applySteps(rows, [{ op: 'sort', key: '品类', desc: false }])
  assert.equal(asc[0]!.品类, '') // 空串字典序在最前；非空段 A < B
  assert.equal(asc[1]!.品类, 'A')
})

test('filterEx：gt 数值宽松比较（千分位/字符串数字都吃）', () => {
  const out = applySteps(rows, [{ op: 'filterEx', key: '金额', cmp: 'gt', value: 500 }])
  assert.equal(out.length, 4) // 1200 / 800 / 999 / 800
})

test('filterEx：eq/ne 按字符串比较', () => {
  const eq = applySteps(rows, [{ op: 'filterEx', key: '品类', cmp: 'eq', value: 'A' }])
  assert.equal(eq.length, 2)
  const ne = applySteps(rows, [{ op: 'filterEx', key: '品类', cmp: 'ne', value: 'A' }])
  assert.equal(ne.length, 3)
})

test('步骤链按序组合：dropEmpty → derive → sort', () => {
  const steps: PreprocessStep[] = [
    { op: 'dropEmpty', keys: ['品类'] },
    { op: 'derive', expr: '金额 * 数量', as: '总价' },
    { op: 'sort', key: '总价', desc: true }
  ]
  const out = applySteps(rows, steps)
  assert.equal(out.length, 4)
  assert.equal(out[0]!.总价, 12000) // A 1200*10
})

test('空/undefined steps 原样返回同一引用（零开销路径）', () => {
  assert.equal(applySteps(rows, undefined), rows)
  assert.equal(applySteps(rows, []), rows)
})

test('未知算子（前向兼容）原样放行不抛错', () => {
  const legacy = [{ op: 'future-op' } as unknown as PreprocessStep]
  assert.equal(applySteps([{ a: 1 }], legacy).length, 1)
})

test('接入 applyBind：预处理后的派生列可直接当指标聚合', () => {
  const processed = applySteps(rows, [
    { op: 'dropEmpty', keys: ['品类'] },
    { op: 'derive', expr: '金额 * 数量', as: '总价' }
  ])
  const processedRows = Array.isArray(processed) ? processed : processed.rows
  const rs = applyBind(processedRows, { category: '品类', value: ['总价'], agg: 'sum' })
  const rowA = rs.rows.find((r) => r.品类 === 'A')
  const rowB = rs.rows.find((r) => r.品类 === 'B')
  assert.equal(rowA!.总价, 12600) // 12000 + 600
  assert.equal(rowB!.总价, 6400) // 3200 * 2（含重复行）
})

/* ---------------- join：表间连接 ---------------- */

const leftRows = [
  { 城市: '北京', 销售额: 100 },
  { 城市: '上海', 销售额: 200 },
  { 城市: '广州', 销售额: 300 }
]
const rightRows = [
  { 城市: '北京', 人口: 2100, 区域: '华北' },
  { 城市: '上海', 人口: 2400, 区域: '华东' },
  { 城市: '深圳', 人口: 1700, 区域: '华南' }
]
const joinStep: PreprocessStep = {
  op: 'join',
  rightDataSourceId: 'ds-right',
  type: 'inner',
  leftKey: '城市',
  rightKey: '城市'
}
const joins = new Map([['ds-right', rightRows]])

test('join inner：仅保留匹配行，右列并入（含 join 步骤即返回诊断形态）', () => {
  const out = applySteps(leftRows, [joinStep], joins)
  assert.ok(isStepsOutcome(out))
  if (!isStepsOutcome(out)) return
  assert.equal(out.rows.length, 2) // 北京/上海；广州、深圳丢弃
  assert.deepEqual(out.rows[0], { 城市: '北京', 销售额: 100, 人口: 2100, 区域: '华北' })
  assert.equal(out.joinDiags.length, 1)
  assert.equal(out.joinDiags[0]!.unmatchedLeft, 1) // 广州
  assert.equal(out.joinDiags[0]!.emitted, 2)
})

test('join left：左行全保留，未匹配右列置 null + 诊断', () => {
  const out = applySteps(leftRows, [{ ...joinStep, type: 'left' }], joins)
  assert.ok(isStepsOutcome(out))
  if (!isStepsOutcome(out)) return
  assert.equal(out.rows.length, 3)
  assert.deepEqual(out.rows[2], { 城市: '广州', 销售额: 300, 人口: null, 区域: null })
  assert.equal(out.joinDiags.length, 1)
  const diag = out.joinDiags[0]!
  assert.equal(diag.leftRows, 3)
  assert.equal(diag.rightRows, 3)
  assert.equal(diag.matchedLeft, 2)
  assert.equal(diag.unmatchedLeft, 1)
  assert.equal(diag.unmatchedRight, 1) // 深圳
  assert.equal(diag.emitted, 3)
})

test('join right：右行全保留，未匹配左列置 null、键取右值', () => {
  const out = applySteps(leftRows, [{ ...joinStep, type: 'right' }], joins)
  assert.ok(isStepsOutcome(out))
  if (!isStepsOutcome(out)) return
  assert.equal(out.rows.length, 3) // 北京/上海/深圳（广州丢）
  const sz = out.rows[2]!
  assert.equal(sz.城市, '深圳')
  assert.equal(sz.销售额, null)
})

test('join full：左未匹配 + 右未匹配都保留', () => {
  const out = applySteps(leftRows, [{ ...joinStep, type: 'full' }], joins)
  assert.ok(isStepsOutcome(out))
  if (!isStepsOutcome(out)) return
  assert.equal(out.rows.length, 4) // 北京/上海/广州/深圳
})

test('join 一对多：左行按匹配数放大，右键重复进诊断', () => {
  const oneToMany = [
    { 城市: '北京', 人口: 2100, 区域: '华北' },
    { 城市: '北京', 人口: 2180, 区域: '华北' }
  ]
  const out = applySteps(leftRows, [joinStep], new Map([['ds-right', oneToMany]]))
  assert.ok(isStepsOutcome(out))
  if (!isStepsOutcome(out)) return
  // 北京匹配 2 条右行 → 放大为 2 行；上海无匹配（inner 丢弃）→ 共 2 行
  assert.equal(out.rows.length, 2)
  assert.equal(out.joinDiags[0]!.duplicateRightKeys, 1)
})

test('join select/prefix：限定引入列 + 同名冲突自动加前缀', () => {
  const sameName = [{ 城市: '北京', 销售额: 999, 备注: 'x' }]
  const out = applySteps(
    leftRows,
    [{ ...joinStep, type: 'left', select: ['城市', '销售额'], prefix: 'r_' }],
    new Map([['ds-right', sameName]])
  )
  assert.ok(isStepsOutcome(out))
  if (!isStepsOutcome(out)) return
  const row0 = out.rows[0]!
  assert.equal(row0.销售额, 100) // 左列不被覆盖
  assert.equal(row0.r_销售额, 999)
  assert.equal(row0['r_城市'], '北京')
  assert.equal(row0.备注, undefined) // select 未选的列不引入
})

test('join 右表缺失报可读错误；无 join 步骤时 joins 传入也不产生诊断', () => {
  assert.throws(() => applySteps(leftRows, [joinStep], new Map()), /表间连接失败/)
  const out = applySteps(leftRows, [{ op: 'dedupe', keys: ['城市'] }], joins)
  assert.ok(Array.isArray(out)) // 纯行集，非 StepsOutcome
})

test('join 步骤链组合：join 之后派生列可引用右列', () => {
  const out = applySteps(leftRows, [
    joinStep,
    { op: 'derive', expr: '销售额 / 人口', as: '人均销售' }
  ], joins)
  assert.ok(isStepsOutcome(out))
  if (!isStepsOutcome(out)) return
  const bj = out.rows.find((r) => r.城市 === '北京')!
  assert.ok(Math.abs(bj.人均销售 - 100 / 2100) < 1e-9)
})

/* —— BI 增强：distinctCount / median 聚合 + categorySort 排序方向 —— */

test('distinctCount：组内去重计数（含 null 归一处）', () => {
  const data = [
    { 城: '北京', 客户: '甲' },
    { 城: '北京', 客户: '乙' },
    { 城: '北京', 客户: '甲' },
    { 城: '上海', 客户: '丙' },
    { 城: '上海', 客户: null }
  ]
  const rs = applyBind(data, { category: '城', value: ['客户'], agg: 'distinctCount' })
  const bj = rs.rows.find((r) => r.城 === '北京')
  const sh = rs.rows.find((r) => r.城 === '上海')
  assert.equal(bj!.客户, 2) // 甲/乙（甲重复）
  assert.equal(sh!.客户, 2) // 丙 + null（null 记一处）
})

test('median：奇数取中位、偶数取均值，抗异常值', () => {
  const odd = applyBind([{ g: 'x', v: 1 }, { g: 'x', v: 3 }, { g: 'x', v: 100 }], { category: 'g', value: ['v'], agg: 'median' })
  assert.equal(odd.rows[0]!.v, 3) // 中位数 3，不被 100 拉走
  const even = applyBind([{ g: 'x', v: 1 }, { g: 'x', v: 2 }, { g: 'x', v: 3 }, { g: 'x', v: 4 }], { category: 'g', value: ['v'], agg: 'median' })
  assert.equal(even.rows[0]!.v, 2.5) // (2+3)/2
})

test('categorySort asc/raw：topN 截断方向', () => {
  const data = [
    { 城: '北京', 额: 30 },
    { 城: '上海', 额: 10 },
    { 城: '广州', 额: 20 }
  ]
  // 默认降序：北京(30) 在前
  const desc = applyBind(data, { category: '城', value: ['额'], agg: 'sum', topN: 2 })
  assert.equal(desc.rows[0]!.城, '北京')
  // 升序：上海(10) 在前
  const asc = applyBind(data, { category: '城', value: ['额'], agg: 'sum', topN: 2, categorySort: 'asc' })
  assert.equal(asc.rows[0]!.城, '上海')
  // raw：保持数据原序（北京→上海→广州），不按指标重排
  const raw = applyBind(data, { category: '城', value: ['额'], agg: 'sum', categorySort: 'raw' })
  assert.deepEqual(raw.rows.map((r) => r.城), ['北京', '上海', '广州'])
})
