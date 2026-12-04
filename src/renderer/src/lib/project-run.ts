/**
 * 项目编排运行的「环节数据」组装。
 *
 * 两个数据源合并成同一种结构，供输出面板与节点详情共用：
 *  - 实时事件流（`run:event`）：跑的时候逐环节点亮，但 payload 是摘要（引擎会按 2000 字符截断）；
 *  - 运行记录（`log:detail`）：跑完后取完整输出、错误堆栈与失败时的上下文快照。
 *
 * `allow` 是画布节点 key 的白名单：编排节点内部还会冒出它自己工作流的步骤事件，
 * 那些不是画布上的环节，必须过滤掉，否则面板里会凭空多出一堆行。
 */
import type { InjectionKey } from 'vue'
import type { LoopItemSelection, NodeStatus, RunEvent, RunNodeEvent, RunRecord } from '@shared/types'

/**
 * 节点卡「运行」按钮 → 编排页测试运行的桥。
 * Vue Flow 的自定义节点组件无法把事件 emit 到页面层，用 provide/inject 传递回调。
 */
export interface NodeRunResult {
  ok: boolean
  /** 成功受理的测试运行 runId：输出预览据此绑定本次运行 */
  runId?: string
  error?: string
}

export const nodeRunKey: InjectionKey<
  (nodeKey: string, loopItem?: LoopItemSelection) => Promise<NodeRunResult>
> = Symbol('node-run')

export interface StepRunState {
  nodeKey: string
  name: string
  status: NodeStatus
  durationMs: number | null
  /** 该环节的输出数据（成功时） */
  output: unknown
  /** 失败原因（失败 / 跳过时） */
  error: string | null
  /** 错误堆栈（运行记录里才有） */
  stack: string | null
  /** 进入该环节时的上下文快照（即上游喂进来的数据） */
  inputs: unknown
  /** 该环节的日志行 */
  logs: string[]
}

export type StepMap = Map<string, StepRunState>

function emptyStep(nodeKey: string): StepRunState {
  return {
    nodeKey,
    name: nodeKey,
    status: 'pending',
    durationMs: null,
    output: null,
    error: null,
    stack: null,
    inputs: null,
    logs: []
  }
}

/** 从实时事件流组装（运行中） */
export function stepStatesFromEvents(events: RunEvent[], allow?: Set<string>): StepMap {
  const map: StepMap = new Map()
  for (const event of events) {
    const key = event.nodeKey
    if (!key || (allow && !allow.has(key))) continue
    const step = map.get(key) ?? emptyStep(key)
    if (event.nodeName) step.name = event.nodeName

    if (event.type === 'node:start') {
      step.status = 'running'
      // start 事件携带进入节点时的输入快照（payload.inputs）：成功节点也留得住
      // 「上游喂了什么」，循环节点编辑器的上游数据面板依赖它
      step.inputs = readInputs(event.payload) ?? step.inputs
    }
    if (event.type === 'node:success') {
      step.status = 'success'
      step.output = event.payload ?? null
      step.durationMs = event.durationMs ?? step.durationMs
    }
    if (event.type === 'node:failed') {
      step.status = event.status === 'skipped' ? 'skipped' : 'failed'
      step.error = event.message ?? step.error
      step.durationMs = event.durationMs ?? step.durationMs
      step.inputs = readInputs(event.payload) ?? step.inputs
    }
    if (event.type === 'log' && event.message) step.logs.push(event.message)

    map.set(key, step)
  }
  return map
}

/** 从运行记录组装（跑完之后，数据完整） */
export function stepStatesFromDetail(
  record: RunRecord,
  events: RunNodeEvent[],
  allow?: Set<string>
): StepMap {
  const map: StepMap = new Map()
  const context = record.context as { nodeOutputs?: Record<string, unknown> } | null
  const outputs = context?.nodeOutputs ?? {}

  for (const event of events) {
    const key = event.nodeKey
    if (!key || (allow && !allow.has(key))) continue
    const step = map.get(key) ?? emptyStep(key)
    if (event.nodeName) step.name = event.nodeName

    if (event.event === 'start') {
      step.status = 'running'
      step.inputs = readInputs(event.payload) ?? step.inputs
    }
    if (event.event === 'success') {
      step.status = 'success'
      step.durationMs = event.durationMs ?? step.durationMs
    }
    if (event.event === 'failed') {
      step.status = event.status === 'skipped' ? 'skipped' : 'failed'
      step.error = event.message ?? step.error
      step.durationMs = event.durationMs ?? step.durationMs
      step.inputs = readInputs(event.payload) ?? step.inputs
    }
    if (event.event === 'log' && event.message) step.logs.push(event.message)

    map.set(key, step)
  }

  // 输出以运行记录里的完整数据为准（事件里的 payload 只是摘要）
  for (const [key, value] of Object.entries(outputs)) {
    if (allow && !allow.has(key)) continue
    const step = map.get(key) ?? emptyStep(key)
    step.output = value
    map.set(key, step)
  }

  // 运行级错误里带着失败节点的堆栈与截图路径
  if (record.error?.nodeKey) {
    const step = map.get(record.error.nodeKey)
    if (step) {
      step.error = step.error ?? record.error.message
      step.stack = record.error.stack ?? null
    }
  }

  return map
}

function readInputs(payload: unknown): unknown {
  if (!payload || typeof payload !== 'object') return null
  const record = payload as Record<string, unknown>
  return 'inputs' in record ? record.inputs : null
}

/** 把环节数据的 Map 合并成有序数组（顺序以画布节点顺序为准） */
export function toStepList(
  map: StepMap,
  canvasNodes: Array<{ nodeKey: string; name: string }>
): StepRunState[] {
  return canvasNodes.map((node) => {
    const step = map.get(node.nodeKey)
    if (!step) return { ...emptyStep(node.nodeKey), name: node.name }
    return { ...step, name: step.name || node.name }
  })
}
