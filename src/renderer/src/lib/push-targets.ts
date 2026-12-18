import type { ReportPushTarget } from '@shared/types'

/** 新接收人行 id（与 open_id 分开：改名不换 id，列表增删/测试定位稳定） */
export function newPushTargetId(): string {
  return `pt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`
}

/**
 * 落库前清洗：`open_id` 为空的行视为没填完，直接丢弃；
 * 名称留空时用 open_id 前 8 位兜底（schema 要求 name 非空）。
 * 返回 undefined = 一个接收人都没有（调用方省略 targets 字段，保持旧数据形态）。
 */
export function cleanPushTargets(list: ReportPushTarget[] | undefined): ReportPushTarget[] | undefined {
  const rows = (list ?? [])
    .map((t) => {
      const openId = (t.openId ?? '').trim()
      return { ...t, openId, name: (t.name ?? '').trim() || openId.slice(0, 8) }
    })
    .filter((t) => Boolean(t.openId))
  return rows.length ? rows : undefined
}
