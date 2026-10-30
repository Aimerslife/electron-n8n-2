/**
 * 运行服务：把「引擎」包装成可被 UI 控制的运行实例。
 * 职责：运行记录落库、事件流转发（含批量入库）、暂停/继续/停止、资源采样、实例广播。
 */
import { BrowserWindow } from 'electron'
import type {
  NodeStatus,
  ProjectFailurePolicy,
  ProjectResourceQuota,
  ProjectRetryPolicy,
  RunEvent,
  RunInstance,
  RunInstanceMetric,
  RunRecord,
  RunStatus,
  TriggerType,
  WorkflowGraph
} from '@shared/types'
import type { StartRunPayload } from '@shared/api'
import { EVENT_CH } from '@shared/channels'
import { activeEnvVars } from '@shared/env'
import { runDao } from '../store/dao/run.dao'
import { workflowDao } from '../store/dao/workflow.dao'
import { projectDao } from '../store/dao/project.dao'
import { syncProject } from './scheduler.service'
import { PauseGate, runGraph } from '../engine/runner'
import { registerBuiltinExecutors } from '../engine/executors'
import { composeProjectGraph, markProjectTested, validateProject } from './project.service'
import { getSettings } from './config.service'
import { collectPidMetrics, collectProcessMetrics } from '../monitors/resource'
import { expandTree } from '../utils/proc'
import { browserPool } from '../playwright/pool'
import { engineLog } from '../utils/logger'
import { nowIso } from '../utils/id'

interface PendingEvent {
  runId: string
  nodeKey: string
  nodeName: string
  event: string
  /** 节点级事件为 NodeStatus，运行级事件为 RunStatus（同一列存文本，便于时间线统一回放） */
  status: NodeStatus | RunStatus
  message: string | null
  payload: unknown
  ts: string
  durationMs: number | null
}

interface ActiveRun {
  runId: string
  gate: PauseGate
  controller: AbortController
  projectId: string | null
  workflowId: string | null
  workflowName: string
  projectName: string
  trigger: TriggerType
  status: RunStatus
  startedAtIso: string
  startedAtMs: number
  elapsedMs: number
  isTest: boolean
  /** 本次运行是否无头：调用方可覆盖设置项（文档 StartRunPayload.headless） */
  headless: boolean
  currentNodeKey: string | null
  currentNodeName: string | null
  peakMemoryMb: number
  metric: RunInstanceMetric
  quota: ProjectResourceQuota | null
  /** 项目级失败策略（M6）：失败即停 / 继续无依赖分支；单工作流运行为默认值 */
  failurePolicy: ProjectFailurePolicy
  /** 项目级默认重试（M6）；单工作流运行没有 */
  retryPolicy: ProjectRetryPolicy | null
  cronExpr: string | null
  /** 当前生效的环境变量（单工作流运行时来自其 environment） */
  env: Record<string, string>
  overQuota: boolean
  /** 全局水位告警去重（同一次运行只记一次） */
  memoryWarned: boolean
  buffer: PendingEvent[]
  flushTimer: NodeJS.Timeout
  metricTimer: NodeJS.Timeout
}

const FLUSH_INTERVAL_MS = 200
const METRIC_INTERVAL_MS = 1500

const activeRuns = new Map<string, ActiveRun>()

function broadcast(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, payload)
  }
}

function toPersistence(event: RunEvent): PendingEvent {
  return {
    runId: event.runId,
    nodeKey: event.nodeKey ?? '',
    nodeName: event.nodeName ?? '',
    event: (event.type.split(':')[1] ?? 'log') as string,
    status: event.status ?? 'pending',
    message: event.message ?? null,
    payload: event.payload ?? null,
    ts: event.ts,
    durationMs: event.durationMs ?? null
  }
}

function flushBuffer(run: ActiveRun): void {
  if (!run.buffer.length) return
  const batch = run.buffer.splice(0, run.buffer.length)
  try {
    runDao.insertEvents(batch)
  } catch (error) {
    engineLog.error('节点事件入库失败', error)
  }
}

export const runService = {
  init(): void {
    registerBuiltinExecutors()
  },

  /** 应用启动时把「上次异常退出遗留的运行中记录」标记为中止，避免幽灵卡片 */
  reconcileOrphans(): void {
    const orphans = runDao.pendingOnStartup()
    for (const record of orphans) {
      runDao.finish(record.id, {
        status: 'stopped',
        durationMs: record.durationMs ?? 0,
        error: { message: '应用退出导致运行中断' }
      })
    }
    if (orphans.length) engineLog.warn(`已回收 ${orphans.length} 条未完成的运行记录`)
  },

  start(payload: StartRunPayload): { runId: string } {
    const settings = getSettings()
    const isTest = payload.isTest ?? false
    const trigger: TriggerType = payload.trigger ?? 'manual'

    /**
     * 并发上限对手动触发同样生效（此前只有调度器检查）。
     * 设置项写的是「同时运行的实例上限」，那就不能只约束定时任务 ——
     * 否则用户点几次测试运行就能把机器打满，而设置形同虚设。
     */
    const limit = Math.max(1, settings.maxConcurrentRuns)
    if (activeRuns.size >= limit) {
      throw new Error(
        `并发已满：当前 ${activeRuns.size} 个运行中，上限 ${limit}。请等待已有运行结束，或在设置里提高上限。`
      )
    }

    const plan = resolveRunPlan(payload, isTest)

    // 「点击运行后才参与自动调度」：正式运行（非测试）点亮项目的调度开关，
    // 之后 cron 到点才会自动运行；纯待命的已发布项目不会被调度器触发。
    // syncProject 立即重算 nextRunAt，让点亮在本次运行结束后即刻生效。
    if (!isTest && plan.projectId) {
      const project = projectDao.get(plan.projectId)
      if (project && !project.scheduleArmed) {
        projectDao.setSchedule(plan.projectId, { scheduleArmed: true })
        syncProject(plan.projectId)
      }
    }

    // 「执行到此为止」：把图裁剪成目标节点 + 其全部上游的子图，下游不参与本次运行
    const graph = payload.stopAtNodeKey
      ? pruneGraphToAncestors(plan.graph, payload.stopAtNodeKey)
      : plan.graph

    const record = runDao.create({
      projectId: plan.projectId,
      workflowId: plan.workflowId,
      trigger,
      isTest,
      status: 'running'
    })

    const run: ActiveRun = {
      runId: record.id,
      gate: new PauseGate(),
      controller: new AbortController(),
      projectId: plan.projectId,
      workflowId: plan.workflowId,
      workflowName: plan.workflowName,
      projectName: plan.projectName,
      trigger,
      status: 'running',
      startedAtIso: record.startedAt,
      startedAtMs: Date.now(),
      elapsedMs: 0,
      isTest,
      headless: payload.headless ?? settings.headless,
      currentNodeKey: null,
      currentNodeName: null,
      peakMemoryMb: 0,
      metric: { cpu: 0, memoryMb: 0, browserCount: 0 },
      quota: plan.quota,
      retryPolicy: plan.retryPolicy,
      failurePolicy: plan.failurePolicy ?? 'continue-independent',
      cronExpr: plan.cronExpr,
      env: plan.env,
      overQuota: false,
      memoryWarned: false,
      buffer: [],
      flushTimer: setInterval(() => flushBuffer(run), FLUSH_INTERVAL_MS),
      metricTimer: setInterval(() => void sampleMetrics(run), METRIC_INTERVAL_MS)
    }

    activeRuns.set(record.id, run)

    const runStartEvent: RunEvent = {
      runId: record.id,
      projectId: run.projectId,
      workflowId: plan.workflowId,
      workflowName: plan.workflowName,
      type: 'run:start',
      status: 'running',
      ts: record.startedAt
    }
    broadcast(EVENT_CH.runEvent, runStartEvent)
    run.buffer.push(toPersistence(runStartEvent))
    broadcastInstances()

    /**
     * 先把 runId 返回给渲染进程，再启动执行：单节点快速失败时，画布必须先订阅到自己的运行 ID，
     * 否则 run:end 会在 activeRunId 写入前到达，界面会误显示为“没有运行结果”。
     */
    setTimeout(() => {
      const initialInput = payload.projectId && payload.input === undefined ? {} : payload.input
      void execute(run, graph, initialInput, payload.inputFallback, settings.defaultTimeoutMs)
    }, 0)

    return { runId: record.id }
  },

  stop(runId: string): void {
    const run = activeRuns.get(runId)
    if (!run) return
    run.controller.abort()
    run.gate.resume()
  },

  pause(runId: string): void {
    const run = activeRuns.get(runId)
    if (!run || run.status !== 'running') return
    run.gate.pause()
    run.status = 'paused'
    runDao.updateStatus(runId, 'paused')
    broadcastInstances()
  },

  resume(runId: string): void {
    const run = activeRuns.get(runId)
    if (!run || run.status !== 'paused') return
    run.gate.resume()
    run.status = 'running'
    runDao.updateStatus(runId, 'running')
    broadcastInstances()
  },

  instances(): RunInstance[] {
    const now = Date.now()
    return [...activeRuns.values()].map((run) => ({
      runId: run.runId,
      projectId: run.projectId,
      projectName: run.projectName,
      workflowId: run.workflowId,
      workflowName: run.workflowName,
      status: run.status,
      trigger: run.trigger,
      startedAt: run.startedAtIso,
      elapsedMs: run.status === 'running' ? now - run.startedAtMs : run.elapsedMs,
      currentNodeKey: run.currentNodeKey,
      currentNodeName: run.currentNodeName,
      cronExpr: run.cronExpr,
      quota: run.quota,
      metric: run.metric,
      overQuota: run.overQuota,
      memoryWarned: run.memoryWarned
    }))
  },

  activeRunIds(): string[] {
    return [...activeRuns.keys()]
  },

  async shutdown(): Promise<void> {
    for (const run of activeRuns.values()) {
      run.controller.abort()
      run.gate.resume()
      clearInterval(run.flushTimer)
      clearInterval(run.metricTimer)
      flushBuffer(run)
    }
  }
}

/**
 * 采样一次运行实例的资源占用。
 *
 * 归因方式：只统计**这次运行自己**的浏览器进程树（会话启动时已把进程认领下来）。
 * 为什么不报「整个应用进程树」：那样每张卡片都会显示同一个总数 ——
 * 既看不出是谁在吃内存，项目配额（`quota.maxMemoryMB`）与卡片数字也不是同一个量纲。
 */
async function sampleMetrics(run: ActiveRun): Promise<void> {
  const owned = browserPool.pidsForRun(run.runId)
  const tree = owned.length ? await expandTree(owned) : []
  const own = tree.length
    ? await collectPidMetrics(tree)
    : // 没有浏览器进程的运行（请求流 / 加工流）跑在主进程里：报主进程自身的开销
      await collectPidMetrics([process.pid])

  run.metric = {
    cpu: Math.round(own.cpu * 10) / 10,
    memoryMb: Math.round(own.memoryMb),
    browserCount: browserPool.countForRun(run.runId)
  }
  run.peakMemoryMb = Math.max(run.peakMemoryMb, run.metric.memoryMb)

  // 落一个采样点供「运行详情 → 内存曲线」使用。采样失败不能影响运行本身：
  // 关停瞬间数据库可能已经关闭，这里只记日志。
  try {
    runDao.insertSample({
      runId: run.runId,
      ts: nowIso(),
      cpu: run.metric.cpu,
      memoryMb: run.metric.memoryMb,
      browserCount: run.metric.browserCount
    })
  } catch (error) {
    engineLog.warn('资源采样写入失败', { runId: run.runId, error })
  }

  // 项目配额：按该运行自己的占用判断
  const quota = run.quota?.maxMemoryMB ?? 0
  run.overQuota = quota > 0 && run.metric.memoryMb > quota

  // 全局水位与「超限自动停止」策略：按整个应用的进程树判断（这是全局限额的语义）
  const settings = getSettings()
  if (settings.memoryLimitMb > 0) {
    const appWide = await collectProcessMetrics(process.pid)
    if (appWide.memoryMb > settings.memoryLimitMb) {
      if (settings.memoryPolicy === 'stop') {
        engineLog.warn('内存超限，按策略自动停止', {
          runId: run.runId,
          appMemoryMb: Math.round(appWide.memoryMb),
          limit: settings.memoryLimitMb
        })
        run.gate.resume()
        run.controller.abort()
      } else if (!run.memoryWarned) {
        run.memoryWarned = true
        engineLog.warn('内存水位超过上限', {
          appMemoryMb: Math.round(appWide.memoryMb),
          limit: settings.memoryLimitMb
        })
      }
    } else if (appWide.memoryMb < settings.memoryLimitMb * 0.8) {
      run.memoryWarned = false
    }
  }

  broadcastInstances()
}

function broadcastInstances(): void {
  broadcast(EVENT_CH.runInstances, runService.instances())
}

interface RunPlan {
  projectId: string | null
  workflowId: string | null
  workflowName: string
  projectName: string
  graph: WorkflowGraph
  quota: ProjectResourceQuota | null
  retryPolicy: ProjectRetryPolicy | null
  failurePolicy: ProjectFailurePolicy | null
  cronExpr: string | null
  env: Record<string, string>
}

/**
 * 运行计划：决定这次到底跑哪张图。
 *  - 给了 `projectId`：跑**项目画布装配出的 DAG**（测试运行用草稿，正式运行用锁定快照）；
 *  - 只给 `workflowId`：跑单条工作流的草稿（M4 / M5 / M8 的测试运行）。
 *
 * 开跑前先做画布校验：环、端口类型不匹配、引用丢失都必须在这里拦下 ——
 * 让错误停在「按下运行」那一刻，比跑一半再失败便宜得多。
 */
function resolveRunPlan(payload: StartRunPayload, isTest: boolean): RunPlan {
  if (payload.projectId) {
    const project = projectDao.get(payload.projectId)
    if (!project) throw new Error('项目不存在')
    if (!project.canvas.nodes.length) {
      throw new Error('项目画布还是空的：先添加工作流并连线，再运行')
    }

    const errors = validateProject(project.id).issues.filter((issue) => issue.level === 'error')
    if (errors.length) {
      throw new Error(`画布校验未通过：${errors.map((issue) => issue.message).join('；')}`)
    }

    return {
      projectId: project.id,
      workflowId: null,
      workflowName: project.name,
      projectName: project.name,
      graph: composeProjectGraph(project, isTest ? 'draft' : 'snapshot'),
      quota: project.resource,
      retryPolicy: project.retryPolicy,
      failurePolicy: project.failurePolicy,
      cronExpr: project.cronExpr,
      // 编排运行时每个被引用工作流各有自己的环境，由 flow.workflow 执行器注入
      env: {}
    }
  }

  const workflow = payload.workflowId ? workflowDao.get(payload.workflowId) : null
  if (!workflow) throw new Error('未找到可运行的工作流')
  return {
    projectId: null,
    workflowId: workflow.id,
    workflowName: workflow.name,
    projectName: workflow.name,
    graph: workflow.draft,
    quota: null,
    retryPolicy: null,
    failurePolicy: null,
    cronExpr: null,
    env: activeEnvVars(workflow.environment)
  }
}

/**
 * 「执行到此为止」的图裁剪：保留目标节点及其全部上游（祖先闭包），删掉其余节点与边。
 *
 * 为什么裁图而不是让引擎中途刹车：裁完就是一张合法的 DAG，调度、事件、运行记录
 * 天然只含子图 —— 不需要给 runner 加「到点即停」的特殊语义，也不存在下游缺输入的歧义。
 */
function pruneGraphToAncestors(graph: WorkflowGraph, stopAtNodeKey: string): WorkflowGraph {
  if (!graph.nodes.some((node) => node.id === stopAtNodeKey)) {
    throw new Error(`执行目标节点不存在：${stopAtNodeKey}（画布可能已改动，请重试）`)
  }

  const incoming = new Map<string, string[]>()
  for (const edge of graph.edges) {
    const list = incoming.get(edge.target) ?? []
    list.push(edge.source)
    incoming.set(edge.target, list)
  }

  const keep = new Set<string>([stopAtNodeKey])
  const queue = [stopAtNodeKey]
  while (queue.length) {
    const key = queue.shift()!
    for (const parent of incoming.get(key) ?? []) {
      if (!keep.has(parent)) {
        keep.add(parent)
        queue.push(parent)
      }
    }
  }

  return {
    nodes: graph.nodes.filter((node) => keep.has(node.id)),
    edges: graph.edges.filter((edge) => keep.has(edge.source) && keep.has(edge.target))
  }
}

async function execute(
  run: ActiveRun,
  graph: WorkflowGraph,
  initialInput: unknown,
  initialInputFallback: unknown,
  defaultTimeoutMs: number
): Promise<void> {
  const settings = getSettings()
  const emit = (event: RunEvent): void => {
    if (event.nodeKey && event.status) {
      if (event.type === 'node:start') {
        run.currentNodeKey = event.nodeKey
        run.currentNodeName = event.nodeName ?? null
      }
    }
    run.buffer.push(toPersistence(event))
    broadcast(EVENT_CH.runEvent, event)
  }

  try {
    const result = await runGraph({
      runId: run.runId,
      workflowId: run.workflowId,
      projectId: run.projectId,
      workflowName: run.workflowName,
      graph,
      workspaceDir: settings.workspaceDir,
      downloadDir: settings.downloadDir,
      defaultTimeoutMs,
      headless: run.headless,
      // 项目配额与全局「单项目最大页数」取小：设置页的限额不能只在 UI 上存在
      maxBrowsers: run.quota?.maxBrowsers,
      maxPages: Math.min(
        run.quota?.maxPages ?? settings.maxPagesPerProject,
        settings.maxPagesPerProject
      ),
      // 项目级失败重试（M6）：节点自身没配 retry 时套用；内层工作流由执行器继续转发
      defaultRetry: run.retryPolicy ?? undefined,
      // 项目级失败策略（M6 6.2）：失败即停 / 继续执行无依赖分支
      failurePolicy: run.failurePolicy,
      env: run.env,
      // 节点并行度（6.2）：设置页「节点并行度」，浏览器节点在 runner 内部串行化
      concurrency: Math.max(1, settings.maxNodeConcurrency),
      initialInput,
      initialInputFallback,
      signal: run.controller.signal,
      pauseGate: run.gate,
      onEvent: emit,
      /**
       * 「运行过程」面板：只有测试运行采集节点快照。
       * 正式运行（定时/并发）不该为一屏演示画面，给每个页面节点多付一次截图。
       */
      captureShots: run.isTest,
      onNodeShot: (shot) => broadcast(EVENT_CH.runShot, shot),
      // 测试运行结束后把浏览器交给编辑器：画面停在最后一个节点，而不是跳回起始页
      preserveBrowser: run.isTest,
      onNodeLog: (nodeId, nodeName, message) => {
        emit({
          runId: run.runId,
          projectId: run.projectId,
          workflowId: run.workflowId,
          workflowName: run.workflowName,
          type: 'log',
          nodeKey: nodeId,
          nodeName,
          message,
          ts: nowIso()
        })
      }
    })

    run.elapsedMs = result.durationMs
    const status: RunStatus = result.status
    run.status = status
    runDao.finish(run.runId, {
      status,
      durationMs: result.durationMs,
      peakMemoryMb: run.peakMemoryMb,
      context: { nodeOutputs: result.nodeOutputs, nodeStatuses: result.nodeStatuses },
      error: result.error
    })
    // 测试运行决定项目能否发布；正式运行不改动项目状态
    if (run.projectId && run.isTest) {
      markProjectTested(run.projectId, run.runId, status === 'success')
    }
    emit({
      runId: run.runId,
      projectId: run.projectId,
      workflowId: run.workflowId,
      workflowName: run.workflowName,
      type: 'run:end',
      status,
      message: result.error?.message,
      durationMs: result.durationMs,
      browserSessionId: result.browserSessionId ?? null,
      ts: nowIso()
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    run.status = 'failed'
    runDao.finish(run.runId, {
      status: 'failed',
      durationMs: Date.now() - run.startedAtMs,
      peakMemoryMb: run.peakMemoryMb,
      error: { message }
    })
    // 失败也记住这次运行：输出面板要能回看「它到底哪一步挂了」
    if (run.projectId && run.isTest) markProjectTested(run.projectId, run.runId, false)
    emit({
      runId: run.runId,
      projectId: run.projectId,
      workflowId: run.workflowId,
      workflowName: run.workflowName,
      type: 'run:end',
      status: 'failed',
      message,
      ts: nowIso()
    })
    engineLog.error('运行异常终止', error)
  } finally {
    clearInterval(run.flushTimer)
    clearInterval(run.metricTimer)
    flushBuffer(run)
    activeRuns.delete(run.runId)
    broadcastInstances()
  }
}

export function findRunRecord(runId: string): RunRecord | null {
  return runDao.get(runId)
}
