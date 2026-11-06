/**
 * 工作流引擎核心：DAG 拓扑执行 + 状态机 + 上下文传播 + 暂停/停止语义。
 *
 * 状态机：pending → running → success | failed | skipped
 * 暂停语义：节点边界挂起（浏览器操作不可中断到半步，需在 UI 侧说明）
 */
import type {
  NodeRetryPolicy,
  NodeStatus,
  PopupPolicy,
  RunError,
  RunEvent,
  RunNodeShot,
  RunStatus,
  WorkflowEdge,
  WorkflowGraph,
  WorkflowNode
} from '@shared/types'
import { registry, type ManualBridgeImpl, type NodeOutput, type RunContext } from './registry'
import { isCustomNodeType } from '@shared/node-spec'
import { customNodeExecutor } from './executors/custom'
import {
  captureFailureScreenshot,
  captureNodeShot,
  preserveRunBrowser,
  releaseRunBrowser
} from './executors/browser'
import { engineLog } from '../utils/logger'

export interface RunGraphOptions {
  runId: string
  workflowId: string | null
  projectId: string | null
  workflowName: string
  graph: WorkflowGraph
  workspaceDir: string
  downloadDir: string
  defaultTimeoutMs: number
  /** 正式运行的浏览器是否无头（来自设置项，编辑器侧另有强制无头） */
  headless: boolean
  /** 资源配额：浏览器实例 / 页面数上限（项目配额 + 全局设置） */
  maxBrowsers?: number
  maxPages?: number
  /**
   * 项目级默认重试（M6）：节点自身没有 retry 时套用。
   * 内层工作流由 flow.workflow 执行器转发，保证「项目里配的重试」对内层节点同样生效。
   */
  defaultRetry?: NodeRetryPolicy
  /**
   * 弹窗策略：浏览器会话据此决定是否自动关闭浮层、按哪些自定义选择器关。
   * 循环体 / 嵌套工作流必须继续往下转发，否则内层节点会退回默认策略。
   */
  popupPolicy?: PopupPolicy
  /** 当前生效的环境变量（`{{env.KEY}}`） */
  env?: Record<string, string>
  concurrency?: number
  /**
   * 项目级失败策略（M6 6.2）：
   *  - continue-independent（默认）：失败节点的下游跳过，无依赖分支继续执行——v1.0 固有行为
   *  - fail-fast：失败即停，立即取消调度循环，尚未开始的节点保持 skipped，运行记为 failed
   */
  failurePolicy?: 'continue-independent' | 'fail-fast'
  initialInput?: unknown
  /**
   * `initialInput` 被收窄时的兜底来源（上游完整输出）。
   * 两条链路会用到：独立编辑器「发送」测试（把画布上游输出喂给单节点图），
   * 以及编排节点嵌套运行（把外层 input 转发给内层首节点）。
   */
  initialInputFallback?: unknown
  /**
   * 复用外层运行变量。
   * 循环体子图必须复用它：内嵌浏览器会话就挂在 vars 上，每次迭代重开浏览器既慢又丢登录态。
   */
  sharedVars?: Record<string, unknown>
  /** 子图跑完不回收浏览器（循环体每轮结束时由外层统一回收） */
  keepBrowserSession?: boolean
  /** 外部控制句柄：由运行服务注入，用于暂停 / 停止 */
  signal?: AbortSignal
  /**
   * 暂停闸门。刻意用结构化接口而非 PauseGate 类：
   * M6 的编排节点会嵌套调用本函数，需要把**外层**的暂停闸门转发进来
   * （内层没有自己的暂停按钮，暂停的唯一入口是整次运行）。
   */
  pauseGate?: PauseGateLike
  /**
   * 人工介入桥（manual.confirm 专用）：由运行服务注入，嵌套运行时由编排执行器
   * 转发外层桥 —— 待办统一挂在外层运行上，运行面板一处处理。
   */
  manualBridge?: ManualBridgeImpl
  onEvent: (event: RunEvent) => void
  onNodeLog: (nodeId: string, nodeName: string, message: string, payload?: unknown) => void
  /**
   * 采集每个页面节点的画面快照（仅测试运行）。
   * 引擎不自带 UI：谁来收、存哪里由调用方决定（当前是 run.service 直接广播给编辑器）。
   */
  captureShots?: boolean
  onNodeShot?: (shot: RunNodeShot) => void
  /**
   * 运行结束后不回收浏览器会话，交给编辑器继续持有（仅测试运行）。
   * 关掉再按起始 URL 重开会把页面跳回首页，用户要的是「停在最后一个节点」。
   */
  preserveBrowser?: boolean
}

export interface RunGraphResult {
  status: Extract<RunStatus, 'success' | 'failed' | 'stopped'>
  nodeOutputs: Record<string, NodeOutput>
  nodeStatuses: Record<string, NodeStatus>
  error: RunError | null
  durationMs: number
  /** 保留下来的浏览器会话（仅测试运行）：编辑器接管它，画面停在最后一个节点 */
  browserSessionId?: string | null
}

/** 运行引擎对暂停闸门的最小依赖（见 RunGraphOptions.pauseGate 的说明） */
export interface PauseGateLike {
  wait: () => Promise<void>
  /**
   * 订阅「暂停请求」：pause() 被调用的瞬间同步触发回调。
   * 供运行中的节点立即中断执行（等待类节点动辄 10-30s，等它跑完再冻结
   * 在界面上就是「暂停了还在跑」）。编排执行器以 `{ wait }` 形式转发外层
   * 闸门时没有该方法 —— 调用方必须按可选能力降级。
   */
  onPause?: (listener: () => void) => () => void
}

/**
 * 暂停闸门：在当前节点执行完毕后挂起（浏览器操作不可中断到半步）。
 * 由运行服务持有实例，从而支持 UI 的暂停/继续。
 */
export class PauseGate {
  private paused = false
  private waiters: Array<() => void> = []
  private pauseListeners = new Set<() => void>()

  pause(): void {
    this.paused = true
    for (const listener of [...this.pauseListeners]) listener()
  }

  resume(): void {
    this.paused = false
    const waiters = this.waiters
    this.waiters = []
    waiters.forEach((resolve) => resolve())
  }

  get isPaused(): boolean {
    return this.paused
  }

  wait(): Promise<void> {
    if (!this.paused) return Promise.resolve()
    return new Promise<void>((resolve) => this.waiters.push(resolve))
  }

  onPause(listener: () => void): () => void {
    this.pauseListeners.add(listener)
    return () => this.pauseListeners.delete(listener)
  }
}

/**
 * 暂停打断：正在执行的「可安全重跑」节点（等待 / 提取 / 导航）被暂停请求
 * 中断时抛出。不算失败、不消耗重试次数 —— 恢复后整个节点从头重跑。
 */
class PauseInterruptedError extends Error {
  constructor() {
    super('已暂停，节点执行被中断')
    this.name = 'PauseInterruptedError'
  }
}

/**
 * 暂停可立即打断的节点类型：只读或幂等（恢复后重跑不会产生重复副作用）。
 * 这些节点普遍挂着 10-30s 的超时等待 —— 不能打断的话，「点暂停」后循环体
 * 还会继续动半分钟。点击 / 填写 / 上传类有真实副作用，仍按节点边界挂起。
 */
const PAUSE_INTERRUPTIBLE = new Set(['browser.wait', 'browser.extract', 'browser.goto', 'browser.check'])

/**
 * 浏览器节点串行锁（并发执行的前提，见 6.2「无依赖节点可并行」）：
 * 同一次运行共享同一个页面会话（挂在 runVars 上），两个 browser.* 节点并行
 * 会同时操作同一个页面——一个在点击、一个在填表，结果不可预测。
 * 锁以 runVars 为键存 WeakMap：循环体子图（sharedVars 复用）天然共享同一把锁，
 * 编排节点的内层工作流各自新建 vars，各开各的浏览器，天然互不影响。
 */
interface BrowserMutex {
  tail: Promise<void>
}
const browserMutexes = new WeakMap<object, BrowserMutex>()

function getBrowserMutex(runVars: Record<string, unknown>): BrowserMutex {
  let mutex = browserMutexes.get(runVars)
  if (!mutex) {
    mutex = { tail: Promise.resolve() }
    browserMutexes.set(runVars, mutex)
  }
  return mutex
}

/** 排队执行浏览器节点：前一个失败也不阻塞后面的（尾 promise 永不 reject） */
function queueBrowserTask<T>(mutex: BrowserMutex, task: () => Promise<T>): Promise<T> {
  const result = mutex.tail.then(task, task)
  mutex.tail = result.then(
    () => undefined,
    () => undefined
  )
  return result
}

/**
 * 判断一条边是不是「循环体末端回接边」（循环体末节点 → 循环节点）：
 * 该边的 source 能从循环节点的「循环体(each)」出口不经 loop 本身静态可达。
 * 只看图结构，不依赖运行时状态 —— 调度器建图阶段就能把这类边从入度里摘掉。
 */
function isLoopBackEdge(loopId: string, edge: WorkflowEdge, edges: WorkflowEdge[]): boolean {
  if (edge.target !== loopId || edge.source === loopId) return false
  const queue = edges
    .filter((e) => e.source === loopId && e.sourceHandle === 'each')
    .map((e) => e.target)
  const seen = new Set<string>([loopId])
  while (queue.length) {
    const id = queue.shift()!
    if (id === edge.source) return true
    if (seen.has(id)) continue
    seen.add(id)
    for (const next of edges) if (next.source === id) queue.push(next.target)
  }
  return false
}

function buildAdjacency(edges: WorkflowEdge[]): {
  outgoing: Map<string, WorkflowEdge[]>
  incoming: Map<string, WorkflowEdge[]>
  indegree: Map<string, number>
} {
  const outgoing = new Map<string, WorkflowEdge[]>()
  const incoming = new Map<string, WorkflowEdge[]>()
  const indegree = new Map<string, number>()
  for (const edge of edges) {
    if (!outgoing.has(edge.source)) outgoing.set(edge.source, [])
    outgoing.get(edge.source)!.push(edge)
    if (!incoming.has(edge.target)) incoming.set(edge.target, [])
    incoming.get(edge.target)!.push(edge)
    indegree.set(edge.target, (indegree.get(edge.target) ?? 0) + 1)
  }
  return { outgoing, incoming, indegree }
}

function collectDescendants(edges: WorkflowEdge[], startIds: string[]): Set<string> {
  const outgoing = new Map<string, string[]>()
  for (const edge of edges) {
    if (!outgoing.has(edge.source)) outgoing.set(edge.source, [])
    outgoing.get(edge.source)!.push(edge.target)
  }
  const visited = new Set<string>()
  const queue = [...startIds]
  while (queue.length) {
    const id = queue.shift()!
    for (const next of outgoing.get(id) ?? []) {
      if (visited.has(next)) continue
      visited.add(next)
      queue.push(next)
    }
  }
  return visited
}

export async function runGraph(options: RunGraphOptions): Promise<RunGraphResult> {
  const startedAt = Date.now()
  const { graph, onEvent } = options
  const nodes = graph.nodes ?? []
  const edges = graph.edges ?? []

  const nodeStatuses: Record<string, NodeStatus> = {}
  const nodeOutputs: Record<string, NodeOutput> = {}
  nodes.forEach((node) => (nodeStatuses[node.id] = 'pending'))

  const pauseGate = options.pauseGate ?? new PauseGate()
  /**
   * 外部 signal（用户停止）与内部 abort（fail-fast 失败即停）分开：
   * 两者语义不同——外部停止 → 运行记 stopped；失败即停 → 有 firstError，运行记 failed。
   * 调度循环与执行器只看组合后的 signal；最终状态判定只看外部。
   */
  const externalSignal = options.signal ?? null
  const internalAbort = new AbortController()
  const signal = externalSignal
    ? AbortSignal.any([externalSignal, internalAbort.signal])
    : internalAbort.signal
  const failurePolicy = options.failurePolicy ?? 'continue-independent'
  let firstError: RunError | null = null
  /** 运行级共享变量：跨节点复用（例如整条流程共用一个内嵌浏览器会话） */
  const runVars: Record<string, unknown> = options.sharedVars ?? {}
  /** 分支类节点执行后声明「本次命中了哪些输出端口」，用于剪掉未命中的分支 */
  const activePortsByNode = new Map<string, string[]>()
  /**
   * 已被分支剪掉的边：它们仍要「放行」入度（否则汇合点会永远等一个不会来的输入），
   * 但不能再把数据送进汇合点 —— 否则汇合节点会拿到被跳过分支的输出。
   */
  const deadEdges = new Set<WorkflowEdge>()

  const emit = (event: Partial<RunEvent> & Pick<RunEvent, 'type'>): void => {
    onEvent({
      runId: options.runId,
      projectId: options.projectId,
      workflowId: options.workflowId,
      workflowName: options.workflowName,
      ts: new Date().toISOString(),
      ...event
    } as RunEvent)
  }

  /**
   * 节点过程快照。只对页面类节点采集：数据 / HTTP 节点截出来的是上一张的重复画面，
   * 白付一次截图开销。失败也留图 —— 失败现场恰恰是最需要复盘的。
   */
  const shootNode = async (
    node: WorkflowNode,
    status: 'success' | 'failed',
    durationMs: number
  ): Promise<void> => {
    if (!options.captureShots || !options.onNodeShot) return
    if (!node.type.startsWith('browser.')) return
    const shot = await captureNodeShot(runVars)
    if (!shot) return
    options.onNodeShot({
      runId: options.runId,
      nodeKey: node.id,
      nodeName: node.name,
      status,
      durationMs,
      ts: new Date().toISOString(),
      ...shot
    })
  }

  const { incoming, indegree } = buildAdjacency(edges)

  /**
   * 循环体「末端回接边」（循环体末节点 → 循环节点）只是结构占位：
   * 子图不含它（bodyEdges 只留体内边），它也不该给 loop 计入度、
   * 更不该把子图输出回喂给 loop —— 否则 loop 永远等一个不会来的输入，
   * Kahn 调度一个 ready 都凑不出来，整张图静默卡死、全部节点被兜底跳过。
   * 语义与分支剪枝的「死边」一致：放行入度、不传数据（deadEdges）。
   */
  for (const edge of edges) {
    const isLoopTarget = nodes.some((n) => n.id === edge.target && n.type === 'flow.loop')
    if (!isLoopTarget || !isLoopBackEdge(edge.target, edge, edges)) continue
    indegree.set(edge.target, Math.max(0, (indegree.get(edge.target) ?? 1) - 1))
    deadEdges.add(edge)
  }

  if (!nodes.length) {
    return {
      status: 'success',
      nodeOutputs,
      nodeStatuses,
      error: null,
      durationMs: Date.now() - startedAt
    }
  }

  const remaining = new Map<string, number>()
  nodes.forEach((node) => remaining.set(node.id, indegree.get(node.id) ?? 0))

  const runOne = async (nodeId: string): Promise<void> => {
    const node = nodes.find((n) => n.id === nodeId)
    if (!node) return

    /**
     * 暂停闸必须卡在 node:start 之前：否则「点击暂停」后下一个节点会先亮起
     * 「运行中」再卡在闸门上不真正执行 —— 界面上看就像「暂停了还在跑」。
     * 循环体子图共用同一闸门（iterateLoop 原样透传），这一处兜住所有层级。
     */
    await pauseGate.wait()
    if (signal.aborted) return

    const executor = registry.get(node.type) ?? (isCustomNodeType(node.type) ? customNodeExecutor : undefined)
    nodeStatuses[node.id] = 'running'
    let nodeStarted = Date.now()

    // 解析输入：沿入边把上游输出映射到目标端口。
    // 必须先于 node:start：start 事件携带输入快照（payload.inputs），编排画布的
    // 「上游数据」面板与失败详情的上下文快照都从事件流取这一份。
    const inputs: Record<string, unknown> = {}
    /** 各端口的兜底来源（上游完整输出），见 RunContext.inputFallbacks 的说明 */
    const inputFallbacks: Record<string, unknown> = {}
    if (!incoming.get(node.id)?.length && options.initialInput !== undefined) {
      inputs.input = options.initialInput
      if (options.initialInputFallback !== undefined) inputFallbacks.input = options.initialInputFallback
    }
    for (const edge of incoming.get(node.id) ?? []) {
      // 汇合点上可能有「未命中分支」的入边：只放行入度，不传数据
      if (deadEdges.has(edge)) continue
      const upstream = nodeOutputs[edge.source] ?? {}
      // 未指定源端口时传递上游完整输出，支持 {{input.body.data}} 这类引用；
      // 显式选择源端口时仍只传递该端口的值。
      const value = edge.sourceHandle && edge.sourceHandle in upstream
        ? upstream[edge.sourceHandle]
        : upstream
      const inKey = edge.targetHandle || 'input'
      if (inKey in inputs) {
        const existing = inputs[inKey]
        inputs[inKey] = Array.isArray(existing) ? [...existing, value] : [existing, value]
      } else {
        inputs[inKey] = value
      }
      // 收窄后仍保留完整输出：画布单锚点连线必然带上首端口 sourceHandle，
      // 收窄会让「上游数据」面板给出的 {{input.body.data}} 取空。
      inputFallbacks[inKey] = upstream
    }

    emit({
      type: 'node:start',
      nodeKey: node.id,
      nodeName: node.name,
      status: 'running',
      payload: { inputs }
    })

    if (!executor) {
      const suggestion = suggestNodeType(node.type)
      const message = `节点类型未注册执行器：${node.type}${suggestion ? `（是否想用 ${suggestion}？）` : ''}`
      nodeStatuses[node.id] = 'failed'
      firstError = { message, nodeKey: node.id, nodeName: node.name }
      emit({ type: 'node:failed', nodeKey: node.id, nodeName: node.name, status: 'failed', message })
      options.onNodeLog(node.id, node.name, message)
      return
    }

    const validationErrors = executor.validate?.(node) ?? []
    if (validationErrors.length) {
      const message = validationErrors.join('；')
      nodeStatuses[node.id] = 'failed'
      firstError = { message, nodeKey: node.id, nodeName: node.name }
      emit({ type: 'node:failed', nodeKey: node.id, nodeName: node.name, status: 'failed', message })
      options.onNodeLog(node.id, node.name, message)
      return
    }

    const ctx: RunContext = {
      runId: options.runId,
      workflowId: options.workflowId,
      projectId: options.projectId,
      vars: runVars,
      inputs,
      inputFallbacks,
      // 运行级输入兜底：让 `{{input.xxx}}` 在本工作流任意节点都取得到（见 RunContext.runInput）
      runInput: options.initialInput,
      logger: (message, payload) => options.onNodeLog(node.id, node.name, message, payload),
      signal,
      waitIfPaused: () => pauseGate.wait(),
      // 把「立即打断」能力透传给编排执行器：bind 保证方法拿到正确的 this；
      // 外层闸门是 { wait } 转发（无 onPause）时为 undefined，内层自动降级
      onPauseRequest: options.pauseGate?.onPause?.bind(options.pauseGate),
      // 人工介入桥：执行器只给提示信息，节点身份由这里补齐
      manual: options.manualBridge
        ? {
            waitFor: (info) =>
              options.manualBridge!.waitFor({
                ...info,
                nodeKey: node.id,
                nodeName: node.name
              })
          }
        : undefined,
      defaultTimeoutMs: options.defaultTimeoutMs,
      workspaceDir: options.workspaceDir,
      downloadDir: options.downloadDir,
      headless: options.headless,
      maxBrowsers: options.maxBrowsers,
      maxPages: options.maxPages,
      defaultRetry: options.defaultRetry,
      popupPolicy: options.popupPolicy,
      env: options.env ?? {}
    }

    /**
     * 循环节点：把「循环体」子图按数据项重跑，并把汇总结果送回「完成」出口。
     *
     * 为什么由引擎做而不是执行器：执行器拿不到图。循环体是一段子图，
     * 需要复用同一套拓扑调度、暂停/停止语义与浏览器会话。
     */
    const iterateLoop = async (output: NodeOutput): Promise<NodeOutput> => {
      const items = Array.isArray((output as { items?: unknown }).items)
        ? ((output as { items: unknown[] }).items)
        : []
      const eachTargets = edges
        .filter((e) => e.source === node.id && e.sourceHandle === 'each')
        .map((e) => e.target)
      const doneTargets = edges
        .filter((e) => e.source === node.id && e.sourceHandle === 'done')
        .map((e) => e.target)

      /**
       * 循环体来源二选一：
       *  - 工作流内：each / done 出边圈出的子图（边语义，工作流画布的接线方式）
       *  - 项目画布的「循环」节点：循环体子图随节点 config.body 携带
       *    （composeProjectGraph 装配，画布上不存在循环体连线，config 优先）
       */
      const cfgBody = node.config.body as { nodes?: WorkflowNode[]; edges?: WorkflowEdge[] } | undefined
      const cfgNodes = cfgBody?.nodes
      const hasCfgBody = !!(cfgNodes && cfgNodes.length > 0)
      const body = hasCfgBody ? new Set<string>() : collectLoopBody(node.id, eachTargets, doneTargets, edges)
      const empty = { done: { count: 0, items: [], failures: [] }, __active: ['done'] }

      if (!body.size && !hasCfgBody) {
        ctx.logger('「循环体」出口未接线，只求值数据、不执行子图', { count: items.length })
        return { ...output, __active: ['done'] }
      }

      /**
       * 循环体必须是自洽子图：末端要接回循环节点的「完成」出口，
       * 不能直接连到外部节点 —— 那样的边既不在子图里跑，也不会被外层接续。
       */
      if (!hasCfgBody) {
        const leaked = edges.filter(
          (edge) => body.has(edge.source) && !body.has(edge.target) && edge.target !== node.id
        )
        if (leaked.length) {
          const target = nodes.find((n) => n.id === leaked[0].target)
          throw new Error(
            `循环体末端连到了外部节点「${target?.name ?? leaked[0].target}」：请改为从「完成」出口连接`
          )
        }
      }

      if (!items.length) return empty

      const bodyNodes = hasCfgBody ? cfgNodes : nodes.filter((n) => body.has(n.id))
      const bodyEdges = hasCfgBody ? (cfgBody.edges ?? []) : edges.filter((e) => body.has(e.source) && body.has(e.target))
      const terminalIds = bodyNodes
        .filter((n) => !bodyEdges.some((e) => e.source === n.id))
        .map((n) => n.id)
      const continueOnError = node.config.continueOnError === true
      const results: Array<{ index: number; ok: boolean; output?: unknown; error?: string }> = []
      let last: RunGraphResult | null = null

      for (let index = 0; index < items.length; index += 1) {
        if (signal.aborted) break
        await pauseGate.wait()

        // 对象型迭代项注入 __index（双下划线 = 引擎旁挂约定，编辑器预览会剥除）：
        // 循环体内 browser 节点可用 {{input.__index}} 做按序定位（左右两块的行号联动），
        // script 节点经 $item 同样能读到它。数组 / 标量项无法安全加字段，保持原样。
        const raw = items[index]
        const item =
          raw && typeof raw === 'object' && !Array.isArray(raw)
            ? { ...(raw as Record<string, unknown>), __index: index }
            : raw
        const sub = await runGraph({
          runId: options.runId,
          workflowId: options.workflowId,
          projectId: options.projectId,
          workflowName: options.workflowName,
          graph: { nodes: bodyNodes, edges: bodyEdges },
          workspaceDir: options.workspaceDir,
          downloadDir: options.downloadDir,
          defaultTimeoutMs: options.defaultTimeoutMs,
          headless: options.headless,
          maxBrowsers: options.maxBrowsers,
          maxPages: options.maxPages,
          // 循环体子图沿用同一套默认重试，否则「项目级重试」在循环里会静默失效
          defaultRetry: options.defaultRetry,
          // 弹窗策略同理：浏览器会话一旦按默认策略开出来，循环体里就没法再改
          popupPolicy: options.popupPolicy,
          env: options.env,
          concurrency: 1,
          initialInput: item,
          initialInputFallback: item,
          signal,
          pauseGate,
          sharedVars: runVars,
          keepBrowserSession: true,
          onEvent,
          onNodeLog: options.onNodeLog
        })
        last = sub

        if (sub.status !== 'success') {
          const message = sub.error?.message ?? '循环体执行失败'
          results.push({ index, ok: false, error: message })
          ctx.logger(`第 ${index + 1}/${items.length} 项失败：${message}`, { level: 'error' })
          if (!continueOnError) {
            throw new Error(`第 ${index + 1}/${items.length} 项循环失败：${message}`)
          }
          continue
        }

        const terminal = terminalIds.length
          ? sub.nodeOutputs[terminalIds[terminalIds.length - 1]]
          : undefined
        results.push({ index, ok: true, output: terminal ?? null })
        ctx.logger(`第 ${index + 1}/${items.length} 项完成`)
      }

      // 循环体节点对外只呈现最后一次迭代的状态：它确实跑过一次，不该显示成「跳过」
      if (last) {
        for (const id of bodyNodes.map((n) => n.id)) {
          const status = last.nodeStatuses[id]
          if (status) nodeStatuses[id] = status
        }
      }

      return {
        done: {
          count: results.length,
          items: results,
          failures: results.filter((item) => !item.ok).length
        },
        __active: ['done']
      }
    }

    const timeoutMs = nodeTimeoutBudget(node)
    // 节点自身的 retry 永远优先；未配置时才落到项目级默认策略（M6）
    const retry = node.retry ?? options.defaultRetry
    const attempts = Math.max(1, (retry?.count ?? 0) + 1)
    const intervalMs = retry?.intervalMs ?? 0

    let lastError: Error | null = null
    let attempt = 1
    /** 当前尝试的子信号控制器：暂停打断时立刻中止可响应的内部等待，释放浏览器互斥锁 */
    let nodeAbort: AbortController | null = null
    while (attempt <= attempts) {
      try {
        await pauseGate.wait()
        if (signal.aborted) break

        // 每次尝试一个独立的子信号：暂停打断时中止可响应的内部等待
        // （browser.wait 的固定等待 / settleUrl 轮询等挂了这个信号）
        nodeAbort = new AbortController()
        ctx.signal = AbortSignal.any([signal, nodeAbort.signal])

        // browser.* 节点串行化：并发批次里多个浏览器节点按到达顺序依次执行，
        // 避免两个节点同时操作同一个共享页面会话（锁与循环体子图共享，见 getBrowserMutex）。
        // 超时预算在拿到锁之后才开始计：暂停打断后旧执行可能还占着锁一会儿
        // （Playwright 原生操作不可中断），排队等待不该吃掉节点的执行预算。
        const timed =
          node.type.startsWith('browser.')
            ? queueBrowserTask(getBrowserMutex(runVars), () =>
                timeoutMs && Number(timeoutMs) > 0
                  ? raceWithTimeout(executor.run(ctx, node), Number(timeoutMs))
                  : executor.run(ctx, node)
              )
            : timeoutMs && Number(timeoutMs) > 0
              ? raceWithTimeout(executor.run(ctx, node), Number(timeoutMs))
              : executor.run(ctx, node)
        /**
         * 暂停立即生效：可安全重跑的节点（等待 / 提取 / 导航）在暂停请求到达的
         * 瞬间被打断 —— 这些节点动辄 10-30s，「等它跑完再冻结」在界面上就是
         * 「暂停了还在跑」。打断不算失败、不消耗重试次数：恢复后整个节点
         * 从头重跑（这类节点只读或幂等，重跑无重复副作用）。
         * 点击 / 上传类节点不在此列：中断可能已发出的动作在恢复后重放会
         * 产生重复副作用（如重复点击审批），仍按「等当前节点跑完」处理。
         */
        let result: NodeOutput
        if (PAUSE_INTERRUPTIBLE.has(node.type) && options.pauseGate?.onPause) {
          let offPause: (() => void) | undefined
          const pauseHit = new Promise<never>((_, reject) => {
            offPause = options.pauseGate!.onPause!(() => reject(new PauseInterruptedError()))
          })
          try {
            result = await Promise.race([timed, pauseHit])
          } finally {
            offPause?.()
          }
        } else {
          result = await timed
        }

        // 循环节点：执行器只负责求值数组，子图迭代在这里完成
        if (node.type === 'flow.loop') result = await iterateLoop(result)

        // `__active` 是给引擎的控制信号，不能混进下游数据里
        const activePorts = takeActivePorts(result)
        if (activePorts) activePortsByNode.set(node.id, activePorts)
        nodeOutputs[node.id] = result
        nodeStatuses[node.id] = 'success'
        emit({
          type: 'node:success',
          nodeKey: node.id,
          nodeName: node.name,
          status: 'success',
          durationMs: Date.now() - nodeStarted,
          payload: summarize(result)
        })
        await shootNode(node, 'success', Date.now() - nodeStarted)
        lastError = null
        break
      } catch (error) {
        if (error instanceof PauseInterruptedError) {
          // 立刻中止被放弃执行的内部等待（abortableSleep 等会随即退出、释放浏览器锁），
          // 否则旧执行继续占锁睡满超时，恢复后的重跑会在锁上干等、直接撞超时预算
          nodeAbort?.abort()
          nodeAbort = null
          // 超时预算从重跑起重新计时：打断等待的时长不该算进恢复后的执行
          nodeStarted = Date.now()
          nodeStatuses[node.id] = 'pending'
          emit({
            type: 'node:failed',
            nodeKey: node.id,
            nodeName: node.name,
            status: 'skipped',
            message: '已暂停：该节点被中断，恢复后重新执行'
          })
          options.onNodeLog(node.id, node.name, '已暂停：当前节点执行中断，恢复后将重新执行')
          continue
        }
        lastError = error instanceof Error ? error : new Error(String(error))
        engineLog.warn('节点执行失败', {
          node: node.name,
          attempt,
          message: lastError.message
        })
        if (attempt < attempts && intervalMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, intervalMs))
        }
        attempt += 1
      }
    }

    if (lastError) {
      /**
       * 被中止（停止运行）时不要报「失败」：节点本身没错，是整次运行被叫停了。
       * 报 failed 会让日志中心里堆满假失败，掩盖真正的失败原因。
       */
      if (signal.aborted) {
        nodeStatuses[node.id] = 'skipped'
        emit({
          type: 'node:failed',
          nodeKey: node.id,
          nodeName: node.name,
          status: 'skipped',
          message: '运行已中止，该步骤未完成'
        })
        return
      }
      nodeStatuses[node.id] = 'failed'
      /**
       * 失败取证：整次运行只截一次（首次失败），且必须在浏览器被回收之前完成。
       * 嵌套执行时内层已经截过图，直接沿用它的路径，不重复劳动。
       */
      const screenshotPath =
        readScreenshotPath(lastError) ??
        (firstError ? undefined : ((await captureFailureScreenshot(runVars, options.downloadDir)) ?? undefined))

      if (!firstError) {
        firstError = {
          message: lastError.message,
          stack: lastError.stack,
          nodeKey: node.id,
          nodeName: node.name,
          screenshotPath
        }
      }
      emit({
        type: 'node:failed',
        nodeKey: node.id,
        nodeName: node.name,
        status: 'failed',
        message: lastError.message,
        /**
         * 带上「进入该节点时的上下文快照」（即上游喂进来的数据）与失败截图路径。
         * 失败详情面板要能回答「它是拿着什么数据失败的、当时页面长什么样」——
         * 只有错误堆栈远远不够。这个 payload 会随 run_node_event.payload_json 一并落库。
         */
        payload: { inputs: summarize(inputs), screenshotPath: screenshotPath ?? null },
        durationMs: Date.now() - nodeStarted
      })
      await shootNode(node, 'failed', Date.now() - nodeStarted)
      options.onNodeLog(node.id, node.name, `执行失败：${lastError.message}`)
      return
    }

    /**
     * 中止语义收口：节点在「执行中/等闸门」时被停止，会从上面的循环 break 出来，
     * 若不管它，这个节点会永远停在 running —— 与运行级的 stopped 状态自相矛盾。
     */
    if (signal.aborted && nodeStatuses[node.id] === 'running') {
      nodeStatuses[node.id] = 'skipped'
      emit({
        type: 'node:failed',
        nodeKey: node.id,
        nodeName: node.name,
        status: 'skipped',
        message: '运行已中止，该步骤未完成'
      })
    }
  }

  // Kahn 拓扑推进：入度为 0 的节点按并发上限批量执行
  const concurrency = Math.max(1, options.concurrency ?? 1)
  const ready = nodes.filter((node) => (remaining.get(node.id) ?? 0) === 0).map((n) => n.id)
  const skipped = new Set<string>()

  /** 一条边的入度释放：归零即入队 */
  const advance = (edge: WorkflowEdge): void => {
    const next = remaining.get(edge.target)
    if (next === undefined) return
    const decreased = next - 1
    remaining.set(edge.target, decreased)
    if (decreased <= 0 && nodeStatuses[edge.target] === 'pending' && !skipped.has(edge.target)) {
      ready.push(edge.target)
    }
  }

  while (ready.length || skipped.size) {
    if (signal.aborted) break

    if (!ready.length) {
      // 只剩被跳过或不可达节点
      const notDone = nodes.filter(
        (node) => nodeStatuses[node.id] === 'pending' && !skipped.has(node.id)
      )
      if (!notDone.length) break
      notDone.forEach((node) => {
        nodeStatuses[node.id] = 'skipped'
        skipped.add(node.id)
        emit({
          type: 'node:failed',
          nodeKey: node.id,
          nodeName: node.name,
          status: 'skipped',
          message: '上游未成功，节点被跳过'
        })
      })
      break
    }

    const batch = ready.splice(0, concurrency)
    await Promise.all(batch.map((nodeId) => runOne(nodeId)))

    for (const nodeId of batch) {
      const failed = nodeStatuses[nodeId] === 'failed'
      if (failed) {
        /**
         * fail-fast（M6「失败即停」）：首个失败触发内部 abort，调度循环在下一轮顶部
         * 退出，尚未开始的节点由收尾兜底统一标 skipped。同一批已完成的节点状态保留
         * （成功的成功、失败的失败，如实呈现），运行整体记为 failed。
         */
        if (failurePolicy === 'fail-fast') internalAbort.abort()
        // 失败节点：下游全部标记 skipped（红框 + 感叹号语义在渲染层呈现）
        for (const descendant of collectDescendants(edges, [nodeId])) {
          if (nodeStatuses[descendant] === 'pending' && !skipped.has(descendant)) {
            skipped.add(descendant)
            nodeStatuses[descendant] = 'skipped'
            const target = nodes.find((n) => n.id === descendant)
            emit({
              type: 'node:failed',
              nodeKey: descendant,
              nodeName: target?.name ?? descendant,
              status: 'skipped',
              message: '上游失败，节点被跳过'
            })
          }
        }
        skipped.add(nodeId)
        continue
      }

      const outgoing = edges.filter((e) => e.source === nodeId)
      const activePorts = activePortsByNode.get(nodeId)

      // 普通节点：所有出边都生效
      if (!activePorts) {
        outgoing.forEach(advance)
        continue
      }

      /**
       * 循环节点：循环体已经由引擎逐轮执行过，不能再按「未命中分支」剪枝
       * （那样会把刚跑完的节点改回 skipped）。这里只放行「完成」出口。
       */
      if (nodes.find((n) => n.id === nodeId)?.type === 'flow.loop') {
        outgoing
          .filter((edge) => !edge.sourceHandle || activePorts.includes(edge.sourceHandle))
          .forEach(advance)
        continue
      }

      /**
       * 分支节点：只有命中端口的出边会传递数据。
       * 未命中端口可达、且命中端口到不了的节点整段剪掉（标记 skipped）；
       * 若两条分支最终汇合到同一节点，该节点保留 —— 它由命中分支驱动。
       */
      const matched = outgoing.filter((e) => !e.sourceHandle || activePorts.includes(e.sourceHandle))
      const blocked = outgoing.filter((e) => e.sourceHandle && !activePorts.includes(e.sourceHandle))
      const matchedTargets = matched.map((e) => e.target)
      const blockedTargets = blocked.map((e) => e.target)

      /**
       * 可达集合必须包含「边指向的节点」本身：`collectDescendants` 只返回子孙。
       * 否则两条分支直接汇合到同一节点时，汇合点会被误判成「只在未命中分支上」。
       */
      const reachable = new Set<string>(matchedTargets)
      for (const id of collectDescendants(edges, matchedTargets)) reachable.add(id)

      const cut = new Set<string>()
      for (const id of blockedTargets) if (!reachable.has(id)) cut.add(id)
      for (const id of collectDescendants(edges, blockedTargets)) {
        if (!reachable.has(id)) cut.add(id)
      }

      for (const id of cut) {
        if (nodeStatuses[id] !== 'pending' || skipped.has(id)) continue
        skipped.add(id)
        nodeStatuses[id] = 'skipped'
        const target = nodes.find((n) => n.id === id)
        emit({
          type: 'node:failed',
          nodeKey: id,
          nodeName: target?.name ?? id,
          status: 'skipped',
          message: '未命中条件分支，节点被跳过'
        })
      }

      /**
       * 未命中端口直连汇合点时必须放行该边：边本身没被剪（目标还活着），
       * 但源端口没命中，数据不会来 —— 不放行入度，汇合点就永远停在 pending。
       * 典型形态：不满足分支直接连到后面的节点，满足分支中间还有几步。
       */
      for (const edge of blocked) {
        deadEdges.add(edge)
        if (!cut.has(edge.target)) advance(edge)
      }

      // 被剪掉的节点仍要「放行」它指向分支外的边，否则汇合点会永远等一个不会来的输入
      for (const edge of edges) {
        if (!cut.has(edge.source) || cut.has(edge.target)) continue
        deadEdges.add(edge)
        advance(edge)
      }

      matched.forEach(advance)
    }
  }

  /**
   * 兜底收口：fail-fast / 外部停止 / 图中存在不可达环时，调度循环退出后
   * 会留下仍处于 pending 的节点。节点状态机不允许残留中间态，
   * 统一落为 skipped（外部停止的 running 节点已在前面的中止语义里处理过）。
   */
  for (const node of nodes) {
    if (nodeStatuses[node.id] !== 'pending') continue
    nodeStatuses[node.id] = 'skipped'
    emit({
      type: 'node:failed',
      nodeKey: node.id,
      nodeName: node.name,
      status: 'skipped',
      message: externalSignal?.aborted ? '运行已中止，该步骤未完成' : '未被执行，节点被跳过'
    })
  }

  /**
   * 无论成功/失败/中止，都必须回收本次运行创建的浏览器会话；
   * 循环体子图例外：会话属于外层运行，提前释放会让下一轮迭代重新开浏览器。
   * 测试运行再例外一次：把会话转交给编辑器，画面才能停在最后一个节点。
   */
  let browserSessionId: string | null = null
  if (!options.keepBrowserSession) {
    if (options.preserveBrowser) browserSessionId = preserveRunBrowser(runVars)
    else await releaseRunBrowser(runVars)
  }

  /**
   * 最终状态只看外部 signal：外部停止 → stopped；
   * fail-fast 的内部 abort 保留 firstError → failed（如实呈现「有节点真失败了」）。
   */
  const status: RunGraphResult['status'] = externalSignal?.aborted
    ? 'stopped'
    : firstError
      ? 'failed'
      : 'success'

  return {
    status,
    nodeOutputs,
    nodeStatuses,
    error: firstError,
    durationMs: Date.now() - startedAt,
    browserSessionId
  }
}

/**
 * 收集循环体：从「循环体」出口可达、且不在「完成」分支上的节点。
 *
 * 落在「完成」分支上的节点是循环结束后的下游，绝不能跟着每一轮重跑；
 * 循环体末端如果连向同一个下游，那个下游会出现在 done 分支里而被排除，边界天然闭合。
 */
function collectLoopBody(
  loopId: string,
  eachTargets: string[],
  doneTargets: string[],
  edges: WorkflowEdge[]
): Set<string> {
  const reach = (starts: string[]): Set<string> => {
    const seen = new Set<string>()
    const queue = [...starts]
    while (queue.length) {
      const id = queue.shift()!
      if (id === loopId || seen.has(id)) continue
      seen.add(id)
      for (const edge of edges) if (edge.source === id) queue.push(edge.target)
    }
    return seen
  }

  const body = reach(eachTargets)
  for (const id of reach(doneTargets)) body.delete(id)
  return body
}

/**
 * 未知节点类型时给一个最接近的已注册类型。
 *
 * 这类报错几乎都来自手工改过的图数据（典型：`brower.auth` vs `browser.auth`）。
 * 只说「未注册」的话，用户得自己逐字比对两个长字符串；给个建议能立刻定位那个字母。
 */
function suggestNodeType(type: string): string | null {
  const normalized = type.trim().toLowerCase()
  let best: { type: string; distance: number } | null = null
  for (const candidate of registry.list()) {
    const distance = editDistance(normalized, candidate.toLowerCase())
    if (!best || distance < best.distance) best = { type: candidate, distance }
  }
  // 距离阈值随类型名长度放宽，但完全不相干的类型不硬凑建议
  if (!best) return null
  const threshold = Math.max(2, Math.floor(best.type.length * 0.25))
  return best.distance <= threshold ? best.type : null
}

/** Levenshtein 距离（只用于给用户提示，不参与任何执行逻辑） */
function editDistance(a: string, b: string): number {
  const rows = a.length + 1
  const cols = b.length + 1
  let previous = Array.from({ length: cols }, (_, index) => index)
  for (let i = 1; i < rows; i += 1) {
    const current = [i]
    for (let j = 1; j < cols; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost)
    }
    previous = current
  }
  return previous[cols - 1]
}

/**
 * 分支节点用 `__active` 声明本次命中的输出端口。
 * 取走后必须从输出对象里删除 —— 否则它会顺着连线流进下游节点的数据里。
 */
function takeActivePorts(output: NodeOutput): string[] | null {
  const raw = (output as { __active?: unknown }).__active
  if (raw === undefined) return null
  delete (output as Record<string, unknown>).__active
  if (!Array.isArray(raw)) return null
  return raw.filter((item): item is string => typeof item === 'string')
}

/** 被执行器挂上来的失败截图路径（嵌套执行时会从内层运行带上来） */
function readScreenshotPath(error: Error): string | undefined {
  const value = (error as Error & { screenshotPath?: unknown }).screenshotPath
  return typeof value === 'string' && value ? value : undefined
}

/**
 * 内部计时器之外还给外层留的调度余量。
 *
 * 两者预算相等时，`Promise.race` 与节点内部的 `setTimeout` 会在同一刻到点，
 * 谁先赢是调度噪声 —— 结果是「明明内部有更精确的报错，却统一变成节点超时」。
 */
const NODE_TIMEOUT_GRACE_MS = 1000

/**
 * 节点级超时预算。
 *
 * 两个字段语义不同，不能混用：
 * - `node.timeoutMs` 是**硬超时**（UI 里那个「节点超时」输入框），配了就照它杀；
 * - `node.config.timeoutMs` 是节点**内部操作的预算**（Playwright 等待、沙盒执行、循环求值）。
 *
 * 旧实现直接拿 `config.timeoutMs` 当外层 race 的预算，于是 `browser.wait` 选「固定时长」
 * 时配 5s 就等 5s、外层也在第 5s 同刻判死，等 30s 同理 —— 这个模式形同虚设。
 * 给内部预算加一点余量，让节点内部的计时器先说话，错误信息才指向真正的问题。
 */
function nodeTimeoutBudget(node: WorkflowNode): number | undefined {
  const explicit = Number(node.timeoutMs)
  if (Number.isFinite(explicit) && explicit > 0) return explicit
  const configured = Number(node.config.timeoutMs)
  if (!Number.isFinite(configured) || configured <= 0) return undefined
  return configured + NODE_TIMEOUT_GRACE_MS
}

/**
 * 带超时的执行。
 *
 * 必须在超时之外**清理定时器**：`Promise.race` 不会取消落败的一方，
 * 节点成功后定时器仍会在 timeoutMs 后 reject —— 那不只是一个悬空定时器，
 * 还是一个无人接管的 rejected promise（Node 会报 unhandledRejection，
 * 而 Electron 主进程对此的默认行为是打印警告，长流程里会不断堆积）。
 */
function raceWithTimeout<T>(execution: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`节点执行超时（${timeoutMs}ms）`)), timeoutMs)
  })
  return Promise.race([execution, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

/**
 * 事件里只带输出摘要，避免大对象塞爆 IPC 与数据库。
 *
 * 上限放到 64KB：以前的 2KB 连一张十几行的表都装不下，正常输出也会被砍成
 * `{_truncated, preview}`，前端再 stringify 一次就成了满屏 `\"` 转义。
 * 真超限时 preview 保留前 4000 字符的**原始 JSON 文本**，前端按文本渲染即可。
 */
const SUMMARY_LIMIT = 64 * 1024
const SUMMARY_PREVIEW_CHARS = 4000

function summarize(output: NodeOutput): unknown {
  try {
    const json = JSON.stringify(output)
    if (json.length <= SUMMARY_LIMIT) return output
    return { _truncated: true, bytes: json.length, preview: json.slice(0, SUMMARY_PREVIEW_CHARS) }
  } catch {
    return { _unserializable: true }
  }
}
