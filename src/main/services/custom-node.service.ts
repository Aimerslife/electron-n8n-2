import {
  CUSTOM_NODE_RESERVED_KEYS,
  type CustomNodeDef,
  type CustomNodeFieldDef
} from '@shared/node-spec'
import type { WorkflowType } from '@shared/types'
import { newId, nowIso } from '../utils/id'
import { customNodeDao } from '../store/dao/custom-node.dao'

const ALL_TYPES: WorkflowType[] = ['page', 'http', 'script']
const DEFAULT_TIMEOUT_MS = 10000
const DEFAULT_MEMORY_MB = 512

/** 校验并规范化一条定义；抛出的错误信息直接进 IPC error 通道 */
function normalizeDef(input: CustomNodeDef, existing: CustomNodeDef | null): CustomNodeDef {
  const name = String(input.name ?? '').trim()
  if (!name) throw new Error('节点名称不能为空')
  const script = String(input.script ?? '')
  if (!script.trim()) throw new Error('脚本内容不能为空')

  const seen = new Set<string>()
  const fields: CustomNodeFieldDef[] = (Array.isArray(input.fields) ? input.fields : []).map((field) => {
    const key = String(field.key ?? '').trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`参数键不合法：${key}（需是合法标识符）`)
    if (seen.has(key)) throw new Error(`参数键重复：${key}`)
    if ((CUSTOM_NODE_RESERVED_KEYS as readonly string[]).includes(key)) {
      throw new Error(`参数键不能使用保留字段：${CUSTOM_NODE_RESERVED_KEYS.join(' / ')}`)
    }
    seen.add(key)
    return {
      key,
      label: String(field.label ?? key).trim() || key,
      kind: field.kind ?? 'text',
      defaultValue: field.defaultValue,
      hint: field.hint,
      required: field.required
    }
  })

  const supportedIn = (input.supportedIn ?? []).filter((t) => ALL_TYPES.includes(t))

  return {
    ...input,
    // 空 id（新建时渲染层没生成）必须在这里兜底生成 —— `??` 对空串不生效，
    // 曾经把 id 存成空串，类型串变成 'custom.'，节点实例无法正确关联定义
    id: existing?.id ?? (input.id || newId('cnd')),
    name,
    description: String(input.description ?? ''),
    script,
    timeoutMs: Number(input.timeoutMs) > 0 ? Number(input.timeoutMs) : DEFAULT_TIMEOUT_MS,
    memoryMb: Number(input.memoryMb) >= 0 && input.memoryMb !== undefined ? Number(input.memoryMb) : DEFAULT_MEMORY_MB,
    // 未勾选任何工作流类型时默认三类全开，避免「建完节点到处找不到」
    supportedIn: supportedIn.length ? supportedIn : ALL_TYPES,
    fields,
    createdAt: existing?.createdAt ?? nowIso(),
    updatedAt: nowIso()
  }
}

export function listCustomNodes(): CustomNodeDef[] {
  return customNodeDao.list()
}

export function getCustomNodeDef(id: string): CustomNodeDef | null {
  return customNodeDao.get(id)
}

export function saveCustomNode(payload: { def: CustomNodeDef }): CustomNodeDef {
  const existing = payload.def.id ? customNodeDao.get(payload.def.id) : null
  const def = normalizeDef(payload.def, existing)
  customNodeDao.save(def)
  return def
}

export function removeCustomNode(id: string): void {
  customNodeDao.remove(id)
}
