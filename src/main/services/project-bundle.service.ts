/**
 * 项目导出 / 导入服务（bundle 载体的组装、Markdown 渲染与解析、实例重建）。
 *
 * 与 duplicateProject 的关系：复制是「应用内」的实例克隆；这里是「跨文件」的同一件事 ——
 * bundle 落盘是复制源，导入是复制目标，核心都是「新 id + 引用重映射 + 快照随迁」。
 *
 * 载体语义：
 *  - JSON：全量保真，导入即完整重建（项目 + 工作流 + 发布快照 + 画布引用重映射）；
 *  - Markdown：人读的步骤文档 + `<details>` 内嵌完整 JSON fence —— 有 JSON 就走全量导入，
 *    没有 JSON 的纯文档（手写或第三方生成）走骨架导入：按 `- [节点类型] 名称` 生成
 *    默认配置的可编辑实例，参数留给用户在编辑器里补。
 */
import { app } from 'electron'
import type { Project, ProjectCanvas, ProjectCanvasNode, WorkflowGraph, WorkflowNode, WorkflowType } from '@shared/types'
import {
  BUNDLE_KIND,
  BUNDLE_VERSION,
  zProjectBundle,
  type BundleProject,
  type BundleWorkflow,
  type ProjectBundle,
  type ProjectImportResult
} from '@shared/project-bundle'
import { createNodeFromSpec } from '@shared/node-spec'
import { projectDao } from '../store/dao/project.dao'
import { workflowDao } from '../store/dao/workflow.dao'
import { getDb } from '../store/db'
import { nowIso } from '../utils/id'
/** 画布（含循环体）里的工作流引用汇总：wfId → 引用到的发布快照 versionId 集合 */
interface WfRefs {
  versionIds: Set<string>
}

function collectRefs(canvas: ProjectCanvas, into: Map<string, WfRefs>): void {
  const walk = (nodes: ProjectCanvasNode[]): void => {
    for (const node of nodes) {
      if (node.kind === 'workflow' && node.workflowId) {
        const entry = into.get(node.workflowId) ?? { versionIds: new Set<string>() }
        if (node.versionId) entry.versionIds.add(node.versionId)
        into.set(node.workflowId, entry)
      }
      if (node.control?.body) walk(node.control.body.nodes)
    }
  }
  walk(canvas.nodes)
}

/** 深度优先收集项目树（主项目在前，嵌套子项目随后），visited 防环 */
function collectProjectTree(projectId: string, order: Project[], seen: Set<string>): void {
  if (seen.has(projectId)) return
  const project = projectDao.get(projectId)
  if (!project) return
  seen.add(projectId)
  order.push(project)
  const visit = (nodes: ProjectCanvasNode[]): void => {
    for (const node of nodes) {
      if (node.control?.body) visit(node.control.body.nodes)
      if (node.kind === 'project' && node.projectId) collectProjectTree(node.projectId, order, seen)
    }
  }
  visit(project.canvas.nodes)
}

/** 组装导出包：项目树 + 全部被引用的工作流（含被引用的发布快照） */
export function buildProjectBundle(projectId: string): ProjectBundle {
  const main = projectDao.get(projectId)
  if (!main) throw new Error('项目不存在')

  const order: Project[] = []
  collectProjectTree(projectId, order, new Set())

  const refs = new Map<string, WfRefs>()
  for (const project of order) collectRefs(project.canvas, refs)

  const workflows: BundleWorkflow[] = []
  for (const [wfId, ref] of refs) {
    const wf = workflowDao.get(wfId)
    if (!wf) continue // 悬空引用：画布校验本来就会报，导出时不拦截
    const versions = workflowDao.versions(wfId).filter((version) => ref.versionIds.has(version.id))
    workflows.push({
      id: wf.id,
      name: wf.name,
      type: wf.type,
      description: wf.description,
      tags: [...wf.tags],
      folder: wf.folder,
      draft: structuredClone(wf.draft),
      targetUrl: wf.targetUrl,
      loginMode: wf.loginMode,
      credentialId: wf.credentialId,
      environment: structuredClone(wf.environment),
      popupPolicy: wf.popupPolicy ? structuredClone(wf.popupPolicy) : null,
      versions: versions.map((version) => ({
        id: version.id,
        snapshot: structuredClone(version.snapshot),
        publishedAt: version.publishedAt ?? null
      }))
    })
  }

  const projects: BundleProject[] = order.map((project) => ({
    refId: project.id,
    name: project.name,
    description: project.description,
    canvas: structuredClone(project.canvas),
    triggerType: project.triggerType,
    cronExpr: project.cronExpr,
    timezone: project.timezone,
    resource: { ...project.resource },
    retryPolicy: { ...project.retryPolicy },
    failurePolicy: project.failurePolicy,
    popupPolicy: project.popupPolicy ? structuredClone(project.popupPolicy) : null,
    minIntervalMs: project.minIntervalMs
  }))

  return {
    kind: BUNDLE_KIND,
    version: BUNDLE_VERSION,
    exportedAt: nowIso(),
    app: app.getVersion(),
    projects,
    workflows
  }
}

/* ------------------------------------------------------------------ */
/* Markdown 渲染                                                       */
/* ------------------------------------------------------------------ */

/** 页面工作流里 flow.loop 的循环体存于 config.body，步骤文档按缩进层级展开 */
function loopBodyNodes(node: { type: string; config: Record<string, unknown> }): Array<{
  type: string
  name: string
  config: Record<string, unknown>
}> {
  if (node.type !== 'flow.loop') return []
  const body = node.config.body as { nodes?: unknown } | undefined
  if (!body || !Array.isArray(body.nodes)) return []
  return body.nodes.filter(
    (item): item is { type: string; name: string; config: Record<string, unknown> } =>
      !!item && typeof item === 'object' && typeof (item as { type?: unknown }).type === 'string'
  )
}

function renderSteps(
  nodes: Array<{ type: string; name: string; config: Record<string, unknown> }>,
  depth: number,
  lines: string[]
): void {
  for (const node of nodes) {
    lines.push(`${'  '.repeat(depth)}- [${node.type}] ${node.name}`)
    renderSteps(loopBodyNodes(node), depth + 1, lines)
  }
}

/** 画布连线文档里的名字唯一化：同名实体追加 #2/#3，解析时按同一规则去匹配 */
function uniqueName(name: string, used: Map<string, number>): string {
  const count = (used.get(name) ?? 0) + 1
  used.set(name, count)
  return count === 1 ? name : `${name}#${count}`
}

export function bundleToMarkdown(bundle: ProjectBundle): string {
  const main = bundle.projects[0]
  const used = new Map<string, number>()
  const lines: string[] = []

  lines.push(`# FlowPilot 项目：${uniqueName(main.name, used)}`)
  lines.push('')
  lines.push(`> ${main.description || '（无描述）'}`)
  lines.push('')
  lines.push(`- 导出时间：${bundle.exportedAt}`)
  lines.push(`- 应用版本：${bundle.app ?? 'unknown'}`)
  lines.push(
    `- 触发方式：${main.triggerType}${main.triggerType === 'cron' && main.cronExpr ? `（${main.cronExpr} / ${main.timezone ?? 'UTC'}）` : ''}`
  )
  lines.push('')

  // 每个工作流一节：步骤按类型列出（人读的主干），循环体缩进一层
  for (const wf of bundle.workflows) {
    lines.push(`## 工作流：${uniqueName(wf.name, used)}（${wf.type}）`)
    lines.push('')
    if (!wf.draft.nodes.length) {
      lines.push('（空流程）')
      lines.push('')
      continue
    }
    lines.push('步骤：')
    lines.push('')
    renderSteps(wf.draft.nodes, 0, lines)
    lines.push('')
  }

  // 项目画布的控制节点：骨架导入据此重建循环节点 / 条件节点
  for (const project of bundle.projects) {
    for (const node of project.canvas.nodes) {
      if (node.kind !== 'control' || !node.control) continue
      const control = node.control
      const label = control.name || (control.type === 'if' ? '条件节点' : '循环节点')
      lines.push(`## 控制节点：${uniqueName(label, used)}（${control.type}）`)
      lines.push('')
      if (control.type === 'for') {
        lines.push(`- items: ${control.items ?? 'input'}`)
        lines.push(`- maxIterations: ${control.maxIterations ?? 100}`)
        if (control.continueOnError) lines.push('- continueOnError: true')
      } else {
        lines.push(`- expression: ${control.expression ?? 'true'}`)
      }
      lines.push('')
    }
  }

  // 画布连线：名字链 `A → B → C`（同名规则与上文一致）
  lines.push('## 画布连线')
  lines.push('')
  const canvasName = (node: ProjectCanvasNode): string => {
    if (node.kind === 'control') {
      const label = node.control?.name || (node.control?.type === 'if' ? '条件节点' : '循环节点')
      return label
    }
    if (node.kind === 'project') {
      const nested = bundle.projects.find((item) => item.refId === node.projectId)
      return nested?.name ?? '外部项目'
    }
    const wf = bundle.workflows.find((item) => item.id === node.workflowId)
    return wf?.name ?? '已删除的工作流'
  }
  const nodeNames = new Map<string, string>()
  for (const node of main.canvas.nodes) nodeNames.set(node.nodeKey, canvasName(node))
  const chainText = main.canvas.edges
    .filter((edge) => nodeNames.has(edge.source) && nodeNames.has(edge.target))
    .map((edge) => `${nodeNames.get(edge.source)} → ${nodeNames.get(edge.target)}`)
  if (chainText.length) {
    lines.push(...chainText)
  } else {
    lines.push('（画布暂无连线）')
  }
  lines.push('')

  // 完整数据块：导入优先读它（全量重建）；纯文档场景没有这块也能生成骨架实例
  lines.push('<!-- 以下数据块由 FlowPilot 生成：导入时优先读取，手工编辑请勿破坏 JSON 结构 -->')
  lines.push('')
  lines.push('<details>')
  lines.push('<summary>完整数据（JSON）</summary>')
  lines.push('')
  lines.push('```json')
  lines.push(JSON.stringify(bundle, null, 2))
  lines.push('```')
  lines.push('')
  lines.push('</details>')
  lines.push('')
  return lines.join('\n')
}

/** 导出文件名（主进程侧只负责拼默认名；非法字符替换保 Windows 落盘安全） */
export function exportDefaultName(projectName: string, format: 'json' | 'md'): string {
  const safe = projectName.replace(/[\\/:*?"<>|]+/g, '_').trim() || 'project'
  return `${safe}.${format}`
}

/* ------------------------------------------------------------------ */
/* Markdown / JSON 解析                                                */
/* ------------------------------------------------------------------ */

/** 从文本里提取可识别的 bundle（details JSON fence 优先，其次任意 json fence 容错尝试） */
function extractBundle(text: string): ProjectBundle | null {
  const fences = [...text.matchAll(/```json\s*([\s\S]*?)```/g)].map((match) => match[1])
  for (const raw of fences) {
    try {
      const parsed = zProjectBundle.safeParse(JSON.parse(raw))
      if (parsed.success) return parsed.data
    } catch {
      // 这块 fence 不是合法 JSON：继续试下一块
    }
  }
  return null
}

/* ---------------- 骨架文档 ---------------- */

export interface SkeletonStep {
  type: string
  name: string
  children: SkeletonStep[]
}

export interface SkeletonWorkflow {
  name: string
  type: WorkflowType
  steps: SkeletonStep[]
}

export interface SkeletonControl {
  name: string
  controlType: 'for' | 'if'
  items?: string
  expression?: string
  maxIterations?: number
  continueOnError?: boolean
}

export interface SkeletonDoc {
  projectName: string
  workflows: SkeletonWorkflow[]
  controls: SkeletonControl[]
  /** 画布连线：每条链是实体名字序列（工作流名 / 控制节点名） */
  chains: string[][]
}

const STEP_RE = /^(\s*)-\s*\[([^\]]+)\]\s*(.*)$/

/** 步骤列表 → 树：缩进每 2 格一层，子步骤挂到最近的 loop 节点 */
function parseStepTree(lines: string[]): SkeletonStep[] {
  const roots: SkeletonStep[] = []
  // stack[i] = 缩进层级 i 当前的最后一个步骤（用于挂子步骤）
  const stack: SkeletonStep[] = []
  for (const line of lines) {
    const match = line.match(STEP_RE)
    if (!match) continue
    const depth = Math.floor(match[1].replace(/\t/g, '  ').length / 2)
    const step: SkeletonStep = { type: match[2].trim(), name: match[3].trim(), children: [] }
    if (depth <= 0 || !stack[depth - 1]) {
      roots.push(step)
      stack.length = 0
      stack[0] = step
    } else {
      stack[depth - 1].children.push(step)
      stack.length = depth
      stack[depth] = step
    }
  }
  return roots
}

/**
 * 宽容解析纯文档骨架：识别 `## 工作流：名（type）`、`- [类型] 名称` 步骤、
 * `## 控制节点：名（for|if）`、`## 画布连线` 的 `A → B` 链。
 * 这是导出格式的逆过程，但只依赖这几个标题约定，手写文档同样能导入。
 */
export function parseSkeletonDoc(text: string, fallbackName: string): SkeletonDoc | null {
  const lines = text.split(/\r?\n/)
  const doc: SkeletonDoc = { projectName: fallbackName, workflows: [], controls: [], chains: [] }

  const title = text.match(/^#\s*FlowPilot 项目[：:]\s*(.+)$/m)
  if (title) doc.projectName = title[1].trim()

  let section: 'wf' | 'control' | 'chain' | null = null
  let wfLines: string[] = []
  for (const line of lines) {
    const wfHead = line.match(/^##\s+工作流[：:]\s*(.+?)（(\w+)）\s*$/)
    if (wfHead) {
      if (section === 'wf' && wfLines.length) {
        doc.workflows[doc.workflows.length - 1].steps = parseStepTree(wfLines)
      }
      const type = wfHead[2] as WorkflowType
      if (['page', 'http', 'script'].includes(type)) {
        doc.workflows.push({ name: wfHead[1].trim(), type, steps: [] })
        section = 'wf'
        wfLines = []
      } else {
        section = null
      }
      continue
    }
    const controlHead = line.match(/^##\s+控制节点[：:]\s*(.+?)（(for|if)）\s*$/)
    if (controlHead) {
      if (section === 'wf' && wfLines.length) {
        doc.workflows[doc.workflows.length - 1].steps = parseStepTree(wfLines)
        wfLines = []
      }
      doc.controls.push({
        name: controlHead[1].trim(),
        controlType: controlHead[2] as 'for' | 'if',
        items: 'input',
        maxIterations: 100,
        expression: 'true'
      })
      section = 'control'
      continue
    }
    if (/^##\s+画布连线\s*$/.test(line)) {
      if (section === 'wf' && wfLines.length) {
        doc.workflows[doc.workflows.length - 1].steps = parseStepTree(wfLines)
        wfLines = []
      }
      section = 'chain'
      continue
    }
    if (/^#{1,6}\s/.test(line)) {
      // 其他标题：工作流段终止
      if (section === 'wf' && wfLines.length) {
        doc.workflows[doc.workflows.length - 1].steps = parseStepTree(wfLines)
        wfLines = []
      }
      section = null
      continue
    }
    if (section === 'wf') {
      if (/^\s*-\s*\[/.test(line)) wfLines.push(line)
      continue
    }
    if (section === 'control' && doc.controls.length) {
      const prop = line.match(/^-\s*(items|expression|maxIterations|continueOnError)\s*:\s*(.+)$/)
      if (prop) {
        const control = doc.controls[doc.controls.length - 1]
        const key = prop[1]
        const value = prop[2].trim()
        if (key === 'items') control.items = value
        else if (key === 'expression') control.expression = value
        else if (key === 'maxIterations') control.maxIterations = Math.max(1, Math.floor(Number(value) || 100))
        else if (key === 'continueOnError') control.continueOnError = value.trim() === 'true'
      }
      continue
    }
    if (section === 'chain' && line.trim() && !line.startsWith('<!--') && !line.startsWith('<')) {
      const chain = line.split(/→|->/).map((part) => part.trim()).filter(Boolean)
      if (chain.length >= 2) doc.chains.push(chain)
    }
  }
  if (section === 'wf' && wfLines.length) {
    doc.workflows[doc.workflows.length - 1].steps = parseStepTree(wfLines)
  }

  const meaningful = doc.workflows.length + doc.controls.length
  if (!meaningful) return null
  return doc
}

/** 入口：文本 → （bundle 全量 | 骨架文档）；两者都失败返回 null（未知格式） */
export function parseProjectFile(text: string, fallbackName: string): ProjectBundle | SkeletonDoc | null {
  // 1. 整个文件就是 bundle JSON（project:export 的 .json 载体）
  try {
    const direct = zProjectBundle.safeParse(JSON.parse(text))
    if (direct.success) return direct.data
  } catch {
    // 不是合法 JSON：继续按 Markdown 处理
  }
  // 2. Markdown 内嵌数据块（project:export 的 .md 载体 / 人写文档里粘贴的 bundle）
  return extractBundle(text) ?? parseSkeletonDoc(text, fallbackName)
}

/* ------------------------------------------------------------------ */
/* 导入：全量重建                                                       */
/* ------------------------------------------------------------------ */

/** 画布引用重映射（含循环体子画布递归）；缺失映射按「保留原值」处理（validate 会报出来） */
function remapCanvas(
  canvas: ProjectCanvas,
  wfMap: Map<string, string>,
  verMap: Map<string, string>,
  projMap: Map<string, string>
): ProjectCanvas {
  const walk = (nodes: ProjectCanvasNode[]): ProjectCanvasNode[] =>
    nodes.map((node) => {
      let next = node
      if (node.kind === 'workflow' && node.workflowId) {
        next = {
          ...node,
          workflowId: wfMap.get(node.workflowId) ?? node.workflowId,
          versionId: node.versionId ? (verMap.get(node.versionId) ?? node.versionId) : null
        }
      }
      if (node.kind === 'project' && node.projectId) {
        next = { ...next, projectId: projMap.get(node.projectId) ?? node.projectId }
      }
      if (node.control?.body) {
        next = {
          ...next,
          control: { ...node.control, body: { nodes: walk(node.control.body.nodes), edges: node.control.body.edges } }
        }
      }
      return next
    })
  return { nodes: walk(canvas.nodes), edges: canvas.edges }
}

/**
 * 全量重建：工作流（含快照）先建、项目两遍走（先建壳拿新 id，再回填重映射后的画布），
 * 整体一个事务 —— 半成品不可见。返回主项目（projects[0]）对应的新实例。
 */
export function importBundle(bundle: ProjectBundle): ProjectImportResult {
  const db = getDb()
  const warnings: string[] = []

  const newProjectId = db.transaction(() => {
    const wfMap = new Map<string, string>()
    const verMap = new Map<string, string>()

    for (const wf of bundle.workflows) {
      const created = workflowDao.insert({
        name: wf.name,
        type: wf.type,
        description: wf.description,
        tags: [...wf.tags],
        folder: wf.folder,
        draft: structuredClone(wf.draft),
        targetUrl: wf.targetUrl,
        loginMode: wf.loginMode,
        credentialId: wf.credentialId,
        environment: wf.environment ? structuredClone(wf.environment) : undefined,
        popupPolicy: wf.popupPolicy ? structuredClone(wf.popupPolicy) : undefined
      })
      wfMap.set(wf.id, created.id)
      for (const version of wf.versions) {
        const createdVersion = workflowDao.insertVersion(
          created.id,
          structuredClone(version.snapshot),
          version.publishedAt ?? undefined
        )
        verMap.set(version.id, createdVersion.id)
      }
    }

    const projMap = new Map<string, string>()
    for (const project of bundle.projects) {
      const created = projectDao.create(project.name, project.description ?? undefined)
      projMap.set(project.refId, created.id)
    }
    for (const project of bundle.projects) {
      const newId = projMap.get(project.refId)
      if (!newId) continue
      projectDao.update(newId, {
        canvas: remapCanvas(project.canvas, wfMap, verMap, projMap),
        triggerType: project.triggerType,
        cronExpr: project.cronExpr,
        timezone: project.timezone,
        resource: project.resource,
        retryPolicy: project.retryPolicy,
        failurePolicy: project.failurePolicy,
        popupPolicy: project.popupPolicy ?? undefined,
        minIntervalMs: project.minIntervalMs,
        status: 'draft'
      })
      const canvas = remapCanvas(project.canvas, wfMap, verMap, projMap)
      projectDao.syncRefs(newId, collectBundleRefs(canvas))
    }

    const mainId = projMap.get(bundle.projects[0].refId)
    if (!mainId) throw new Error('项目导入失败：主项目缺失')
    return mainId
  })()

  const created = projectDao.get(newProjectId)
  return {
    projectId: newProjectId,
    name: created?.name ?? bundle.projects[0].name,
    mode: 'full',
    warnings
  }
}

/** 与 project.service 的 collectWorkflowRefs 同语义：导入后立刻维护引用表（含循环体） */
function collectBundleRefs(
  canvas: ProjectCanvas
): Array<{ nodeKey: string; workflowId: string; versionId: string | null }> {
  const refs: Array<{ nodeKey: string; workflowId: string; versionId: string | null }> = []
  const walk = (nodes: ProjectCanvasNode[], prefix: string): void => {
    for (const node of nodes) {
      if (node.kind === 'workflow' && node.workflowId) {
        refs.push({ nodeKey: prefix + node.nodeKey, workflowId: node.workflowId, versionId: node.versionId })
      }
      if (node.control?.body) walk(node.control.body.nodes, prefix + node.nodeKey + '//')
    }
  }
  walk(canvas.nodes, '')
  return refs
}

/* ------------------------------------------------------------------ */
/* 导入：骨架生成                                                       */
/* ------------------------------------------------------------------ */

const STEP_GAP = 118

/** 步骤序列 → 线性边 */
function toLinearEdges(ids: string[], tag: string): WorkflowGraph['edges'] {
  return ids.slice(1).map((target, index) => ({ id: `e_${tag}_${index}`, source: ids[index], target }))
}

/**
 * 步骤树 → 节点列表：node-spec 默认配置 + 自动纵排布局；
 * loop 的 children 生成子图塞进 config.body，非 loop 的子步骤平铺回主体。
 */
function buildSkeletonNodes(steps: SkeletonStep[], warnings: string[], tag: string): { ids: string[]; nodes: WorkflowNode[] } {
  const nodes: WorkflowNode[] = []
  const ids: string[] = []
  steps.forEach((step, index) => {
    let node: WorkflowNode
    try {
      node = createNodeFromSpec(step.type, { x: 80, y: 60 + index * STEP_GAP })
    } catch {
      warnings.push(`未知的节点类型「${step.type}」（步骤「${step.name}」）已跳过`)
      return
    }
    if (step.name) node.name = step.name
    if (step.children.length) {
      if (step.type === 'flow.loop') {
        const body = buildSkeletonNodes(step.children, warnings, `${tag}_body`)
        node.config.body = { nodes: body.nodes, edges: toLinearEdges(body.ids, tag) } satisfies WorkflowGraph
      } else {
        warnings.push(`步骤「${step.name}」不支持子步骤，其子步骤已平铺到主体`)
        const flat = buildSkeletonNodes(step.children, warnings, `${tag}_flat`)
        nodes.push(...flat.nodes)
        ids.push(...flat.ids)
      }
    }
    nodes.push(node)
    ids.push(node.id)
  })
  return { ids, nodes }
}

function skeletonGraph(steps: SkeletonStep[], warnings: string[], tag: string): WorkflowGraph {
  const { ids, nodes } = buildSkeletonNodes(steps, warnings, tag)
  return { nodes, edges: toLinearEdges(ids, tag) }
}

/**
 * 骨架导入：按文档描述生成「结构正确、参数待补」的可编辑实例。
 * 与全量导入不同，这里没有历史快照与凭证可迁 —— 工作流以草稿形态诞生，
 * 项目回到 draft 态走正常的测试 → 发布流程。
 */
export function importSkeleton(doc: SkeletonDoc): ProjectImportResult {
  const db = getDb()
  const warnings: string[] = []

  const newProjectId = db.transaction(() => {
    const wfByName = new Map<string, string>()

    for (const wf of doc.workflows) {
      const draft = skeletonGraph(wf.steps, warnings, wf.name.slice(0, 6).replace(/\W/g, '') || 'skel')
      const created = workflowDao.insert({
        name: wf.name,
        type: wf.type,
        description: '由 Markdown 骨架导入生成，参数待补全',
        tags: [],
        folder: null,
        draft,
        targetUrl: null,
        loginMode: 'guest',
        credentialId: null
      })
      wfByName.set(wf.name, created.id)
    }

    const canvasNodes: ProjectCanvasNode[] = []
    const entityKeys = new Map<string, string>()

    doc.controls.forEach((control, index) => {
      const nodeKey = `ctrl_${index}_${Math.random().toString(36).slice(2, 7)}`
      canvasNodes.push({
        nodeKey,
        kind: 'control',
        workflowId: null,
        projectId: null,
        versionId: null,
        position: { x: 80 + index * 60, y: 340 },
        control: {
          type: control.controlType,
          name: control.name,
          items: control.controlType === 'for' ? (control.items ?? 'input') : undefined,
          maxIterations: control.controlType === 'for' ? (control.maxIterations ?? 100) : undefined,
          continueOnError: control.controlType === 'for' ? control.continueOnError : undefined,
          expression: control.controlType === 'if' ? (control.expression ?? 'true') : undefined
        }
      })
      entityKeys.set(control.name, nodeKey)
    })

    doc.workflows.forEach((wf, index) => {
      if (entityKeys.has(wf.name)) {
        warnings.push(`存在同名实体「${wf.name}」，画布引用只保留第一个`)
        return
      }
      const workflowId = wfByName.get(wf.name)
      if (!workflowId) return
      const nodeKey = `wf_${index}_${Math.random().toString(36).slice(2, 7)}`
      canvasNodes.push({
        nodeKey,
        kind: 'workflow',
        workflowId,
        projectId: null,
        versionId: null,
        position: { x: 80 + index * 60, y: 80 }
      })
      entityKeys.set(wf.name, nodeKey)
    })

    const edges = [] as ProjectCanvas['edges']
    for (const chain of doc.chains) {
      for (let i = 1; i < chain.length; i++) {
        const source = entityKeys.get(chain[i - 1])
        const target = entityKeys.get(chain[i])
        if (!source || !target) {
          const missing = !source ? chain[i - 1] : chain[i]
          warnings.push(`画布连线引用「${missing}」没有对应的工作流或控制节点，已跳过`)
          continue
        }
        if (edges.some((edge) => edge.source === source && edge.target === target)) continue
        edges.push({ id: `e_imp_${edges.length}`, source, target, sourceHandle: null, targetHandle: null })
      }
    }

    const created = projectDao.create(doc.projectName, '由 Markdown 导入生成')
    projectDao.update(created.id, { canvas: { nodes: canvasNodes, edges } })
    projectDao.syncRefs(created.id, collectBundleRefs({ nodes: canvasNodes, edges }))
    return created.id
  })()

  const created = projectDao.get(newProjectId)
  return {
    projectId: newProjectId,
    name: created?.name ?? doc.projectName,
    mode: 'skeleton',
    warnings
  }
}

/** 文件内容分派：bundle 走全量，纯文档走骨架；两者都不是则报错（渲染层 toast） */
export function importProjectContent(text: string, fileName: string): ProjectImportResult {
  const parsed = parseProjectFile(text, fileName.replace(/\.(json|md|markdown|txt)$/i, ''))
  if (!parsed) {
    throw new Error('无法识别的文件格式：需要 FlowPilot 导出的 JSON、带数据块的 Markdown，或含「## 工作流」步骤的文档')
  }
  // 只有 bundle 带 projects 字段 —— 以此区分全量重建与骨架生成
  if ('projects' in parsed) return importBundle(parsed)
  return importSkeleton(parsed)
}
