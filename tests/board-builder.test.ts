/**
 * AI 搭板物化逻辑单测（不依赖 AI 服务）：窄描述 → 完整卡片的字段照抄校验、
 * 各卡型的默认兜底、grid 自动排布。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { materialize } from '../src/main/services/board-builder.service'
import type { ColumnProfile } from '../src/main/services/board-generate.service'
import type { BoardWidget } from '../src/shared/types'

const profiles: ColumnProfile[] = [
  { name: '城市', type: 'categorical', cardinality: 5, avg: 0 },
  { name: '月份', type: 'temporal', cardinality: 12, avg: 0 },
  { name: '销售额', type: 'numeric', cardinality: 100, avg: 1000 },
  { name: '利润', type: 'numeric', cardinality: 100, avg: 200 }
]
const existing: BoardWidget[] = [
  {
    id: 'w1',
    type: 'kpi',
    title: '总销售额',
    grid: { x: 0, y: 0, w: 3, h: 2 },
    query: { kind: 'datasource', dataSourceId: 'ds1', maxRows: 0 },
    bind: { value: ['销售额'], agg: 'sum' },
    style: {}
  }
]

test('物化：chart 折线（合法字段照抄，默认 agg=sum、kind=bar 兜底）', () => {
  const w = materialize(
    { op: 'add', title: '按月销售额', type: 'chart', category: '月份', value: ['销售额'] },
    'ds1',
    profiles,
    existing
  )
  assert.ok(w)
  assert.equal(w.type, 'chart')
  assert.equal(w.bind.category, '月份')
  assert.deepEqual(w.bind.value, ['销售额'])
  assert.equal(w.bind.agg, 'sum')
  assert.equal(w.grid.y, 2) // 现有卡 y0+h2 → 新行 y=2
})

test('物化：发明列名整条丢弃（不猜测别名）', () => {
  const w = materialize(
    { op: 'add', title: '坏卡', type: 'chart', category: '城市', value: ['销售金额'] },
    'ds1',
    profiles,
    []
  )
  assert.equal(w, null)
})

test('物化：kpi 无 category、topN/filters 只在 chart 生效', () => {
  const w = materialize(
    { op: 'add', title: '总利润', type: 'kpi', value: ['利润'], agg: 'avg', topN: 5 },
    'ds1',
    profiles,
    []
  )
  assert.ok(w)
  assert.equal(w.type, 'kpi')
  assert.equal(w.bind.agg, 'avg')
  assert.equal(w.bind.topN, undefined)
  assert.equal(w.bind.category, undefined)
})

test('物化：table agg=none、value 白名单过滤', () => {
  const w = materialize(
    { op: 'add', title: '明细', type: 'table', value: ['城市', '销售额', '不存在列'] },
    'ds1',
    profiles,
    []
  )
  assert.ok(w)
  assert.equal(w.type, 'table')
  assert.equal(w.bind.agg, 'none')
  assert.deepEqual(w.bind.value, ['城市', '销售额'])
  assert.equal(w.grid.w, 12)
})

test('物化：kpiGrid 需要 ≥2 个指标并生成 items', () => {
  const single = materialize({ op: 'add', title: '单指标', type: 'kpiGrid', value: ['利润'] }, 'ds1', profiles, [])
  assert.equal(single, null)
  const multi = materialize(
    { op: 'add', title: '指标面板', type: 'kpiGrid', value: ['利润', '销售额'] },
    'ds1',
    profiles,
    []
  )
  assert.ok(multi)
  assert.deepEqual(multi.items, [
    { label: '利润', field: '利润' },
    { label: '销售额', field: '销售额' }
  ])
})

test('物化：filters 的 key 也过列名白名单', () => {
  const w = materialize(
    {
      op: 'add',
      title: '北京销售额',
      type: 'chart',
      chartKind: 'bar',
      category: '城市',
      value: ['销售额'],
      filters: [
        { key: '城市', value: '北京' },
        { key: '不存在列', value: 'x' }
      ]
    },
    'ds1',
    profiles,
    []
  )
  assert.ok(w)
  assert.deepEqual(w.bind.filters, [{ key: '城市', value: '北京' }])
})

test('物化：seriesBy 拆系列照抄合法列', () => {
  const w = materialize(
    { op: 'add', title: '城市×月份', type: 'chart', chartKind: 'line', category: '月份', value: ['销售额'], seriesBy: '城市' },
    'ds1',
    profiles,
    []
  )
  assert.ok(w)
  assert.equal(w.bind.seriesBy, '城市')
})
