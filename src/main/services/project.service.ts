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
  ProjectCanvasNode,
  ProjectControlConfig,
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
  controlPorts,
  deriveWorkflowPorts,
  findCyclicNodes,
  findPort,
  isPortCompatible,
  portMismatchText
} from '@shared/port'
import type { ProjectRunMode } from '../engine/executors/workflow'
import { normalizeCanvas, projectDao } from '../store/dao/project.dao'
import { workflowDao } from '../store/dao/workflow.dao'
import { getDb } from '../store/db'

/** 画布节点 + 被引用工作流的解析结果（渲染层画布与主进程校验共用同一份推导） */
export interface ResolvedProjectNode {
  nodeKey: string
  kind: 'workflow' | 'project' | 'control'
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
  /** kind = control 时的控制流配置 */
  control: ProjectControlConfig | null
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
    // 控制节点（循环 / 条件）：端口由控制形态决定，不引用任何工作流
    if (canvasNode.kind === 'control') {
      const control = canvasNode.control ?? null
      const ports = controlPorts(control?.type ?? 'for')
      return {
        nodeKey: canvasNode.nodeKey,
        kind: 'control' as const,
        workflowId: null,
        projectId: null,
        versionId: null,
        workflow: null,
        name: control?.name || (control?.type === 'if' ? '条件节点' : '循环节点'),
        type: null,
        inputs: ports.inputs,
        outputs: ports.outputs,
        pinnedVersion: null,
        draftBehind: false,
        control
      }
    }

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
        draftBehind: false,
        control: null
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
      draftBehind,
      control: null
    }
  })
  return { project, nodes }
}

/** 项目嵌套环检测：返回命中的项目 id（null = 无环）。循环体子画布里的项目引用同样参与检测 */
function detectProjectCycle(projectId: string, seen: Set<string>, depth = 0): string | null {
  if (seen.has(projectId)) return projectId
  // 嵌套超过 8 层按环处理：正常编排不会这么深，无限递归比误报更糟
  if (depth > 8) return projectId
  const project = projectDao.get(projectId)
  if (!project) return null
  seen.add(projectId)
  const visit = (nodes: ProjectCanvasNode[]): string | null => {
    for (const node of nodes) {
      if (node.control?.body?.nodes.length) {
        const hit = visit(node.control.body.nodes)
        if (hit) return hit
      }
      if (node.kind !== 'project' || !node.projectId) continue
      const hit = detectProjectCycle(node.projectId, seen, depth + 1)
      if (hit) return hit
    }
    return null
  }
  const hit = visit(project.canvas.nodes)
  if (hit) return hit
  seen.delete(projectId)
  return null
}

/**
 * 装配成引擎可执行图：画布节点 → `flow.workflow` / `flow.loop` / `flow.branch` /
 * `flow.project` 节点，画布连线 → 图连线。
 * `mode` 由调用方决定：测试运行用草稿（draft），正式运行用锁定快照（snapshot）。
 */
export function composeProjectGraph(project: Project, mode: ProjectRunMode): WorkflowGraph {
  return composeCanvasGraph(project.canvas, mode)
}

/**
 * 画布（含循环体子画布）→ 引擎图的公共装配。
 *
 * 控制节点映射：
 *  - 循环 → `flow.loop`：items 表达式 + maxIterations/continueOnError 随 config 传递；
 *    循环体子画布装配成图放进 config.body（引擎 iterateLoop 优先读它，
 *    不依赖画布连线 —— 循环体在画布上是「装在节点里」的，不占边）。
 *  - 条件 → `flow.branch`：expression 求值后按 true/false 路由剪枝；
 *    画布出边的 sourceHandle（true/false）**必须保留** —— 它就是引擎的路由 key。
 */
function composeCanvasGraph(canvas: ProjectCanvas, mode: ProjectRunMode): WorkflowGraph {
  const nodes: WorkflowNode[] = canvas.nodes.map((canvasNode) => {
    if (canvasNode.kind === 'control') {
      const control = canvasNode.control
      const ports = controlPorts(control?.type ?? 'for')
      const name = control?.name || (control?.type === 'if' ? '条件节点' : '循环节点')
      if (control?.type === 'if') {
        return {
          id: canvasNode.nodeKey,
          type: 'flow.branch',
          name,
          config: { expression: control.expression ?? 'true' },
          inputs: ports.inputs,
          outputs: ports.outputs,
          position: canvasNode.position
        }
      }
      const body = control?.body
      return {
        id: canvasNode.nodeKey,
        type: 'flow.loop',
        name,
        config: {
          items: control?.items ?? 'input',
          maxIterations: control?.maxIterations ?? 100,
          continueOnError: control?.continueOnError ?? false,
          // 空循环体也给空图：引擎走「未接线」提示路径直接输出汇总
          body: body ? composeCanvasGraph(body, mode) : { nodes: [], edges: [] }
        },
        inputs: ports.inputs,
        outputs: ports.outputs,
        position: canvasNode.position
      }
    }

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

  const nodeById = new Map(nodes.map((node) => [node.id, node]))
  const nodeKeys = new Set(nodes.map((node) => node.id))
  // 画布是单锚点形态：连线只「挂」在首端口锚点上，但语义是**传递上游完整输出**
  // （status/body/raw… 全部端口），而不是把 input 收窄成锚点标签对应的单端口值——
  // 收窄会让下游脚本拿到的 input 是 status=200 这类标量，「拿上游数据来加工」直接落空
  // （上游数据面板推荐的 {{input.body.x}} 引用与脚本里的 input.body 全都对不上）。
  // 引擎对无 handle 的边本就传递完整输出（见 runner 装配规则），这里剥掉存储边的
  // 锚点标签即可对齐；画布校验与连线展示仍读存储边，不受影响。
  // 唯一例外：条件节点的出边 —— sourceHandle（true/false）是引擎分支路由，必须保留。
  const edges: WorkflowEdge[] = canvas.edges
    .filter((edge) => nodeKeys.has(edge.source) && nodeKeys.has(edge.target))
    .map((edge) => ({
      ...edge,
      sourceHandle: nodeById.get(edge.source)?.type === 'flow.branch' ? edge.sourceHandle : null,
      targetHandle: null
    }))

  return { nodes, edges }
}

/* ------------------------------------------------------------------ */
/* 校验                                                                */
/* ------------------------------------------------------------------ */

/**
 * 循环体子画布校验：引用存在 + 不允许嵌套控制节点（第一版限制）+ 子图无环。
 * 问题统一挂在循环节点的 nodeKey 上，检查器定位到 for 节点即可。
 */
function validateControlBody(
  body: ProjectCanvas,
  owner: ResolvedProjectNode,
  issues: ProjectIssue[]
): void {
  const bodyKeys = new Set(body.nodes.map((node) => node.nodeKey))
  for (const inner of body.nodes) {
    if (inner.kind === 'control') {
      issues.push({
        level: 'error',
        code: 'control-nested',
        nodeKey: owner.nodeKey,
        message: `「${owner.name}」的循环体里不能再嵌套控制节点：请拆成外层两段循环`
      })
      continue
    }
    if (inner.kind === 'workflow') {
      const ref = inner.workflowId ? workflowDao.get(inner.workflowId) : null
      if (!ref) {
        issues.push({
          level: 'error',
          code: 'missing-workflow',
          nodeKey: owner.nodeKey,
          message: `「${owner.name}」循环体里引用的工作流已被删除，请移除该步骤`
        })
      }
    }
    if (inner.kind === 'project') {
      const ref = inner.projectId ? projectDao.get(inner.projectId) : null
      if (!ref) {
        issues.push({
          level: 'error',
          code: 'missing-project',
          nodeKey: owner.nodeKey,
          message: `「${owner.name}」循环体里引用的子项目已被删除，请移除该步骤`
        })
      }
    }
  }
  const broken = body.edges.filter((edge) => !bodyKeys.has(edge.source) || !bodyKeys.has(edge.target))
  if (broken.length) {
    issues.push({
      level: 'error',
      code: 'broken-edge',
      nodeKey: owner.nodeKey,
      message: `「${owner.name}」循环体里存在指向已删除节点的连线，请清理`
    })
  }
  const cyclic = findCyclicNodes(
    body.edges,
    body.nodes.map((node) => node.nodeKey)
  )
  if (cyclic.length) {
    issues.push({
      level: 'error',
      code: 'cycle',
      nodeKey: owner.nodeKey,
      message: `「${owner.name}」循环体里存在循环依赖：${cyclic.join(' → ')}`
    })
  }
}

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
    // 控制节点：表达式必填 + 循环体内部引用健康
    if (node.kind === 'control') {
      const control = node.control
      if (!control) continue
      if (control.type === 'for') {
        if (!control.items?.trim()) {
          issues.push({
            level: 'error',
            code: 'control-missing-expr',
            nodeKey: node.nodeKey,
            message: `「${node.name}」还没有填写迭代数组表达式：循环不知道要对什么数据逐项执行`
          })
        }
        const body = control.body
        if (!body || !body.nodes.length) {
          issues.push({
            level: 'warning',
            code: 'control-empty-body',
            nodeKey: node.nodeKey,
            message: `「${node.name}」的循环体是空的：运行会直接跳过，不会执行任何步骤`
          })
        } else {
          validateControlBody(body, node, issues)
        }
        continue
      }
      // if：条件表达式必填
      if (!control.expression?.trim()) {
        issues.push({
          level: 'error',
          code: 'control-missing-expr',
          nodeKey: node.nodeKey,
          message: `「${node.name}」还没有填写条件表达式：分支无法判断走哪个出口`
        })
      }
      continue
    }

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

/**
 * 收集画布（含循环体子画布）里的工作流引用。
 * 循环体内的 nodeKey 加 `循环节点key//` 前缀，与顶层引用区分开 ——
 * 引用表是 service.remove「项目引用防线」的数据源，漏了循环体就会删掉仍在用的流程。
 */
function collectWorkflowRefs(
  nodes: ProjectCanvasNode[]
): Array<{ nodeKey: string; workflowId: string; versionId: string | null }> {
  const refs: Array<{ nodeKey: string; workflowId: string; versionId: string | null }> = []
  const walk = (list: ProjectCanvasNode[], prefix: string): void => {
    for (const node of list) {
      if (node.kind === 'workflow' && node.workflowId) {
        refs.push({
          nodeKey: prefix + node.nodeKey,
          workflowId: node.workflowId,
          versionId: node.versionId
        })
      }
      if (node.control?.body) walk(node.control.body.nodes, prefix + node.nodeKey + '//')
    }
  }
  walk(nodes, '')
  return refs
}

/**
 * 发布时锁定循环体内引用的快照：与顶层节点同一规则（锁最新发布版本，
 * 缺版本的记入 missing 阻断发布）。嵌套控制节点已被校验拦下，不用再处理。
 */
function pinBodyVersions(
  body: ProjectCanvas,
  ownerName: string,
  missing: string[]
): ProjectCanvas {
  return {
    nodes: body.nodes.map((inner) => {
      if (inner.kind === 'workflow') {
        const workflow = inner.workflowId ? workflowDao.get(inner.workflowId) : null
        if (!workflow) {
          missing.push(`${ownerName} 循环体里的失效工作流引用`)
          return inner
        }
        const latest = workflowDao.versions(workflow.id)[0]
        if (!latest) {
          missing.push(workflow.name)
          return inner
        }
        return { ...inner, versionId: latest.id }
      }
      if (inner.kind === 'project') {
        const nested = inner.projectId ? projectDao.get(inner.projectId) : null
        if (!nested || nested.status !== 'published') {
          missing.push(nested?.name ?? `${ownerName} 循环体里的失效项目引用`)
        }
      }
      return inner
    }),
    edges: body.edges
  }
}

/**
 * 复制项目：画布里的每个工作流节点都各复制一份新工作流（含环境变量、凭证绑定、
 * 锁定的版本快照），节点引用重映射到新 id —— 副本与原项目完全独立，
 * 改副本的画布或工作流不会影响原项目，反之亦然。
 *
 * 「沿用已有的部分」的边界：
 *  - 沿用：画布结构、控制节点配置、触发方式 / cron / 时区 / 资源配额 / 重试 / 失败策略、
 *    弹窗策略，以及每个工作流的草稿图、环境、登录绑定；
 *  - 重置：测试运行记录（lastTestRunId）、调度状态（nextRunAt / scheduleArmed）——
 *    副本要重新走「测试 → 发布 → 启用调度」的闸门，不能继承原项目的运行态；
 *  - 保留引用：嵌套的子项目节点仍指向原项目（项目复制不做递归，避免级联爆炸）。
 *
 * 整体在一个事务里：任一步失败不留半成品。
 */
export function duplicateProject(id: string): Project {
  const project = requireProject(id)
  const db = getDb()

  const wfMap = new Map<string, string>()
  const verMap = new Map<string, string>()
  const sourceVersions = new Map<string, ReturnType<typeof workflowDao.versions>>()

  const cloneWorkflow = (sourceId: string): string | null => {
    const cached = wfMap.get(sourceId)
    if (cached) return cached
    const source = workflowDao.get(sourceId)
    if (!source) return null
    const cloned: WorkflowGraph = {
      nodes: source.draft.nodes.map((node) => ({
        ...node,
        id: `${node.id}_copy_${Math.random().toString(36).slice(2, 7)}`,
        config: structuredClone(node.config)
      })),
      edges: []
    }
    const idMap = new Map<string, string>()
    source.draft.nodes.forEach((node, index) => idMap.set(node.id, cloned.nodes[index].id))
    cloned.edges = source.draft.edges
      .filter((edge) => idMap.has(edge.source) && idMap.has(edge.target))
      .map((edge, index) => ({
        ...edge,
        id: `e_copy_${index}_${Math.random().toString(36).slice(2, 7)}`,
        source: idMap.get(edge.source)!,
        target: idMap.get(edge.target)!
      }))
    const created = workflowDao.insert({
      name: `${source.name} 副本`,
      type: source.type,
      description: source.description,
      tags: [...source.tags],
      folder: source.folder,
      draft: cloned,
      targetUrl: source.targetUrl,
      loginMode: source.loginMode,
      credentialId: source.credentialId,
      environment: structuredClone(source.environment),
      popupPolicy: source.popupPolicy ? structuredClone(source.popupPolicy) : undefined
    })
    wfMap.set(sourceId, created.id)
    return created.id
  }

  /** 把节点引用的锁定快照带到新工作流下，返回新 versionId（快照缺失时置 null 走草稿兜底） */
  const cloneVersion = (
    newWorkflowId: string,
    sourceWorkflowId: string,
    versionId: string
  ): string | null => {
    const cached = verMap.get(versionId)
    if (cached) return cached
    let versions = sourceVersions.get(sourceWorkflowId)
    if (!versions) {
      versions = workflowDao.versions(sourceWorkflowId)
      sourceVersions.set(sourceWorkflowId, versions)
    }
    const hit = versions.find((version) => version.id === versionId)
    if (!hit) return null
    const created = workflowDao.insertVersion(newWorkflowId, structuredClone(hit.snapshot), hit.publishedAt)
    verMap.set(versionId, created.id)
    return created.id
  }

  const remapCanvas = (canvas: ProjectCanvas): ProjectCanvas => ({
    nodes: canvas.nodes.map((node) => {
      let next = node
      if (node.kind === 'workflow' && node.workflowId) {
        const newWorkflowId = cloneWorkflow(node.workflowId)
        if (!newWorkflowId) {
          // 源工作流已被删除：保留原引用，与原项目一样是悬空引用（validate 会报出来）
          next = { ...node }
        } else {
          const versionId = node.versionId
            ? cloneVersion(newWorkflowId, node.workflowId, node.versionId)
            : null
          next = { ...node, workflowId: newWorkflowId, versionId: versionId ?? null }
        }
      }
      // kind = project 的嵌套引用不复制（见函数头注释），control 循环体递归重映射
      if (node.control?.body) {
        next = { ...next, control: { ...node.control, body: remapCanvas(node.control.body) } }
      }
      return next
    }),
    edges: canvas.edges
  })

  return db.transaction(() => {
    const canvas = remapCanvas(project.canvas)
    // create 先落「manual + 空画布 + draft」的干净行，再按源项目覆盖编排配置：
    // 运行态字段（lastTestRunId / nextRunAt / scheduleArmed）刻意不覆盖，保持重置
    const created = projectDao.create(`${project.name} 副本`, project.description ?? undefined)
    projectDao.update(created.id, {
      canvas,
      triggerType: project.triggerType,
      cronExpr: project.cronExpr,
      timezone: project.timezone,
      resource: project.resource,
      retryPolicy: project.retryPolicy,
      failurePolicy: project.failurePolicy,
      popupPolicy: project.popupPolicy,
      minIntervalMs: project.minIntervalMs,
      status: project.status
    })
    projectDao.syncRefs(created.id, collectWorkflowRefs(canvas.nodes))
    const next = projectDao.get(created.id)
    if (!next) throw new Error('项目复制失败')
    return next
  })()
}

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
  // 引用表只记工作流引用（含循环体内的）；子项目引用不进入 project_workflow_ref（外键是 workflow_id）
  projectDao.syncRefs(id, collectWorkflowRefs(nextCanvas.nodes))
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
    // 循环节点：锁循环体内引用的快照
    if (node?.kind === 'control') {
      const control = canvasNode.control
      if (control?.type === 'for' && control.body?.nodes.length) {
        return {
          ...canvasNode,
          control: { ...control, body: pinBodyVersions(control.body, node.name, missing) }
        }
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
  projectDao.syncRefs(id, collectWorkflowRefs(nextNodes))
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
  duplicate: duplicateProject,
  markTested: markProjectTested
}
