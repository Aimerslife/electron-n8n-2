import type { RunPinRef } from '../../shared/api'
import type { RunRecord, WorkflowGraph } from '../../shared/types'

/**
 * 钉住输出解析（方案 A「节点钉住输出」，main 侧）。
 *
 * 渲染层只传 RunPinRef 引用（nodeKey + runId），真实输出数据一直躺在
 * run_record.context_json 里。这里在开跑前把引用解析成 runner 可直接
 * 预置的 pinnedOutputs：大对象不跨 IPC 往返，引用删除/失效也能就地兜底。
 */

/** runner 预置一条钉住节点时需要的完整信息 */
export interface ResolvedPin {
  output: unknown
  /** 分支节点钉住时重建的完整上游（数据直通用）；非分支节点无此字段 */
  upstream?: unknown
  runId: string
  pinnedAt: string | null
}

export interface PinnedResolution {
  /** nodeKey → 钉住数据（仅包含画布上真实存在且解析成功的节点） */
  pinnedOutputs: Record<string, ResolvedPin>
  /** 解析失败被丢弃的钉住（渲染层 toast 提示用） */
  dropped: Array<{ nodeKey: string; reason: string }>
}

/**
 * 剥掉存储截断留下的哨兵叶子（与 renderer lib/log-sentinel 同一套约定，
 * 但主进程不能 import 渲染层代码，这里独立实现一份镜像）。
 *
 * nodeOutputs 落库前经过 truncateForLogSafe：长数组尾部有
 * {logTruncated:true, omitted:N} 哨兵项、超限字符串有 {_truncated:true} 壳。
 * 直接把截断值当钉住数据喂下游会破坏解析（token 拿到 "***" 壳、数组尾多一条假数据）。
 */
export function stripStoredSentinels(value: unknown): unknown {
  if (Array.isArray(value)) {
    const cleaned = value.filter(
      (item) => !(item && typeof item === 'object' && (item as Record<string, unknown>).logTruncated === true)
    )
    return cleaned.map(stripStoredSentinels)
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    if (record._truncated === true || record._unserializable === true) return null
    const out: Record<string, unknown> = {}
    for (const [key, field] of Object.entries(record)) {
      if (key.startsWith('__')) continue
      out[key] = stripStoredSentinels(field)
    }
    return out
  }
  return value
}

/**
 * 分支节点输出形态判定：{true: payload} / {false: payload}。
 *
 * 用输出形态而非节点 type 判定——这里的 graph 可能是画布图（control 节点）
 * 也可能是引擎图，type 字段不可靠；且分支执行器落库输出就是单键 true/false 包装。
 */
export function isBranchOutput(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return 'true' in record || 'false' in record
}

/**
 * 重建分支节点钉住时的完整上游（数据直通用）。
 *
 * 分支执行器把完整上游旁挂在 __upstream 上，runner 摘走后落库是干净包装
 * {true: payload}——历史输出里拿不到直通数据。这里沿历史入边向上重建：
 * 上游本身也是分支包装时继续向上穿透（与引擎 passthrough 链一致），
 * 普通输出取最后一条入边（多边覆盖语义），depth 限制防环。
 */
function historicalUpstreamOf(
  nodeKey: string,
  outputs: Record<string, unknown>,
  edges: WorkflowGraph['edges'],
  depth = 0
): unknown {
  if (depth > 4) return undefined
  const incoming = (edges ?? []).filter((edge) => edge.target === nodeKey)
  if (incoming.length === 0) return undefined
  const branchEdges = incoming.filter((edge) => isBranchOutput(outputs[edge.source]))
  if (branchEdges.length > 0) {
    for (const edge of branchEdges) {
      const resolved = historicalUpstreamOf(edge.source, outputs, edges, depth + 1)
      if (resolved !== undefined) return resolved
    }
  }
  for (let i = incoming.length - 1; i >= 0; i -= 1) {
    const source = incoming[i]!.source
    if (!isBranchOutput(outputs[source])) return stripStoredSentinels(outputs[source])
  }
  return undefined
}

/**
 * 把钉住引用解析成 runner 预置数据。
 * - 引用的节点不在画布上（已删除/改键）→ 丢弃；
 * - 来源运行记录不存在或该次运行没产出该节点输出 → 丢弃；
 * - 输出剥哨兵后为 null/undefined（整条被截断壳替代）→ 丢弃。
 */
export function resolvePinnedOutputs(
  pins: RunPinRef[],
  graph: WorkflowGraph,
  loadRecord: (runId: string) => RunRecord | null
): PinnedResolution {
  const dropped: PinnedResolution['dropped'] = []
  const pinnedOutputs: Record<string, ResolvedPin> = {}
  const nodeIds = new Set((graph.nodes ?? []).map((node) => node.id))
  const edges = graph.edges ?? []
  const seen = new Set<string>()

  for (const pin of pins) {
    if (!pin?.nodeKey || !pin?.runId) continue
    if (seen.has(pin.nodeKey)) continue
    seen.add(pin.nodeKey)
    if (!nodeIds.has(pin.nodeKey)) {
      dropped.push({ nodeKey: pin.nodeKey, reason: '画布上已无此节点' })
      continue
    }
    const record = loadRecord(pin.runId)
    if (!record) {
      dropped.push({ nodeKey: pin.nodeKey, reason: `来源运行 ${pin.runId} 已删除` })
      continue
    }
    const outputs = (record.context as { nodeOutputs?: Record<string, unknown> } | null)?.nodeOutputs
    if (!outputs || !(pin.nodeKey in outputs)) {
      dropped.push({ nodeKey: pin.nodeKey, reason: `来源运行 ${pin.runId} 没有该节点的输出` })
      continue
    }
    const output = stripStoredSentinels(outputs[pin.nodeKey])
    if (output === null || output === undefined) {
      dropped.push({ nodeKey: pin.nodeKey, reason: `来源运行 ${pin.runId} 的该节点输出为空` })
      continue
    }
    const resolved: ResolvedPin = { output, runId: pin.runId, pinnedAt: record.startedAt ?? null }
    if (isBranchOutput(output)) {
      resolved.upstream = historicalUpstreamOf(pin.nodeKey, outputs, edges)
    }
    pinnedOutputs[pin.nodeKey] = resolved
  }

  return { pinnedOutputs, dropped }
}
