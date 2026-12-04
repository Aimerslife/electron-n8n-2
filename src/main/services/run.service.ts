/**
 * 运行服务：把「引擎」包装成可被 UI 控制的运行实例。
 * 职责：运行记录落库、事件流转发（含批量入库）、暂停/继续/停止、资源采样、实例广播。
 */
import { broadcastToWindows } from '../utils/ipc-broadcast'
import type {
  LoopItemSelection,
  NodeStatus,
  PopupPolicy,
  ProjectFailurePolicy,
  ProjectResourceQuota,
  ProjectRetryPolicy,
  RunEvent,
  RunInstance,
  RunInstanceMetric,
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
import { globalEnvVars } from './env-vars.service'
import { PauseGate, runGraph } from '../engine/runner'
import { truncateForLogSafe } from '../engine/log-truncate'
import { resolvePinnedOutputs, type ResolvedPin } from '../engine/pinned'
import type { ManualResponse, ManualWaitRequest } from '../engine/registry'
import type { ManualPendingRequest } from '@shared/types'
import { pruneGraphToAncestors } from '../engine/prune'
import { registerBuiltinExecutors } from '../engine/executors'
import type { ProjectRunMode } from '../engine/executors/workflow'
import { composeProjectGraph, markProjectTested, validateProject } from './project.service'
import { getSettings } from './config.service'
import { notifyRunFinished } from './run-notify'
import {
  collectProcessMetrics,
  collectTreeMetrics,
  type ProcessMetrics
} from '../monitors/resource'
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

/** 人工介入待办条目：登记时创建，complete / fail 二选一结算 */
interface ManualEntry {
  req: ManualPendingRequest
  timer?: NodeJS.Timeout
  complete: (response: ManualResponse) => void
  fail: (error: Error) => void
}

interface ActiveRun {
  runId: string
  gate: PauseGate
  controller: AbortController
  projectId: string | null
  workflowId: string | null
  workflowName: string
  /** 项目运行涉及的引用工作流（含循环体/嵌套项目内层）；单工作流运行为空数组 */
  orchestrated: Array<{ workflowId: string; workflowName: string }>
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
  /** 弹窗策略：自动关闭浮层 + 自定义关闭选择器；项目运行取兜底，单工作流取自己的配置 */
  popupPolicy: PopupPolicy | null
  cronExpr: string | null
  /** 当前生效的环境变量（单工作流运行时来自其 environment） */
  env: Record<string, string>
  overQuota: boolean
  /** 资源采样防重入：采样慢于周期（PowerShell/CIM 冷启动）时跳过本帧，避免叠积 */
  sampling?: boolean
  /** 主进程 CPU 采样基准（无浏览器运行时用 Node 原生 cpuUsage 差值，零子进程） */
  lastSelfCpu?: { at: number; user: number; system: number }
  /** 「执行到此为止」的原始目标节点（含循环体内部节点），传给引擎再裁体内子图 */
  stopAtNodeKey?: string
  /** 循环体「单次运行」选择：只跑指定循环节点的一项（仅测试运行） */
  loopItem?: LoopItemSelection
  /** 全局水位告警去重（同一次运行只记一次） */
  memoryWarned: boolean
  buffer: PendingEvent[]
  /** 等待人工介入的挂起点（manual.confirm），key = nodeKey */
  manualPending: Map<string, ManualEntry>
  flushTimer: NodeJS.Timeout
  metricTimer: NodeJS.Timeout
}

const FLUSH_INTERVAL_MS = 200
/** 资源采样周期：采样本身是一次 PowerShell 进程表查询，周期太短会与冷启动重叠（见 monitors/winproc.ts） */
const METRIC_INTERVAL_MS = 3000

const activeRuns = new Map<string, ActiveRun>()

const broadcast = broadcastToWindows

/**
 * RunEvent 合批缓冲（2026-12-03）：节点事件按 EVENT_FLUSH_INTERVAL_MS 批量推给
 * 渲染层（run:event:batch 数组通道），与 DB 落库的 200ms 合批同节拍 ——
 * 长流程高频日志不再逐条 webContents.send 打满渲染进程消息泵。
 * run:start / run:end 不进批：订阅方靠它们即时切换状态（防重入空窗）。
 */
const EVENT_FLUSH_INTERVAL_MS = 200
let eventBuffer: RunEvent[] = []
let eventFlushTimer: NodeJS.Timeout | null = null

function flushEventBuffer(): void {
  eventFlushTimer = null
  if (!eventBuffer.length) return
  const batch = eventBuffer
  eventBuffer = []
  broadcast(EVENT_CH.runEventBatch, batch)
}

function broadcastEvent(event: RunEvent, immediate: boolean): void {
  if (immediate) {
    broadcast(EVENT_CH.runEvent, event)
    return
  }
  eventBuffer.push(event)
  if (!eventFlushTimer) eventFlushTimer = setInterval(flushEventBuffer, EVENT_FLUSH_INTERVAL_MS)
}

function stopEventFlush(): void {
  if (eventFlushTimer) {
    clearInterval(eventFlushTimer)
    eventFlushTimer = null
  }
  // 关停前把剩余事件冲出去，避免丢尾部事件
  flushEventBuffer()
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

  start(payload: StartRunPayload): {
    runId: string
    droppedPins?: Array<{ nodeKey: string; reason: string }>
  } {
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

    /**
     * 同项目防重入（正式项目运行）：只拒绝**仍在推进**的运行（running/queued/paused）。
     * 已被停止（status='stopped'）但还在 activeRuns 里收尾的运行必须放行 ——
     * 用户口径「停止即回到发布待命、可立即再启动」：停止受理的瞬间项目就该可启动，
     * 旧运行收尾（浏览器会话回收等）与新运行启动互不干扰（新运行有自己的控制器与闸门）。
     * 测试运行不占运行墙，不受此限。
     */
    if (plan.projectId && !isTest) {
      for (const existing of activeRuns.values()) {
        if (
          existing.projectId === plan.projectId &&
          !existing.isTest &&
          (existing.status === 'running' ||
            existing.status === 'queued' ||
            existing.status === 'paused')
        ) {
          throw new Error(`项目「${plan.projectName}」已在运行中，请先停止上一轮。`)
        }
      }
    }

    // 排期语义（用户定案）：定义了 cron ≠ 自动运行。只有显式启用排期
    // （检查器开关 / armSchedule）的项目才会被调度器按 cron 触发；
    // 正式运行不再隐式点亮 —— 手动跑一次不改变项目的调度状态。
    // 停止运行中的正式实例仍会熄灭排期（见 stop()）。

    // 「执行到此为止」：把图裁剪成目标节点 + 其全部上游的子图，下游不参与本次运行
    const graph = payload.stopAtNodeKey
      ? pruneGraphToAncestors(plan.graph, payload.stopAtNodeKey)
      : plan.graph

    /**
     * 钉住输出（方案 A「节点钉住输出」）：只对项目测试运行生效。
     * 渲染层只传引用（nodeKey + runId），这里就地从 run_record 解析出实际数据 ——
     * 大对象不跨 IPC 往返。引用失效（来源运行已删 / 节点已移除）就地丢弃，
     * droppedPins 随 start 返回给渲染层提示。
     * 正式运行一律忽略：钉住数据是旧的，不能混进生产链路。
     */
    let pinnedOutputs: Record<string, ResolvedPin> | undefined
    let droppedPins: Array<{ nodeKey: string; reason: string }> | undefined
    if (isTest && plan.projectId && payload.pins?.length) {
      const resolution = resolvePinnedOutputs(payload.pins, graph, (runId) => runDao.get(runId))
      if (Object.keys(resolution.pinnedOutputs).length) pinnedOutputs = resolution.pinnedOutputs
      if (resolution.dropped.length) droppedPins = resolution.dropped
    }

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
      // 「执行到此为止」裁剪后重算涉及的工作流，被剪掉的下游不冒充运行中
      orchestrated:
        payload.stopAtNodeKey && plan.projectId
          ? collectOrchestratedWorkflows(graph, plan.mode)
          : plan.orchestrated,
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
      popupPolicy: plan.popupPolicy,
      failurePolicy: plan.failurePolicy ?? 'continue-independent',
      cronExpr: plan.cronExpr,
      env: plan.env,
      // 原样保留「执行到此」目标：顶层裁剪已退到所属循环节点，循环执行器还要再裁体内子图
      stopAtNodeKey: payload.stopAtNodeKey,
      // 单次运行只服务调试：正式运行忽略，避免漏跑数据
      loopItem: isTest ? payload.loopItem : undefined,
      overQuota: false,
      memoryWarned: false,
      buffer: [],
      manualPending: new Map(),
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
      isTest: run.isTest,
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
      void execute(run, graph, initialInput, payload.inputFallback, settings.defaultTimeoutMs, pinnedOutputs)
    }, 0)

    return droppedPins ? { runId: record.id, droppedPins } : { runId: record.id }
  },

  /**
   * 停止运行。返回值让 UI 区分「已受理」和「这条运行其实早就结束了」——
   * 后者在旧版本里是静默 return：前端把卡片停在「运行中」时，用户点停止毫无反馈
   * （看起来就是「停不下来」）。这里顺手重播一次实例投影，把幽灵卡片清掉。
   */
  stop(runId: string): { ok: boolean; reason?: 'already-finished' } {
    const run = activeRuns.get(runId)
    if (!run) {
      broadcastInstances()
      return { ok: false, reason: 'already-finished' }
    }
    run.controller.abort()
    run.gate.resume()
    // 受理即改投影状态：abort 是异步生效的，长超时节点要等当前步骤响应中止才真正退出，
    // 这期间 instances() 若继续报 running，实例管理弹窗与卡片墙会残留「运行中」幽灵行。
    // 投影立即转 stopped（UI 各处的活动态过滤都不含它）；真实终态仍由 execute() 按
    // runGraph 结果落库并随 run:end 广播。
    run.status = 'stopped'
    // 停止正式实例 = 用户明确不想再自动跑：解除 cron 挂载（排期启用的关闭入口），
    // 否则实例已从运行区移除，调度器仍会继续按时触发。
    if (!run.isTest && run.projectId) {
      projectDao.setSchedule(run.projectId, { scheduleArmed: false, nextRunAt: null })
    }
    broadcastInstances()
    return { ok: true }
  },

  pause(runId: string): { ok: boolean; reason?: 'already-finished' | 'not-running' } {
    const run = activeRuns.get(runId)
    if (!run) {
      broadcastInstances()
      return { ok: false, reason: 'already-finished' }
    }
    if (run.status !== 'running') return { ok: false, reason: 'not-running' }
    run.gate.pause()
    run.status = 'paused'
    runDao.updateStatus(runId, 'paused')
    broadcastInstances()
    return { ok: true }
  },

  resume(runId: string): { ok: boolean; reason?: 'already-finished' | 'not-paused' } {
    const run = activeRuns.get(runId)
    if (!run) {
      broadcastInstances()
      return { ok: false, reason: 'already-finished' }
    }
    if (run.status !== 'paused') return { ok: false, reason: 'not-paused' }
    run.gate.resume()
    run.status = 'running'
    runDao.updateStatus(runId, 'running')
    broadcastInstances()
    return { ok: true }
  },

  /**
   * 人工介入响应（manual.confirm）：结算对应待办，节点按 confirm / reject 出口继续。
   * 校验失败抛错 → IPC 折叠为 error，由运行面板 toast 提示。
   */
  respond(runId: string, nodeKey: string, action: 'confirm' | 'reject', note?: string): void {
    const run = activeRuns.get(runId)
    if (!run) throw new Error('运行不存在或已结束')
    const entry = run.manualPending.get(nodeKey)
    if (!entry) throw new Error('该步骤没有等待中的人工介入请求')
    if (action === 'confirm' && entry.req.requireNote && !String(note ?? '').trim()) {
      throw new Error('该步骤要求填写备注后才能确认')
    }
    entry.complete({ action, note: note?.trim() || undefined })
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
      orchestrated: run.orchestrated.length ? run.orchestrated : undefined,
      status: run.status,
      trigger: run.trigger,
      isTest: run.isTest,
      startedAt: run.startedAtIso,
      elapsedMs: run.status === 'running' ? now - run.startedAtMs : run.elapsedMs,
      currentNodeKey: run.currentNodeKey,
      currentNodeName: run.currentNodeName,
      cronExpr: run.cronExpr,
      quota: run.quota,
      metric: run.metric,
      overQuota: run.overQuota,
      memoryWarned: run.memoryWarned,
      manualPending: [...run.manualPending.values()].map((entry) => entry.req)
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
  // 防重入：Windows 上进程表采样要走 PowerShell，冷启动可能慢于一帧周期，
  // 不跳过的话每帧都会再压一个新的采样进程，越跑越积（十几 PowerShell 同时跑）
  if (run.sampling) return
  run.sampling = true
  try {
    await sampleMetricsOnce(run)
  } finally {
    run.sampling = false
  }
}

/**
 * 主进程自身开销（无浏览器进程的运行：请求流 / 数据加工流 / 循环体脚本）。
 *
 * 刻意不走进程表查询：这类运行跑在应用主进程里，Node 的 cpuUsage / rss 就是准确数字，
 * 而每次进程表查询在 Windows 上要冷启动一个 PowerShell（20~40MB、2~6% CPU）——
 * 循环测试反复运行时正是它把后台塞满 PowerShell 进程。
 */
function selfMetrics(run: ActiveRun): ProcessMetrics {
  const now = Date.now()
  const usage = process.cpuUsage()
  const prev = run.lastSelfCpu
  run.lastSelfCpu = { at: now, user: usage.user, system: usage.system }
  const elapsedMs = prev ? now - prev.at : 0
  // cpuUsage 单位微秒 → 单核百分比（与 pidusage 口径一致）
  const deltaUs = prev ? usage.user - prev.user + (usage.system - prev.system) : 0
  const cpu = elapsedMs > 0 ? Math.max(0, (deltaUs / 1000 / elapsedMs) * 100) : 0
  return { cpu, memoryMb: process.memoryUsage().rss / 1024 / 1024, processCount: 1 }
}

async function sampleMetricsOnce(run: ActiveRun): Promise<void> {
  const owned = browserPool.pidsForRun(run.runId)
  const own = owned.length
    ? // 有浏览器：按本次运行认领的进程树汇总（Windows 上走一次进程表快照，不再起 pidtree）
      await collectTreeMetrics(owned)
    : // 没有浏览器进程的运行跑在主进程里：Node 原生采样，零子进程
      selfMetrics(run)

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

/**
 * 登记一条人工介入待办并返回等待 promise（manual.confirm 的挂起原语）。
 *  - 广播 node:waiting：画布节点按 paused 着色，运行面板从实例待办里看到它；
 *  - 超时（timeoutMs>0）到点按「拒绝」结算，流程走兜底分支；
 *  - 运行被停止时 reject —— runner 会把它记为 skipped 而不是失败。
 */
function registerManual(
  run: ActiveRun,
  emit: (event: RunEvent) => void,
  req: ManualWaitRequest & { nodeKey: string; nodeName: string }
): Promise<ManualResponse> {
  return new Promise<ManualResponse>((resolve, reject) => {
    const entry: ManualEntry = {
      req: {
        runId: run.runId,
        nodeKey: req.nodeKey,
        nodeName: req.nodeName,
        prompt: req.prompt,
        requireNote: req.requireNote,
        since: nowIso(),
        timeoutMs: req.timeoutMs
      },
      complete: (response) => {
        cleanup()
        resolve(response)
      },
      fail: (error) => {
        cleanup()
        reject(error)
      }
    }
    const cleanup = (): void => {
      run.manualPending.delete(req.nodeKey)
      if (entry.timer) clearTimeout(entry.timer)
      run.controller.signal.removeEventListener('abort', onAbort)
    }
    const onAbort = (): void => entry.fail(new Error('运行已中止'))

    if (req.timeoutMs > 0) {
      entry.timer = setTimeout(() => entry.complete({ action: 'reject', note: '等待人工处理超时' }), req.timeoutMs)
      entry.timer.unref?.()
    }
    run.controller.signal.addEventListener('abort', onAbort)
    run.manualPending.set(req.nodeKey, entry)

    emit({
      runId: run.runId,
      projectId: run.projectId,
      workflowId: run.workflowId,
      workflowName: run.workflowName,
      type: 'node:waiting',
      nodeKey: req.nodeKey,
      nodeName: req.nodeName,
      status: 'paused',
      message: req.prompt,
      payload: { requireNote: req.requireNote, timeoutMs: req.timeoutMs },
      ts: nowIso()
    })
    broadcastInstances()
  })
}

interface RunPlan {
  projectId: string | null
  workflowId: string | null
  workflowName: string
  projectName: string
  graph: WorkflowGraph
  /** 运行模式：测试跟草稿、正式锁快照；嵌套项目统计工作流时用同一模式装配 */
  mode: ProjectRunMode
  /** 项目运行涉及的引用工作流（单工作流运行为空数组） */
  orchestrated: Array<{ workflowId: string; workflowName: string }>
  quota: ProjectResourceQuota | null
  retryPolicy: ProjectRetryPolicy | null
  failurePolicy: ProjectFailurePolicy | null
  popupPolicy: PopupPolicy | null
  cronExpr: string | null
  env: Record<string, string>
}

/**
 * 一次编排运行涉及的全部引用工作流：画布上的工作流节点 + 循环体子图 +
 * 嵌套项目内层的工作流，按 workflowId 去重。
 * Lab「运行工作流」用这份清单计数：项目只要在跑，它包含的每个工作流都算运行中——
 * 串行编排（maxNodeConcurrency=1）同一时刻只执行一个内层工作流，
 * 按「此刻正在执行」数永远数不到画布全貌，用户会以为其余工作流没被运行。
 */
function collectOrchestratedWorkflows(
  graph: WorkflowGraph,
  mode: ProjectRunMode
): Array<{ workflowId: string; workflowName: string }> {
  const seen = new Map<string, string>()
  const visitedProjects = new Set<string>()

  const walk = (part: WorkflowGraph): void => {
    for (const node of part.nodes) {
      if (node.type === 'flow.workflow') {
        const workflowId = String(node.config.workflowId ?? '')
        if (workflowId && !seen.has(workflowId)) {
          seen.set(workflowId, String(node.config.workflowName ?? node.name ?? workflowId))
        }
      } else if (node.type === 'flow.loop') {
        // 循环体子图装在节点里（composeCanvasGraph 放进 config.body）
        const body = node.config.body as WorkflowGraph | undefined
        if (body?.nodes?.length) walk(body)
      } else if (node.type === 'flow.project') {
        // 嵌套项目：按同一模式装配子项目画布后继续向内收集（visited 防环）
        const projectId = String(node.config.projectId ?? '')
        if (projectId && !visitedProjects.has(projectId)) {
          visitedProjects.add(projectId)
          const nested = projectDao.get(projectId)
          if (nested) walk(composeProjectGraph(nested, mode))
        }
      }
    }
  }

  walk(graph)
  return [...seen].map(([workflowId, workflowName]) => ({ workflowId, workflowName }))
}

/**
 * 运行计划：决定这次到底跑哪张图。
 *  - 给了 `projectId`：跑**项目画布装配出的 DAG**（测试运行用草稿，正式运行用锁定快照）；
 *  - 只给 `workflowId`：跑单条工作流的草稿（M4 / M5 / M8 的测试运行）。
 *
 * 开跑前先做画布校验：环、端口类型不匹配、引用丢失都必须在这里拦下 ——
 * 让错误停在「按下运行」那一刻，比跑一半再失败便宜得多。
 */
function resolveRunPlan(payload: StartRunPayload, _isTest: boolean): RunPlan {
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

    /**
     * 工作流不需要单独发布：正式运行同样读被引用工作流的当前草稿，
     * 项目里改了工作流立刻生效（不再有「发布快照」这一层）。
     */
    const mode: ProjectRunMode = 'draft'
    const graph = composeProjectGraph(project, mode)
    return {
      projectId: project.id,
      workflowId: null,
      workflowName: project.name,
      projectName: project.name,
      graph,
      mode,
      orchestrated: collectOrchestratedWorkflows(graph, mode),
      quota: project.resource,
      retryPolicy: project.retryPolicy,
      failurePolicy: project.failurePolicy,
      popupPolicy: project.popupPolicy,
      cronExpr: project.cronExpr,
      // 编排运行时每个被引用工作流各有自己的环境，由 flow.workflow 执行器注入（全局打底 + 工作流覆盖）；
      // 顶层节点没有工作流环境，这里注入全局变量供 {{env.KEY}} 兜底
      env: globalEnvVars()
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
    // 工作流没有「发布」概念：单工作流运行同样直接跑当前草稿
    mode: 'draft',
    orchestrated: [],
    quota: null,
    retryPolicy: null,
    failurePolicy: null,
    // 单工作流运行取这条工作流自己的配置：页面工作流编辑器里点「测试运行」就是这条路，
    // 编辑器里配的弹窗策略必须在这里生效，否则用户会觉得配置没起作用
    popupPolicy: workflow.popupPolicy,
    cronExpr: null,
    // 全局变量（设置页）打底，工作流自己的环境变量同名覆盖（更具体的配置优先）
    env: { ...globalEnvVars(), ...activeEnvVars(workflow.environment) }
  }
}

/**
 * 工作流级运行（projectId=null，含编辑器「测试运行」/单独运行）的 $Global 兜底。
 * $Global 只由 HTTP 节点输出映射的 globe 开关在运行中暴露；单独跑一条下游脚本
 * 工作流时，画布上的 HTTP 上游不在本次运行里，所有 $Global 引用都会落空。
 * 这里回注「画布上引用了该工作流的项目」最近一次成功运行落库的 globals 快照
 * （见 execute() 的 context.globals），让单独调试与画布整链运行拿到同一份数据。
 */
function resolveFallbackGlobals(workflowId: string): Record<string, unknown> | null {
  const projectIds = projectDao
    .all()
    .filter((project) =>
      project.canvas.nodes.some(
        (node) => node.kind === 'workflow' && node.workflowId === workflowId
      )
    )
    .map((project) => project.id)
  if (!projectIds.length) return null
  return runDao.latestGlobalsSnapshot(projectIds)
}

async function execute(
  run: ActiveRun,
  graph: WorkflowGraph,
  initialInput: unknown,
  initialInputFallback: unknown,
  defaultTimeoutMs: number,
  pinnedOutputs?: Record<string, ResolvedPin>
): Promise<void> {
  const emit = (event: RunEvent): void => {
    if (event.nodeKey && event.status) {
      if (event.type === 'node:start') {
        run.currentNodeKey = event.nodeKey
        run.currentNodeName = event.nodeName ?? null
      }
    }
    run.buffer.push(toPersistence(event))
    // 终止事件即时送达（渲染层靠 run:end 摘状态记号），节点事件走 200ms 合批
    broadcastEvent(event, event.type === 'run:start' || event.type === 'run:end')
  }

  try {
    const settings = getSettings()
    // 工作流级运行（projectId=null，含编辑器试运行）时画布上的 HTTP 上游不在本次运行里，
    // $Global 无从暴露 —— 回注引用该工作流的项目最近一次成功运行暴露的值，
    // 让单独调试下游脚本时 $Global.app_token 这类引用仍有数据（见 resolveFallbackGlobals）。
    // 项目级运行传同一个空对象，runGraph 结束后这里能读到本次实际暴露的快照用于落库。
    const globals: Record<string, unknown> =
      run.projectId === null && run.workflowId
        ? (resolveFallbackGlobals(run.workflowId) ?? {})
        : {}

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
      // 项目级弹窗策略：浏览器会话据此决定是否自动关闭浮层、按哪些选择器关
      popupPolicy: run.popupPolicy ?? undefined,
      env: run.env,
      // $Global 共享变量（HTTP 输出映射 globe 暴露）：工作流级运行回注兜底值，
      // 项目级运行传空对象起步（实例级，不受旧值污染），结束后统一落库快照
      globals,
      // 节点并行度（6.2）：设置页「节点并行度」，浏览器节点在 runner 内部串行化
      concurrency: Math.max(1, settings.maxNodeConcurrency),
      // 运行节奏：设置页「节点间隔 / 循环轮次间隔」——批次与轮次间的中间加载缓冲
      nodeIntervalMs: Math.max(0, settings.nodeIntervalMs ?? 0),
      loopIntervalMs: Math.max(0, settings.loopIntervalMs ?? 0),
      initialInput,
      initialInputFallback,
      // 项目画布运行：顶层节点的「全局数据」= 它自己收到的连线数据（见 RunContext.topLevelCanvas）
      topLevelCanvas: run.projectId !== null,
      // 「执行到此」目标继续下传：目标在循环体内部时由循环执行器再裁一层子图
      stopAtNodeKey: run.stopAtNodeKey,
      // 循环体单次运行：只跑选中项，按 nodeKey 命中具体循环节点
      loopItem: run.loopItem,
      // 钉住输出（方案 A，仅项目测试运行有值）：钉住节点虚拟执行成功、上游链剪枝
      pinnedOutputs,
      signal: run.controller.signal,
      pauseGate: run.gate,
      // 人工介入（manual.confirm）：待办挂本次运行，运行面板响应后流程继续
      manualBridge: {
        waitFor: (req) => registerManual(run, emit, req)
      },
      onEvent: emit,
      /**
       * 「运行过程」面板：只有测试运行采集节点快照。
       * 正式运行（定时/并发）不该为一屏演示画面，给每个页面节点多付一次截图。
       */
      captureShots: run.isTest,
      onNodeShot: (shot) => broadcast(EVENT_CH.runShot, shot),
      // 测试运行结束后把浏览器交给编辑器：画面停在最后一个节点，而不是跳回起始页
      preserveBrowser: run.isTest,
      onNodeLog: (nodeId, nodeName, message, payload) => {
        emit({
          runId: run.runId,
          projectId: run.projectId,
          workflowId: run.workflowId,
          workflowName: run.workflowName,
          type: 'log',
          nodeKey: nodeId,
          nodeName,
          message,
          // 明细（例如「关掉的是哪个浮层、点了哪个控件」）必须落库：
          // 日志中心只看标题无法排查「关了 8 个但弹窗还在」这类问题
          ...(payload !== undefined ? { payload } : {}),
          ts: nowIso()
        })
      }
    })

    run.elapsedMs = result.durationMs
    const status: RunStatus = result.status
    run.status = status
    try {
      runDao.finish(run.runId, {
        status,
        durationMs: result.durationMs,
        peakMemoryMb: run.peakMemoryMb,
        // nodeOutputs 落库前叶子截断：结构保留（上游数据/本次产出面板靠字段路径），
        // 长值（base64 图、大表格）截断——run_record.context_json 曾因此膨胀到 200MB+。
        // 不打码：编辑器「测试运行」会把这份 nodeOutputs 当真实上游数据回注脚本
        //（ScriptEditorView resolveTestInput → run.start input），打码值喂给脚本
        // 会直接破坏解析（token 拿到 "***[已脱敏]"）。凭据明文本就落本地库，非新增暴露面。
        context: {
          nodeOutputs: truncateForLogSafe(result.nodeOutputs),
          nodeStatuses: result.nodeStatuses,
          // 本次运行实际暴露的 $Global 快照（仅非空时落库）：工作流级运行的下次
          // 兜底回注就以「最近一次成功运行」的这份快照为数据源，持续可用。
          // 用 truncate 不打码（同 nodeOutputs 理由）：token 值必须保持可引用
          ...(Object.keys(globals).length ? { globals: truncateForLogSafe(globals) } : {})
        },
        error: result.error
      })
      // 测试运行决定项目能否发布；正式运行不改动项目状态
      if (run.projectId && run.isTest) {
        markProjectTested(run.projectId, run.runId, status === 'success')
      }
    } catch (error) {
      // 落库失败不得吞掉终止事件：渲染层靠 run:end 摘掉「运行中」转圈
      engineLog.error('运行记录落库失败', error)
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
    // 主窗口收起（最小化/隐藏）时的桌面提醒：用户看着界面时由 run-notify 自行跳过
    notifyRunFinished({
      status,
      name: run.projectId ? run.projectName : run.workflowName,
      durationMs: result.durationMs,
      error: result.error?.message ?? null
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    run.status = 'failed'
    try {
      runDao.finish(run.runId, {
        status: 'failed',
        durationMs: Date.now() - run.startedAtMs,
        peakMemoryMb: run.peakMemoryMb,
        error: { message }
      })
      // 失败也记住这次运行：输出面板要能回看「它到底哪一步挂了」
      if (run.projectId && run.isTest) markProjectTested(run.projectId, run.runId, false)
    } catch (dbError) {
      // 落库失败不得吞掉终止事件：渲染层靠 run:end 摘掉「运行中」转圈
      engineLog.error('失败运行落库失败', dbError)
    }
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
    // 异常终止同样走桌面提醒（收起时也能知道运行挂了）
    notifyRunFinished({
      status: 'failed',
      name: run.projectId ? run.projectName : run.workflowName,
      durationMs: Date.now() - run.startedAtMs,
      error: message
    })
  } finally {
    // 兜底：无论怎么结束都不能留下未结算的挂起 promise（否则执行器协程泄漏）
    for (const entry of run.manualPending.values()) entry.fail(new Error('运行已结束'))
    run.manualPending.clear()
    clearInterval(run.flushTimer)
    clearInterval(run.metricTimer)
    flushBuffer(run)
    activeRuns.delete(run.runId)
    broadcastInstances()
  }
}

/** 应用退出：冲掉合批缓冲并停掉 flush 定时器（不冲会丢尾部事件） */
export function shutdownRunEventBroadcast(): void {
  stopEventFlush()
}

