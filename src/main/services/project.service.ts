/**
 * M6 项目编排服务：装配图 / 画布校验 / 保存画布 / 发布锁快照。
 *
 * 边界说明：这里**不执行**任何东西 —— 执行统一交给引擎（run.service + runGraph），
 * 本服务的产出是一个可执行的 `WorkflowGraph`（每个画布节点 = 一个 `flow.workflow` 节点）。
 */
import type {
  PortDef,
  Project,
  ProjectCanvas,
  ProjectIssue,
  ProjectValidation,
  Workflow,
  WorkflowEdge,
  WorkflowGraph,
  WorkflowNode,
  WorkflowType
} from '@shared/types'
import {
  PROJECT_PORTS,
  WORKFLOW_INPUT_PORTS,
  deriveWorkflowPorts,
  findCyclicNodes,
  findPort,
  isPortCompatible,
  portMismatchText
} from '@shared/port'
import type { ProjectRunMode } from '../engine/executors/workflow'
import { normalizeCanvas, projectDao } from '../store/dao/project.dao'
import { workflowDao } from '../store/dao/workflow.dao'

/** 画布节点 + 被引用工作流的解析结果（渲染层画布与主进程校验共用同一份推导） */
export interface ResolvedProjectNode {
  nodeKey: string
  kind: 'workflow' | 'project'
  workflowId: string | null
  /** kind = project 时指向被嵌套的项目 */
  projectId: string | null
  versionId: string | null
  workflow: Workflow | null
  name: string
  type: WorkflowType | null
  inputs: PortDef[]
  outputs: PortDef[]
  /** 命中的快照版本号（versionId 失效时为 null） */
  pinnedVersion: number | null
  /** 被引用工作流的草稿比锁定快照更新（发布后可复现性下降） */
  draftBehind: boolean
}

export interface ResolvedProject {
  project: Project
  nodes: ResolvedProjectNode[]
}

function requireProject(id: string): Project {
  const project = projectDao.get(id)
  if (!project) throw new Error('项目不存在')
  return project
}

/** 把画布节点解析成「节点 + 工作流 + 端口」 */
export function resolveProject(id: string): ResolvedProject {
  const project = requireProject(id)
  const nodes: ResolvedProjectNode[] = project.canvas.nodes.map((canvasNode) => {
    // 子项目节点：端口固定（input/result），不做快照推导 —— 子项目按自身发布状态运行
    if (canvasNode.kind === 'project') {
      const nested = canvasNode.projectId ? projectDao.get(canvasNode.projectId) : null
      return {
        nodeKey: canvasNode.nodeKey,
        kind: 'project' as const,
        workflowId: null,
        projectId: canvasNode.projectId ?? null,
        versionId: null,
        workflow: null,
        name: nested?.name ?? '已删除的项目',
        type: null,
        inputs: PROJECT_PORTS.inputs,
        outputs: PROJECT_PORTS.outputs,
        pinnedVersion: null,
        draftBehind: false
      }
    }

    const workflow = workflowDao.get(canvasNode.workflowId ?? '')
    const ports = deriveWorkflowPorts(workflow)
    let pinnedVersion: number | null = null
    let draftBehind = false

    if (workflow && canvasNode.versionId) {
      const version = workflowDao.versions(workflow.id).find((item) => item.id === canvasNode.versionId)
      if (version) {
        pinnedVersion = version.version
        /**
         * ISO 时间串可以直接字典序比较。
         * `publishedAt` 在历史数据里可能为 NULL（早期迁移未约束非空）：
         * 此时无法判断先后，按「不知道就不报警」处理，避免把每条引用都标成落后。
         */
        draftBehind = version.publishedAt ? workflow.updatedAt > version.publishedAt : false
      }
    }

    return {
      nodeKey: canvasNode.nodeKey,
      kind: 'workflow' as const,
      workflowId: canvasNode.workflowId,
      projectId: null,
      versionId: canvasNode.versionId ?? null,
      workflow,
      name: workflow?.name ?? '已删除的工作流',
      type: workflow?.type ?? null,
      inputs: ports.inputs,
      outputs: ports.outputs,
      pinnedVersion,
      draftBehind
    }
  })
  return { project, nodes }
}

/** 项目嵌套环检测：返回命中的项目 id（null = 无环） */
function detectProjectCycle(projectId: string, seen: Set<string>, depth = 0): string | null {
  if (seen.has(projectId)) return projectId
  // 嵌套超过 8 层按环处理：正常编排不会这么深，无限递归比误报更糟
  if (depth > 8) return projectId
  const project = projectDao.get(projectId)
  if (!project) return null
  seen.add(projectId)
  for (const node of project.canvas.nodes) {
    if (node.kind !== 'project' || !node.projectId) continue
    const hit = detectProjectCycle(node.projectId, seen, depth + 1)
    if (hit) return hit
  }
  seen.delete(projectId)
  return null
}

/**
 * 装配成引擎可执行图：画布节点 → `flow.workflow` 节点，画布连线 → 图连线。
 * `mode` 由调用方决定：测试运行用草稿（draft），正式运行用锁定快照（snapshot）。
 */
export function composeProjectGraph(project: Project, mode: ProjectRunMode): WorkflowGraph {
  const canvas = project.canvas
  const nodes: WorkflowNode[] = canvas.nodes.map((canvasNode) => {
    if (canvasNode.kind === 'project') {
      const nested = canvasNode.projectId ? projectDao.get(canvasNode.projectId) : null
      return {
        id: canvasNode.nodeKey,
        type: 'flow.project',
        name: nested?.name ?? '已删除的项目',
        config: {
          projectId: canvasNode.projectId,
          mode,
          projectName: nested?.name ?? null
        },
        inputs: PROJECT_PORTS.inputs,
        outputs: PROJECT_PORTS.outputs,
        position: canvasNode.position
      }
    }

    const workflow = workflowDao.get(canvasNode.workflowId ?? '')
    return {
      id: canvasNode.nodeKey,
      type: 'flow.workflow',
      name: workflow?.name ?? '已删除的工作流',
      config: {
        workflowId: canvasNode.workflowId,
        versionId: canvasNode.versionId ?? null,
        mode,
        workflowName: workflow?.name ?? null
      },
      inputs: WORKFLOW_INPUT_PORTS,
      outputs: deriveWorkflowPorts(workflow).outputs,
      position: canvasNode.position
    }
  })

  const nodeKeys = new Set(nodes.map((node) => node.id))
  // 画布是单锚点形态：连线只「挂」在首端口锚点上，但语义是**传递上游完整输出**
  // （status/body/raw… 全部端口），而不是把 input 收窄成锚点标签对应的单端口值——
  // 收窄会让下游脚本拿到的 input 是 status=200 这类标量，「拿上游数据来加工」直接落空
  // （上游数据面板推荐的 {{input.body.x}} 引用与脚本里的 input.body 全都对不上）。
  // 引擎对无 handle 的边本就传递完整输出（见 runner 装配规则），这里剥掉存储边的
  // 锚点标签即可对齐；画布校验与连线展示仍读存储边，不受影响。
  const edges: WorkflowEdge[] = canvas.edges
    .filter((edge) => nodeKeys.has(edge.source) && nodeKeys.has(edge.target))
    .map((edge) => ({ ...edge, sourceHandle: null, targetHandle: null }))

  return { nodes, edges }
}

/* ------------------------------------------------------------------ */
/* 校验                                                                */
/* ------------------------------------------------------------------ */

export function validateProject(id: string): ProjectValidation {
  const { project, nodes } = resolveProject(id)
  const issues: ProjectIssue[] = []
  const byKey = new Map(nodes.map((node) => [node.nodeKey, node]))

  if (!nodes.length) {
    issues.push({
      level: 'error',
      code: 'empty-canvas',
      message: '画布还没有任何节点：把工作流添加进来并连线'
    })
    return { ok: false, issues }
  }

  // 节点级：工作流是否存在、是否已发布快照、草稿是否比快照更新
  for (const node of nodes) {
    // 子项目节点：引用存在性 + 嵌套环 + 子项目是否已发布
    if (node.kind === 'project') {
      if (!node.projectId || !projectDao.get(node.projectId)) {
        issues.push({
          level: 'error',
          code: 'missing-project',
          nodeKey: node.nodeKey,
          message: `节点引用的子项目已被删除（${node.projectId ?? '未绑定'}）`
        })
        continue
      }
      if (detectProjectCycle(node.projectId, new Set([project.id]))) {
        issues.push({
          level: 'error',
          code: 'project-cycle',
          nodeKey: node.nodeKey,
          message: `子项目「${node.name}」与本项目形成了嵌套环：运行时会被拒绝`
        })
        continue
      }
      const nested = projectDao.get(node.projectId)
      if (nested && nested.status !== 'published') {
        issues.push({
          level: 'warning',
          code: 'missing-snapshot',
          nodeKey: node.nodeKey,
          message: `子项目「${nested.name}」尚未发布：正式运行需要子项目已发布`
        })
      }
      continue
    }
    if (!node.workflow) {
      issues.push({
        level: 'error',
        code: 'missing-workflow',
        nodeKey: node.nodeKey,
        message: `节点引用的工作流已被删除（${node.workflowId}）`
      })
      continue
    }
    if (!node.versionId) {
      issues.push({
        level: 'warning',
        code: 'missing-snapshot',
        nodeKey: node.nodeKey,
        message: `「${node.name}」还没有锁定发布快照：发布项目前请先发布该工作流`
      })
    } else if (node.pinnedVersion === null) {
      issues.push({
        level: 'error',
        code: 'missing-snapshot',
        nodeKey: node.nodeKey,
        message: `「${node.name}」锁定的快照已失效：重新发布项目以锁定最新版本`
      })
    } else if (node.draftBehind) {
      issues.push({
        level: 'warning',
        code: 'draft-behind',
        nodeKey: node.nodeKey,
        message: `「${node.name}」锁在 v${node.pinnedVersion}，但它的草稿已更新`
      })
    }
  }

  // 连线级：端点存在 + 端口类型匹配（与画布连线用同一套规则）
  for (const edge of project.canvas.edges) {
    const source = byKey.get(edge.source)
    const target = byKey.get(edge.target)
    if (!source || !target) {
      issues.push({
        level: 'error',
        code: 'broken-edge',
        message: '存在指向已删除节点的连线，请清理后重试'
      })
      continue
    }
    const outPort = findPort(source.outputs, edge.sourceHandle)
    const inPort = findPort(target.inputs, edge.targetHandle)
    if (!outPort || !inPort) {
      issues.push({
        level: 'error',
        code: 'broken-edge',
        nodeKey: target.nodeKey,
        message: `${source.name} → ${target.name}：连线指向的端口已不存在，请重新连线`
      })
      continue
    }
    if (!isPortCompatible(outPort.dataType, inPort.dataType)) {
      issues.push({
        level: 'error',
        code: 'port-mismatch',
        nodeKey: target.nodeKey,
        message: `${source.name} → ${target.name}：${portMismatchText(outPort, inPort)}`
      })
    }
  }

  // 环：引擎会让环内节点永远停在 pending 且不报错，必须在进入运行前拦下
  const cyclic = findCyclicNodes(project.canvas.edges, nodes.map((node) => node.nodeKey))
  if (cyclic.length) {
    issues.push({
      level: 'error',
      code: 'cycle',
      nodeKey: cyclic[0],
      message: `画布存在循环依赖：${cyclic.map((key) => byKey.get(key)?.name ?? key).join(' → ')}`
    })
  }

  if (project.status === 'draft') {
    issues.push({
      level: 'warning',
      code: 'node-untested',
      message: '该项目还没有通过测试运行，发布前请先跑一次成功的测试'
    })
  }

  return { ok: !issues.some((issue) => issue.level === 'error'), issues }
}

/* ------------------------------------------------------------------ */
/* 画布与发布                                                          */
/* ------------------------------------------------------------------ */

/** 保存画布：同步引用表；已发布项目的画布一旦变化就退回草稿态（需重新测试与发布） */
export function saveProjectCanvas(id: string, canvas: ProjectCanvas): Project {
  const project = requireProject(id)

  const seen = new Set<string>()
  const nodes = canvas.nodes.filter((node) => {
    if (seen.has(node.nodeKey)) return false
    seen.add(node.nodeKey)
    return true
  })
  const nodeKeys = new Set(nodes.map((node) => node.nodeKey))
  const edges = canvas.edges.filter((edge) => nodeKeys.has(edge.source) && edge.target && nodeKeys.has(edge.target))
  const nextCanvas: ProjectCanvas = normalizeCanvas({ nodes, edges })

  const changed = JSON.stringify(project.canvas) !== JSON.stringify(nextCanvas)
  const patch: Partial<Project> = { canvas: nextCanvas }
  if (changed && project.status === 'published') patch.status = 'draft'

  const updated = projectDao.update(id, patch)
  if (!updated) throw new Error('项目不存在')
  // 引用表只记工作流引用；子项目引用不进入 project_workflow_ref（外键是 workflow_id）
  projectDao.syncRefs(
    id,
    nextCanvas.nodes
      .filter((node) => node.kind === 'workflow' && node.workflowId)
      .map((node) => ({
        nodeKey: node.nodeKey,
        workflowId: node.workflowId as string,
        versionId: node.versionId
      }))
  )
  return updated
}

/**
 * 发布项目：三重闸门 —— 画布校验无错误 + 已通过测试运行 + 每个节点都能锁到发布快照。
 * 锁快照是「正式运行可复现」的前提：之后改工作流草稿不会悄悄改变线上项目的行为。
 */
export function publishProject(id: string): Project {
  const project = requireProject(id)
  const { nodes } = resolveProject(id)
  const validation = validateProject(id)
  const errors = validation.issues.filter((issue) => issue.level === 'error')
  if (errors.length) {
    throw new Error(`画布校验未通过：${errors.map((issue) => issue.message).join('；')}`)
  }
  /**
   * 只有「草稿」需要先跑通测试；已发布项目允许重新发布。
   *
   * 为什么必须允许：被引用的工作流发布了新版本时（例如给 HTTP 节点加了响应缓存），
   * 项目需要重新锁定到最新快照。若这里要求回到 tested，而已发布项目又没有入口退回
   * tested，正式运行就会永远停在旧快照上 —— 表现为「草稿里改了，正式运行不生效」。
   */
  if (project.status === 'draft') {
    throw new Error('项目还没有通过测试运行，不能发布：请先跑一次成功的测试运行')
  }

  const missing: string[] = []
  const nextNodes = project.canvas.nodes.map((canvasNode) => {
    const node = nodes.find((item) => item.nodeKey === canvasNode.nodeKey)
    // 子项目节点不锁快照：子项目按自己的发布状态运行，这里只要求它已发布
    if (node?.kind === 'project') {
      const nested = node.projectId ? projectDao.get(node.projectId) : null
      if (!nested) {
        missing.push(node.projectId ?? '未绑定项目')
        return canvasNode
      }
      if (nested.status !== 'published') {
        missing.push(nested.name)
        return canvasNode
      }
      return canvasNode
    }
    if (!node?.workflow) {
      missing.push(node?.name ?? canvasNode.workflowId ?? '未绑定工作流')
      return canvasNode
    }
    const latest = workflowDao.versions(node.workflow.id)[0]
    if (!latest) {
      missing.push(node.workflow.name)
      return canvasNode
    }
    return { ...canvasNode, versionId: latest.id }
  })

  if (missing.length) {
    throw new Error(
      `以下工作流 / 子项目还没有发布版本，请先发布：${[...new Set(missing)].join('、')}`
    )
  }

  const updated = projectDao.update(id, {
    canvas: { ...project.canvas, nodes: nextNodes },
    status: 'published'
  })
  if (!updated) throw new Error('项目不存在')
  projectDao.syncRefs(
    id,
    nextNodes
      .filter((node) => node.kind === 'workflow' && node.workflowId)
      .map((node) => ({
        nodeKey: node.nodeKey,
        workflowId: node.workflowId as string,
        versionId: node.versionId
      }))
  )
  return updated
}

/** 测试运行结束后回填：通过则升级为 tested，并记住这次运行供输出面板回填 */
export function markProjectTested(id: string, runId: string, passed: boolean): void {
  const project = projectDao.get(id)
  if (!project) return
  const patch: Partial<Project> = { lastTestRunId: runId }
  // 只有草稿态需要升级：tested 保持不动；published 也不回退（画布未变，快照依然有效）
  if (passed && project.status === 'draft') patch.status = 'tested'
  projectDao.update(id, patch)
}

export const projectService = {
  resolve: resolveProject,
  composeGraph: composeProjectGraph,
  validate: validateProject,
  saveCanvas: saveProjectCanvas,
  publish: publishProject,
  markTested: markProjectTested
}
