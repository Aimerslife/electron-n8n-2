/**
 * 编排上下文里 `{{input.x}}` 引用的取值工具。
 *
 * 语义与引擎 runner 的端口装配对齐：节点 input 端口的值来自上游输出——
 * 边指定了 sourceHandle 就取该字段，否则取上游完整输出；
 * 同时返回上游完整输出，供「input 被收窄后 `{{input.a.b}}` 仍能解析」的兜底
 * （引擎侧对应 RunContext.inputFallbacks）。
 * 数据源是项目最近一次测试运行记录（context.nodeOutputs），与上游数据面板一致。
 */
import { api } from '@/lib/api'
import type { Project } from '@shared/types'

export type InputPortState =
  | {
      status: 'ok'
      /** 引擎装配语义下目标节点的 input 端口值（连线选中的那个上游端口） */
      input: unknown
      /** 上游节点的完整输出（按端口展开，已剥离 __steps 等旁挂） */
      fullOutput: Record<string, unknown>
      /** 实际被选中的上游端口名（未选中时取第一个端口） */
      inputPortKey: string | undefined
    }
  | { status: 'no-upstream' }
  | { status: 'no-run' }

/**
 * 独立编辑器（无 ?project=&node= 上下文）反查编排归属：
 * 找出画布里引用了该工作流的项目节点，优先返回带最近测试运行的项目，
 * 让从工作空间直接打开的编辑器也能预览 {{input.x}} 的实际数据。
 * 返回 null 表示该工作流未被任何编排引用。
 */
export async function findWorkflowContext(
  workflowId: string
): Promise<{ projectId: string; nodeKey: string } | null> {
  const projects = await api.project.list().catch(() => [] as Project[])
  let fallback: { projectId: string; nodeKey: string } | null = null
  for (const project of projects) {
    const node = project.canvas.nodes.find((item) => item.workflowId === workflowId)
    if (!node) continue
    const hit = { projectId: project.id, nodeKey: node.nodeKey }
    if (project.lastTestRunId) return hit
    fallback ??= hit
  }
  return fallback
}

/** 解析目标节点的 input 端口在最近一次测试运行里的实际数据 */
export async function loadInputPort(projectId: string, nodeKey: string): Promise<InputPortState> {
  const project = await api.project.get(projectId).catch(() => null)
  if (!project) return { status: 'no-run' }

  const edges = project.canvas.edges.filter(
    (edge) => edge.target === nodeKey && (!edge.targetHandle || edge.targetHandle === 'input')
  )
  if (!edges.length) return { status: 'no-upstream' }
  if (!project.lastTestRunId) return { status: 'no-run' }

  const detail = await api.log.detail(project.lastTestRunId).catch(() => null)
  const outputs =
    (detail?.record.context as { nodeOutputs?: Record<string, unknown> } | null)?.nodeOutputs ?? {}
  if (!edges.some((edge) => edge.source in outputs)) return { status: 'no-run' }

  // 与 runner 相同的装配：显式 sourceHandle 取该字段，否则传递上游完整输出；多条边后者覆盖前者
  let input: unknown
  let inputPortKey: string | undefined
  let fullOutput: Record<string, unknown> = {}
  for (const edge of edges) {
    const output = stripSidecar(outputs[edge.source])
    if (output === undefined) continue
    const record = (output ?? {}) as Record<string, unknown>
    fullOutput = record
    const key = edge.sourceHandle && edge.sourceHandle in record ? edge.sourceHandle : undefined
    input = key === undefined ? record : record[key]
    inputPortKey = key
  }
  return { status: 'ok', input, fullOutput, inputPortKey }
}

/** 编排执行器会在输出里塞 __steps 等旁挂数据，引用取值不应看到它们 */
export function stripSidecar(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const clone = { ...(value as Record<string, unknown>) }
  let stripped = false
  for (const key of Object.keys(clone)) {
    if (key.startsWith('__')) {
      delete clone[key]
      stripped = true
    }
  }
  return stripped ? clone : value
}

/** 沿 `input.a.b[0]` 形式的路径下钻取值（根标识 input 由调用方传入的完整路径） */
export function pickPath(root: unknown, exprPath: string): unknown {
  return exprPath
    .split('.')
    .slice(1)
    .reduce<unknown>((acc, seg) => {
      if (acc === null || acc === undefined) return undefined
      if (Array.isArray(acc)) return acc[Number(seg)]
      if (typeof acc === 'object') return (acc as Record<string, unknown>)[seg]
      return undefined
    }, root)
}

/** 引用值的小字号预览文本（对象截断为 JSON 摘要） */
export function previewText(value: unknown, max = 64): string {
  if (value === null || value === undefined) return 'null'
  if (Array.isArray(value)) return `[${value.length} 项]`
  if (typeof value === 'object') {
    const text = JSON.stringify(value)
    return text.length > max ? `${text.slice(0, max)}…` : text
  }
  const text = String(value)
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/** 引用值的完整文本（复制用）：对象展开为带缩进的 JSON，标量原样 */
export function fullText(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'object') return JSON.stringify(value, null, 2)
  return String(value)
}
