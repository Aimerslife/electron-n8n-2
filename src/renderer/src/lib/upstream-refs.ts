/**
 * 编排上下文里 `{{run.x}}`（也可用于 `{{input.x}}`）引用的取值工具。
 *
 * 语义与引擎 runner 的端口装配对齐：节点 input 端口的值来自上游输出——
 * 边指定了 sourceHandle 就取该字段，否则取上游完整输出；
 * 同时返回上游完整输出，供「`run` 被收窄后仍能解析深层路径」的兜底
 * （引擎侧对应 RunContext.inputFallbacks）。
 * 数据源是项目最近一次测试运行记录（context.nodeOutputs），与上游数据面板一致。
 */
import { api } from '@/lib/api'
import { unwrapJsonForDisplay } from '@/lib/preview'
import type { Project } from '@shared/types'

export type InputPortState =
  | {
      status: 'ok'
      /** 引擎装配语义下目标节点 input 端口的值：画布连线传递的上游完整输出 */
      input: unknown
      /** 上游节点的完整输出（按端口展开，已剥离 __steps 等旁挂），与 input 相同 */
      fullOutput: Record<string, unknown>
      /** 历史字段：画布连线不再按端口收窄，恒为 undefined（保留以免动调用方结构） */
      inputPortKey: string | undefined
    }
  | { status: 'no-upstream' }
  | { status: 'no-run' }

/**
 * 独立编辑器（无 ?project=&node= 上下文）反查编排归属：
 * 找出画布里引用了该工作流的项目节点，优先返回带最近测试运行的项目，
 * 让从工作空间直接打开的编辑器也能预览 {{run.x}} / {{input.x}} 的实际数据。
 * 返回 null 表示该工作流未被任何编排引用。
 */
export async function findWorkflowContext(
  workflowId: string
): Promise<{ projectId: string; nodeKey: string } | null> {
  const projects = await api.project.list().catch(() => [] as Project[])
  let fallback: { projectId: string; nodeKey: string } | null = null
  for (const project of projects) {
    let node = project.canvas.nodes.find((item) => item.workflowId === workflowId)
    // 循环体内部引用：key 带「循环节点key//」前缀，反查同样认领（编辑器据此取迭代数据）
    if (!node) {
      for (const item of project.canvas.nodes) {
        const inner = item.control?.body?.nodes.find((child) => child.workflowId === workflowId)
        if (inner) {
          node = { ...inner, nodeKey: `${item.nodeKey}//${inner.nodeKey}` }
          break
        }
      }
    }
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

  // 循环体内部节点：key 是「循环节点key//内部key」，连线在 body 子画布里
  const sep = nodeKey.indexOf('//')
  if (sep > 0) return loadBodyInputPort(project, nodeKey.slice(0, sep), nodeKey.slice(sep + 2))

  const edges = project.canvas.edges.filter(
    (edge) => edge.target === nodeKey && (!edge.targetHandle || edge.targetHandle === 'input')
  )
  if (!edges.length) return { status: 'no-upstream' }
  if (!project.lastTestRunId) return { status: 'no-run' }

  const detail = await api.log.detail(project.lastTestRunId).catch(() => null)
  const outputs =
    (detail?.record.context as { nodeOutputs?: Record<string, unknown> } | null)?.nodeOutputs ?? {}
  if (!edges.some((edge) => edge.source in outputs)) return { status: 'no-run' }

  // 与引擎装配（composeProjectGraph → runner）相同的语义：画布连线传递上游**完整输出**，
  // input 即完整输出对象。存储边上的 sourceHandle 只是画布单锚点的挂载标签，
  // 不再表达「收窄到该端口」。
  let input: unknown
  let fullOutput: Record<string, unknown> = {}
  for (const edge of edges) {
    const output = stripSidecar(outputs[edge.source])
    if (output === undefined) continue
    fullOutput = (output ?? {}) as Record<string, unknown>
    input = fullOutput
  }
  return { status: 'ok', input, fullOutput, inputPortKey: undefined }
}

/**
 * 循环体内部节点的 input 解析。
 *
 * 引擎执行时循环体里每个节点对每一项各跑一遍，节点在 nodeOutputs 里留下的是
 * 最后一轮的结果；编辑器测试运行取数据要对齐「首轮」语义：
 *  - 内部首节点（无 body 入边）：input 是迭代数组的第一项 —— 从循环节点输出里
 *    取 items[0]（done 汇总 `{done:{items,…}}` 与运行摘要 `{items,…}` 两种形态都认）；
 *  - 内部非首节点：取 body 上游节点（复合 key）最近一轮的输出，供 {{input.x}} 引用预览。
 */
async function loadBodyInputPort(
  project: Project,
  forKey: string,
  innerKey: string
): Promise<InputPortState> {
  const owner = project.canvas.nodes.find((node) => node.nodeKey === forKey)
  const body = owner?.control?.body
  if (!body) return { status: 'no-upstream' }

  if (!project.lastTestRunId) return { status: 'no-run' }
  const detail = await api.log.detail(project.lastTestRunId).catch(() => null)
  const outputs =
    (detail?.record.context as { nodeOutputs?: Record<string, unknown> } | null)?.nodeOutputs ?? {}
  if (!outputs[forKey]) return { status: 'no-run' }

  const incoming = body.edges.filter((edge) => edge.target === innerKey)
  if (!incoming.length) {
    // 内部首节点：直接吃迭代项 —— 给上游数组的第一项
    const loopOutput = outputs[forKey] as { done?: { items?: unknown[] }; items?: unknown[] } | null
    const items = loopOutput?.done?.items ?? loopOutput?.items
    if (!Array.isArray(items) || !items.length) return { status: 'no-run' }
    const first = items[0]
    return {
      status: 'ok',
      input: first,
      fullOutput: (first && typeof first === 'object' && !Array.isArray(first)
        ? (first as Record<string, unknown>)
        : { value: first }) as Record<string, unknown>,
      inputPortKey: undefined
    }
  }

  // 内部非首节点：取 body 上游节点的最近一轮输出
  const sources = incoming
    .map((edge) => edge.source)
    .filter((source) => `${forKey}//${source}` in outputs)
  if (!sources.length) return { status: 'no-run' }
  let input: unknown
  let fullOutput: Record<string, unknown> = {}
  for (const source of sources) {
    const output = stripSidecar(outputs[`${forKey}//${source}`])
    if (output === undefined) continue
    fullOutput = (output ?? {}) as Record<string, unknown>
    input = fullOutput
  }
  return { status: 'ok', input, fullOutput, inputPortKey: undefined }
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

/** 前端模板解析的取值根：与引擎 template.ts 的 input / run / vars / env 对齐 */
export interface TemplateRoots {
  /** 上游最近数据：测试运行时引擎把它当作 runInput，`run.a` 与 `input.a` 同源 */
  input?: unknown
  /** 上游完整输出：input 被收窄时的兜底（引擎侧是 RunContext.inputFallbacks） */
  fallback?: unknown
  /** 环境变量（`{{vars.K}}`） */
  vars?: Record<string, string>
  /** 环境变量（`{{env.K}}`，与 vars 同一张表） */
  env?: Record<string, string>
}

/**
 * 前端版的 `{{...}}` 解析，只服务编辑器预览（如输出映射路径里的 {{input.index}}）。
 *
 * 引擎侧解析见 main/engine/template.ts；这里不去复刻 run 的累计视图，
 * 只覆盖 input / run / vars / env 四个根，解析不到的原样保留并回传路径名，
 * 让界面能区分「路径写错」（invalid）和「运行时才有值」（runtime）。
 */
export function resolveTemplatePreview(
  text: string,
  roots: TemplateRoots
): { text: string; unresolved: string[] } {
  const unresolved: string[] = []
  const out = text.replace(/\{\{\s*([A-Za-z_][\w.]*)\s*\}\}/g, (raw, exprPath: string) => {
    const value = resolveRef(exprPath, roots)
    if (value === undefined) {
      unresolved.push(exprPath)
      return raw
    }
    // 与引擎 resolveTemplate 对齐：标量原样，对象/数组走 JSON 文本
    return typeof value === 'string' ? value : JSON.stringify(value)
  })
  return { text: out, unresolved: [...new Set(unresolved)] }
}

function resolveRef(exprPath: string, roots: TemplateRoots): unknown {
  const root = exprPath.split('.')[0]
  // pickPath 会自己吃掉路径里的根标识（input./run./vars.），这里直接把根值传进去
  if (root === 'vars') return pickPath(roots.vars ?? {}, exprPath)
  if (root === 'env') return pickPath(roots.env ?? {}, exprPath)
  if (root === 'input' || root === 'run') {
    const direct = pickPath(roots.input, exprPath)
    return direct !== undefined ? direct : pickPath(roots.fallback, exprPath)
  }
  return undefined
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

/** 引用值的完整文本（复制用）：对象展开为带缩进的 JSON（字符串 JSON 先解包），标量原样 */
export function fullText(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'object') return JSON.stringify(unwrapJsonForDisplay(value), null, 2)
  return String(value)
}
