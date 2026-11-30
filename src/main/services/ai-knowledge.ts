/**
 * AI 项目知识库（实时组装，无缓存）。
 *
 * 解决「AI 不理解我的项目」：此前聊天生成/编辑器问答/失败诊断只看当前工作流
 * 的草稿，看不到项目画布结构、工作流之间的编排关系、以及库里其他可用工作流。
 *
 * 「随时更新」的实现方式刻意做成了**无缓存**：每次 AI 请求都重新从 DB 读取
 * 项目与工作流数据拼出知识文本 —— 用户新建/修改项目、调整画布、改工作流之后，
 * 下一轮对话 AI 看到的就是最新结构，不存在过期知识需要手动刷新的问题。
 *
 * 业务语义（AI 无法自己推断的部分）由用户维护，同样实时读取：
 *  - 项目的「描述」字段（新建项目/项目列表可填）；
 *  - 工作流的名称、标签、以及 AI 卡片目标（card.goal，聊天页生成卡片时写入）；
 *  - 工作流的输出端口 key（outputsOf 回调）与 HTTP 节点的 URL —— 写连线
 *    sourceHandle、items 表达式、判断「这个工作流到底请求了什么」的事实依据，
 *    不再让模型凭名称猜。
 */
import type { PortDef, Project, ProjectCanvas, ProjectCanvasNode, WorkflowGraph, WorkflowSummary } from '@shared/types'

/** 知识文本整体体积闸门（字符）。超出则尾部截断 —— 防 token 爆炸 */
export const KNOWLEDGE_MAX_CHARS = 8_000
/** 最多展开的项目数（超出截断，画布照常列名但不展开编排） */
const MAX_PROJECTS = 12
/** 未被项目引用的「散装」工作流最多列出的条数 */
const MAX_LOOSE_WORKFLOWS = 24
/** 单条「组成」行最多列出的节点数 */
const MAX_COMPOSE_NODES = 12

/** 画布（含循环体递归）引用的工作流 id 集合 */
export function collectReferencedWorkflowIds(
  canvas: ProjectCanvas | null | undefined,
  into: Set<string> = new Set()
): Set<string> {
  for (const node of canvas?.nodes ?? []) {
    if (node.kind === 'workflow' && node.workflowId) into.add(node.workflowId)
    if (node.kind === 'control' && node.control?.body) collectReferencedWorkflowIds(node.control.body, into)
  }
  return into
}

const TYPE_LABEL: Record<string, string> = {
  page: '页面',
  script: '脚本',
  http: '数据请求'
}

/** 工作流的一句话身份：类型中文名 + 节点数 + 卡片目标/标签 */
function workflowIdentity(item: WorkflowSummary): string {
  const parts: string[] = [`${TYPE_LABEL[item.type] ?? item.type}型`, `${item.nodeCount} 节点`]
  const goal = item.card?.goal?.trim()
  if (goal) parts.push(`目标：${goal}`)
  else if (item.tags.length) parts.push(`标签：${item.tags.join('/')}`)
  return parts.join(' · ')
}

/** 工作流草稿 → 「组成」一行：按连线顺序拼节点名（无连线按数组序，逗号分隔） */
function composeLine(draft: WorkflowGraph | null): string | null {
  if (!draft?.nodes?.length) return null
  const nameOf = new Map<string, string>()
  for (const node of draft.nodes) {
    // HTTP 节点带上请求 URL（截 100 字符）：AI 判断「这一步访问了什么接口」的事实
    const url = node.type === 'http.request' && typeof node.config?.url === 'string' ? node.config.url.trim() : ''
    nameOf.set(
      node.id,
      url ? `${node.name}(${node.type} ${url.slice(0, 100)})` : `${node.name}(${node.type})`
    )
  }
  // 沿连线走链：入度>0 且有上游的节点按边序接龙，剩余节点按数组序补尾
  const hasUpstream = new Set(draft.edges.map((edge) => edge.target))
  const heads = draft.nodes.filter((node) => !hasUpstream.has(node.id)).map((node) => node.id)
  const chains: string[] = []
  const used = new Set<string>()
  const walk = (id: string, acc: string[]): void => {
    if (used.has(id) || acc.length >= MAX_COMPOSE_NODES) return
    used.add(id)
    acc.push(nameOf.get(id) ?? id)
    const next = draft.edges.find((edge) => edge.source === id && !used.has(edge.target))
    if (next) walk(next.target, acc)
  }
  for (const head of heads) {
    const acc: string[] = []
    walk(head, acc)
    if (acc.length) chains.push(acc.join(' → '))
  }
  for (const node of draft.nodes) {
    if (!used.has(node.id) && chains.join('、').length < 400) chains.push(nameOf.get(node.id) ?? node.id)
  }
  const text = chains.join('；')
  return text ? `组成：${text}` : null
}

/** 输出端口定义 → 「端口」一行：下游连线 sourceHandle 与 items 表达式首键的事实依据 */
function portsLine(outputs: PortDef[] | null | undefined): string | null {
  const ports = (outputs ?? []).map((port) => `${port.key}:${port.dataType}`)
  return ports.length ? `端口：输出 ${ports.join('、')}` : null
}

/** 控制节点标签（for 带迭代表达式，if 带条件表达式） */
function controlLabel(node: ProjectCanvasNode): string {
  const control = node.control
  if (!control) return '控制节点'
  return control.type === 'for'
    ? `循环 for（items=${control.items ?? ''}）`
    : `条件 if（${control.expression ?? ''}）`
}

/** 画布编排 → 紧凑文本：节点定义行 + 顶层连线行；循环体内联展开 */
function canvasFlowText(canvas: ProjectCanvas, labelOf: (workflowId: string) => string, indent: string): string[] {
  const lines: string[] = []
  const nodeLabel = (node: ProjectCanvas['nodes'][number]): string => {
    if (node.kind === 'workflow' && node.workflowId) return `「${labelOf(node.workflowId)}」`
    if (node.kind === 'project') return `子项目引用`
    if (node.kind === 'control') return controlLabel(node)
    return node.nodeKey
  }
  for (const node of canvas.nodes ?? []) {
    let line = `${indent}${node.nodeKey}=${nodeLabel(node)}`
    if (node.kind === 'control' && node.control?.body?.nodes?.length) {
      // 体内一行带出：按体内连线拼箭头流（无边则逗号分隔）
      const body = node.control.body
      const bodyName = new Map<string, string>()
      for (const inner of body.nodes) bodyName.set(inner.nodeKey, nodeLabel(inner))
      const bodyParts: string[] = []
      const bodyUsed = new Set<string>()
      const bodyHasUpstream = new Set(body.edges.map((edge) => edge.target))
      const walk = (key: string, acc: string[]): void => {
        if (bodyUsed.has(key)) return
        bodyUsed.add(key)
        acc.push(`${key}=${bodyName.get(key) ?? key}`)
        const next = body.edges.find((edge) => edge.source === key && !bodyUsed.has(edge.target))
        if (next) walk(next.target, acc)
      }
      for (const inner of body.nodes) {
        if (!bodyHasUpstream.has(inner.nodeKey)) walk(inner.nodeKey, bodyParts)
      }
      for (const inner of body.nodes) {
        if (!bodyUsed.has(inner.nodeKey)) bodyParts.push(`${inner.nodeKey}=${bodyName.get(inner.nodeKey) ?? inner.nodeKey}`)
      }
      line += ` 体内[${bodyParts.join(' → ')}]`
    }
    lines.push(line)
  }
  const edges = canvas.edges ?? []
  if (edges.length) {
    lines.push(`${indent}连线：${edges.map((edge) => `${edge.source}→${edge.target}`).join('、')}`)
  }
  return lines
}

export interface ProjectKnowledgeInput {
  projects: Project[]
  workflows: WorkflowSummary[]
  /** 只会对画布引用的工作流调用；返回 null 表示草稿为空/读不到 */
  draftOf: (workflowId: string) => WorkflowGraph | null
  /**
   * 工作流级输出端口定义（key+dataType，来自草稿末端节点）。只对画布引用的工作流
   * 调用；缺省/返回 null = 不注入端口行。给模型「这个工作流的输出能连什么、
   * items 表达式首键是什么」的事实，避免凭名称猜。
   */
  outputsOf?: (workflowId: string) => PortDef[] | null
  /**
   * 聊天页当前关联（选中）的项目：置顶完整展开，并在头部显式告知模型「默认围绕它
   * 回答与编排」；其余项目仅列名一行（不展开画布），既聚焦又控制体积。
   * 缺省 = 全部项目平铺（旧行为）。
   */
  focusProjectId?: string | null
}

/** 组装知识文本。返回空字符串表示「无可说的知识」，调用方应跳过注入 */
export function buildProjectKnowledgeText(input: ProjectKnowledgeInput): string {
  const { workflows, draftOf } = input
  // 聚焦项目在全量里找（不受 MAX_PROJECTS 截断影响），找不到 = 未关联或已删，回落平铺
  const focus = input.focusProjectId
    ? (input.projects.find((project) => project.id === input.focusProjectId) ?? null)
    : null
  const projects = input.projects.filter((project) => project !== focus).slice(0, MAX_PROJECTS)
  if (!projects.length && !workflows.length && !focus) return ''

  const labelById = new Map<string, string>()
  for (const item of workflows) labelById.set(item.id, item.name)
  const labelOf = (workflowId: string): string => labelById.get(workflowId) ?? workflowId

  // 画布引用的工作流给「组成」详情（跨项目去重）；其余归入散装清单
  const referenced = new Set<string>()
  const header = (project: Project): string => {
    const triggers =
      project.triggerType === 'cron' && project.cronExpr
        ? `定时 ${project.cronExpr}${project.scheduleArmed ? ' 已启用' : ''}`
        : '手动触发'
    const status = project.status === 'published' ? '已发布' : '草稿'
    return `■ 项目「${project.name}」（${status} · ${triggers} · ${countCanvasNodes(project.canvas)} 节点）`
  }
  const lines: string[] = [
    focus
      ? `【项目知识】用户当前选中的项目是「${focus.name}」——回答与编排默认围绕它进行。以下是实时结构，必须与此一致。`
      : '【项目知识】以下是当前全部项目与工作流库的实时结构，回答与编排时必须与此一致。'
  ]
  const pushProject = (project: Project, withCanvas: boolean): void => {
    lines.push(header(project))
    const desc = project.description?.trim()
    if (desc) lines.push(`  业务说明：${desc}`)
    if (withCanvas && project.canvas?.nodes?.length) {
      lines.push('  编排：')
      lines.push(...canvasFlowText(project.canvas, labelOf, '    '))
      for (const id of collectReferencedWorkflowIds(project.canvas)) referenced.add(id)
    }
  }

  // 聚焦项目置顶完整展开；其余项目仅列名 + 业务说明（不展开编排，省 token 保持聚焦）
  if (focus) pushProject(focus, true)
  for (const project of projects) pushProject(project, !focus)

  // 工作流库清单优先排在详情之前：尾部截断时 id/名称清单必须保住，
  // 否则用户点名「用库里那个 XX」时模型看不到它，只能编造 workflowId。
  const loose = workflows.filter((item) => !item.archived && !referenced.has(item.id)).slice(0, MAX_LOOSE_WORKFLOWS)
  if (loose.length) {
    lines.push('■ 工作流库（未被项目引用，可直接编排进项目）：')
    for (const item of loose) lines.push(`- ${item.name}（${workflowIdentity(item)}）`)
  }

  // 画布引用工作流的组成详情（跨项目去重）——放最后，预算不足时先被截掉
  const detailLines: string[] = []
  for (const item of workflows) {
    if (!referenced.has(item.id) || item.archived) continue
    const rows = [`${item.name}（${workflowIdentity(item)}）`]
    const compose = composeLine(draftOf(item.id))
    if (compose) rows.push(`  ${compose}`)
    const ports = portsLine(input.outputsOf?.(item.id))
    if (ports) rows.push(`  ${ports}`)
    detailLines.push(`● ${rows.join('\n  ')}`)
  }
  if (detailLines.length) {
    lines.push('■ 项目内工作流组成：')
    lines.push(...detailLines)
  }

  // 聚焦模式预算翻倍：只展开一个项目，宁可多注入上下文，也不要组成/端口这些语义段被拦腰截断
  const budget = focus ? KNOWLEDGE_MAX_CHARS * 2 : KNOWLEDGE_MAX_CHARS
  const text = lines.join('\n')
  if (text.length > budget) {
    return `${text.slice(0, budget)}\n…（项目知识过长已截断）`
  }
  return text
}

function countCanvasNodes(canvas: ProjectCanvas | null | undefined): number {
  let count = 0
  for (const node of canvas?.nodes ?? []) {
    count += 1
    if (node.kind === 'control' && node.control?.body) count += countCanvasNodes(node.control.body)
  }
  return count
}
