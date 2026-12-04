/**
 * 工作流引擎核心：DAG 拓扑执行 + 状态机 + 上下文传播 + 暂停/停止语义。
 *
 * 状态机：pending → running → success | failed | skipped
 * 暂停语义：节点边界挂起（浏览器操作不可中断到半步，需在 UI 侧说明）
 */
import type {
  NodeRetryPolicy,
  LoopItemSelection,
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
import { truncateForLogSafe } from './log-truncate'
import { isCustomNodeType } from '@shared/node-spec'
import { HARD_TIMEOUT_MS } from './html2png-core'
import { SPAWN_BUFFER_MS } from './sandbox'
import { customNodeExecutor } from './executors/custom'
import { pruneGraphToAncestors, resolveStopNodeKey } from './prune'
import type { ResolvedPin } from './pinned'
import { isBranchOutput } from './pinned'
import {
  captureFailureScreenshot,
  captureNodeShot,
  drainPopupsToLogger,
  popupDiagnostics,
  preserveRunBrowser,
  releaseRunBrowser
} from './executors/browser'
import { engineLog } from '../utils/logger'

/**
 * 节流缓冲的可中断睡眠：按 50ms 切片等待，随时响应「停止」。
 * 只用于运行节奏（批次/轮次间隔），不参与超时与重试语义。
 */
async function pacingSleep(ms: number, signal: AbortSignal): Promise<void> {
  let waited = 0
  while (waited < ms && !signal.aborted) {
    const slice = Math.min(50, ms - waited)
    await new Promise<void>((resolve) => setTimeout(resolve, slice))
    waited += slice
  }
}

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
   * 节点间隔（ms）：相邻调度批次之间的缓冲（0 = 不间隔，默认）。
   * 「中间加载」节奏：批次之间稍作停顿，避免一次性全速推进把内存/CPU 打满。
   */
  nodeIntervalMs?: number
  /** 循环轮次间隔（ms）：循环体相邻两轮之间的缓冲（0 = 不间隔，默认） */
  loopIntervalMs?: number
  /**
   * 循环体「单次运行」：只跑指定循环节点的某一项（0 基）。
   * 由测试运行入口传入；逐层透传给嵌套图，只有 nodeKey 命中的循环收窄范围。
   */
  loopItem?: LoopItemSelection
  /**
   * 项目级失败策略（M6 6.2）：
   *  - continue-independent（默认）：失败节点的下游跳过，无依赖分支继续执行——v1.0 固有行为
   *  - fail-fast：失败即停，立即取消调度循环，尚未开始的节点保持 skipped，运行记为 failed
   */
  failurePolicy?: 'continue-independent' | 'fail-fast'
  /**
   * 首节点（无入边）收到的数据，也就是本节点的「最近数据」（`run`）。
   * 循环体子图里由 iterateLoop 换成当前迭代项。
   */
  initialInput?: unknown
  /**
   * `initialInput` 被收窄时的兜底来源（上游完整输出）。
   * 两条链路会用到：独立编辑器「发送」测试（把画布上游输出喂给单节点图），
   * 以及编排节点嵌套运行（把外层 input 转发给内层首节点）。
   */
  initialInputFallback?: unknown
  /**
   * 工作流入参（`{{input.xxx}}` / 脚本里的 `input`）：整条工作流全局可见，含循环体。
   * 由调用方显式转发时优先（嵌套工作流 = 外层喂进来的数据）；未传则回退
   * `initialInput`（顶层运行，入参即工作流入参）。循环体子图**必须**沿用外层的值，
   * 否则 `input` 会被迭代项顶掉。
   */
  workflowInput?: unknown
  /**
   * 本次 runGraph 是否是**项目画布顶层图**（画布运行=true）。
   * 顶层画布节点的「全局数据」= 它自己收到的连线数据（完整上游输出），
   * 控制节点 / 嵌套工作流节点据此把 input 根指向连线数据（见 RunContext.topLevelCanvas）。
   */
  topLevelCanvas?: boolean
  /**
   * 「执行到此为止」的原始目标（用户点「执行到此」的那个节点）。
   *
   * 顶层图由 run.service 先裁剪一次；目标落在循环体内部时，顶层裁剪只能退到
   * 所属循环节点（见 prune.resolveStopNodeKey），循环执行器要据此再裁一层子图 ——
   * 否则「执行到此」把体内目标后面的节点也跑了（用户可见的错误行为）。
   */
  stopAtNodeKey?: string
  /**
   * 钉住输出（方案 A「节点钉住输出」）：这些节点跳过真实执行，直接以历史运行的
   * 输出喂下游（等价一次「虚拟执行成功」）。由 run.service 在开跑前把渲染层的
   * 钉住引用解析成实际数据（见 engine/pinned），只有项目测试运行会传入。
   * 只服务钉住节点的上游链会被整段剪掉（skipped），这就是「钉住下游、冻住上游」。
   */
  pinnedOutputs?: Record<string, ResolvedPin>
  /**
   * 作用域变量（run）的初始值：循环体子图传当前迭代项 —— 体内 run 从它开始累积，
   * 外层 run 不进入体内；每轮迭代重新开始（新的子图 runGraph = 新的作用域）。
   */
  runSeed?: unknown
  /**
   * 循环体内的当前迭代项（脚本 `$item`）：只有 iterateLoop 传给循环体子图。
   * 与 initialInput 分开传，是因为非首节点的 initialInput 是上游输出、拿不到迭代项。
   */
  iteratedItem?: unknown
  /** 循环轮次（0 基，脚本 `$index`）：标量数组也能取到「当前第几项」 */
  iteratedIndex?: number
  /**
   * 复用外层运行变量。
   * 循环体子图必须复用它：内嵌浏览器会话就挂在 vars 上，每次迭代重开浏览器既慢又丢登录态。
   */
  sharedVars?: Record<string, unknown>
  /**
   * 运行实例级共享全局变量（`$Global.名字`）：HTTP 输出映射「暴露」写入，
   * 同一次运行的所有子图（嵌套工作流 / 循环体 / 子项目）必须透传**同一引用**，
   * 保证上游工作流暴露的变量在下游工作流可见。未传时以空对象作为实例起点。
   */
  globals?: Record<string, unknown>
  /**
   * 父图变量快照（子工作流只读带入，不回写）。
   *
   * 为什么拷贝而不是复用 sharedVars：浏览器会话挂在 vars 对象身份上
   * （SESSION_VAR、互斥锁都以 runVars 为键），共享引用会连带改会话生命周期；
   * 子工作流要的只是「看到前面设置的变量」。varsSnapshot 优先级低于 sharedVars。
   */
  varsSnapshot?: Record<string, unknown>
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
const PAUSE_INTERRUPTIBLE = new Set(['browser.wait', 'browser.extract', 'browser.goto', 'browser.check', 'browser.exists'])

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
  /**
   * 运行级共享变量：跨节点复用（例如整条流程共用一个内嵌浏览器会话）。
   * varsSnapshot 是拷贝进来的父图变量（子工作流只读带入，见 RunGraphOptions）：
   * 剥掉 __ 前缀的引擎旁挂键（浏览器会话等），不改变子工作流自己的会话语义。
   */
  const runVars: Record<string, unknown> =
    options.sharedVars ??
    (options.varsSnapshot
      ? Object.fromEntries(
          Object.entries(options.varsSnapshot).filter(([key]) => !key.startsWith('__'))
        )
      : {})
  /** 分支类节点执行后声明「本次命中了哪些输出端口」，用于剪掉未命中的分支 */
  const activePortsByNode = new Map<string, string[]>()
  /**
   * 分支节点的「数据直通」：条件分支只负责判断，上游数据要原样流向下游。
   * 分支执行器把收到的完整上游旁挂在 __upstream，这里摘下暂存，
   * 下游端口的完整输出兜底（inputFallbacks）用它替代分支自己的输出 ——
   * 否则会被出口键包一层（{true: …}），下游 input.* 引用全部取空。
   */
  const passthroughByNode = new Map<string, unknown>()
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

  // id → node 索引：调度全程按 id 找节点（runOne、剪枝上报、循环出口判定），
  // 线性 find 在大图上是每批次 O(N)，一次建表全程 O(1)
  const nodeById = new Map<string, WorkflowNode>(nodes.map((n) => [n.id, n]))

  /**
   * 循环体「末端回接边」（循环体末节点 → 循环节点）只是结构占位：
   * 子图不含它（bodyEdges 只留体内边），它也不该给 loop 计入度、
   * 更不该把子图输出回喂给 loop —— 否则 loop 永远等一个不会来的输入，
   * Kahn 调度一个 ready 都凑不出来，整张图静默卡死、全部节点被兜底跳过。
   * 语义与分支剪枝的「死边」一致：放行入度、不传数据（deadEdges）。
   */
  for (const edge of edges) {
    const isLoopTarget = nodeById.get(edge.target)?.type === 'flow.loop'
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

  /**
   * 作用域变量环境（`run` 的累积视图）：本图内已执行节点的输出按顺序合并，
   * 同名后写覆盖。循环体子图从迭代项开始（runSeed），与外层隔离。
   */
  const runScope: Record<string, unknown> =
    options.runSeed && typeof options.runSeed === 'object' && !Array.isArray(options.runSeed)
      ? { ...(options.runSeed as Record<string, unknown>) }
      : {}

  // 运行实例级共享全局变量（$Global 根）：本图所有节点共用同一对象；
  // 外层传入时原样引用（嵌套/循环体透传同一实例），未传则自建（顶层运行=实例起点）
  const globals: Record<string, unknown> = options.globals ?? {}

  const remaining = new Map<string, number>()
  nodes.forEach((node) => remaining.set(node.id, indegree.get(node.id) ?? 0))

  const runOne = async (nodeId: string): Promise<void> => {
    const node = nodeById.get(nodeId)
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
      // 未指定源端口时传递上游完整输出，支持 {{run.body.data}} 这类引用；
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
      // 收窄会让「上游数据」面板给出的 {{run.body.data}} 取空。
      // 分支节点（只判断不加工）的完整输出 = 它收到的上游数据（数据直通），
      // 下游拿到的兜底与「绕过分支直连」完全一致。
      inputFallbacks[inKey] = passthroughByNode.has(edge.source)
        ? passthroughByNode.get(edge.source)
        : upstream
    }

    emit({
      type: 'node:start',
      nodeKey: node.id,
      nodeName: node.name,
      status: 'running',
      // 叶子截断而非整体 summarize：保住字段结构，「本节点收取」面板的拖引用
      // 依赖 flattenFields 拍平的路径；上游大输出直接裸存是 payload_json 膨胀的主因。
      // 不打码：这份 inputs 快照是用户拖引用、写脚本的依据（token 等短值原样保留，
      // 打码会让用户照着假值写脚本）—— 凭据明文本就存在本地库，非日志新增暴露面。
      payload: { inputs: truncateForLogSafe(inputs) }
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
      // 工作流入参：`{{input.xxx}}` 全局可见（循环体沿用外层，见 RunGraphOptions.workflowInput）
      runInput: options.workflowInput ?? options.initialInput,
      // 顶层画布标记：控制节点 / 嵌套节点据此决定「全局数据」取连线数据还是图级入参
      topLevelCanvas: options.topLevelCanvas === true,
      // 作用域变量快照：本图内此前已执行节点的输出（run 的局部变量语义）
      runScope: { ...runScope },
      // 运行实例级共享全局变量（$Global 根）：图级单例对象，节点间/子图间共享
      globals,
      // 运行节奏属于「整次运行」：编排执行器据此透传，内层图保持同一节流
      nodeIntervalMs: options.nodeIntervalMs,
      loopIntervalMs: options.loopIntervalMs,
      // 循环体单次运行：编排执行器据此透传给内层图，按 nodeKey 命中指定循环节点
      loopItem: options.loopItem,
      // 循环体迭代项：脚本 `$item`（体外为 undefined → 沙盒里是 null）
      item: options.iteratedItem,
      itemIndex: options.iteratedIndex,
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
          const target = nodeById.get(leaked[0].target)
          throw new Error(
            `循环体末端连到了外部节点「${target?.name ?? leaked[0].target}」：请改为从「完成」出口连接`
          )
        }
      }

      if (!items.length) return empty

      const rawBodyNodes = hasCfgBody ? cfgNodes : nodes.filter((n) => body.has(n.id))
      const rawBodyEdges = hasCfgBody
        ? (cfgBody.edges ?? [])
        : edges.filter((e) => body.has(e.source) && body.has(e.target))

      /**
       * 「执行到此为止」的目标在循环体内部时，体内子图也要裁到「目标 + 其上游」。
       *
       * 顶层图那次裁剪（run.service → pruneGraphToAncestors）对体内节点只能退到
       * 所属循环节点（体内节点不在顶层图里），循环体于是会整体执行 —— 表现为
       * 「点了执行到此，目标节点后面的体内节点还继续跑」。
       *
       * 嵌套循环各自裁自己的子图：这一层只处理直接包含目标的子图，原目标继续
       * 透传给子图，由内层循环再解析（resolveStopNodeKey 会把更深的目标归到内层循环）。
       */
      const bodyById = new Map<string, WorkflowNode>(rawBodyNodes.map((n) => [n.id, n]))
      const bodyGraph: WorkflowGraph = (() => {
        const full = { nodes: rawBodyNodes, edges: rawBodyEdges } as WorkflowGraph
        if (!options.stopAtNodeKey) return full
        // 项目画布的体内节点用复合键 `循环key//内部key`：先剥掉本循环的前缀，
        // 剩余部分继续下传（嵌套时内层再剥），才能落到体内图真实的节点 id 上。
        const prefix = `${node.id}//`
        const stopKey = options.stopAtNodeKey.startsWith(prefix)
          ? options.stopAtNodeKey.slice(prefix.length)
          : options.stopAtNodeKey
        const resolved = resolveStopNodeKey(full, stopKey)
        // 目标不在本层（可能在更外层或无关分支）：本层不做裁剪
        if (!bodyById.has(resolved)) return full
        return pruneGraphToAncestors(full, stopKey)
      })()
      /**
       * 「执行到此」目标命中本层循环（体内节点，或目标就是循环节点本身）——
       * 轮次只跑第一项：调试语义是「看一轮的执行效果」，跑完全部 items 等于把
       * 调试目标淹没在循环里；显式「只跑选中项」（loopItem）的轮次选择优先级更高，
       * 见 startIndex/endIndex。
       */
      const stopTargetsThisLoop = (() => {
        if (!options.stopAtNodeKey) return false
        const prefix = `${node.id}//`
        const stopKey = options.stopAtNodeKey.startsWith(prefix)
          ? options.stopAtNodeKey.slice(prefix.length)
          : options.stopAtNodeKey
        // 目标就是循环节点本身：体内子图裁不裁无所谓（bodyGraph 已是目标上游闭包），
        // 轮次收敛为第一项是本层的职责
        if (stopKey === node.id) return true
        const resolved = resolveStopNodeKey({ nodes: rawBodyNodes, edges: rawBodyEdges }, stopKey)
        return bodyById.has(resolved)
      })()
      /** 下传给子图的原目标：剥掉本层前缀后的剩余部分（嵌套循环继续解析） */
      const childStopKey = options.stopAtNodeKey
        ? options.stopAtNodeKey.startsWith(`${node.id}//`)
          ? options.stopAtNodeKey.slice(node.id.length + 2)
          : options.stopAtNodeKey
        : undefined
      const bodyNodes = bodyGraph.nodes
      const bodyEdges = bodyGraph.edges
      const bodySourceIds = new Set(bodyEdges.map((e) => e.source))
      const terminalIds = bodyNodes.filter((n) => !bodySourceIds.has(n.id)).map((n) => n.id)
      const continueOnError = node.config.continueOnError === true
      const results: Array<{ index: number; ok: boolean; output?: unknown; error?: string }> = []
      // 循环输出会随运行记录落库：100 轮 × 1MB 表格就是 100MB 常驻。
      // 正常结果原样保留；只在总量超预算时把后续轮次压成摘要，保证 done.items 可追溯但不撑爆内存。
      const LOOP_ITEMS_BUDGET = 2 * 1024 * 1024
      let loopItemsBytes = 0
      let last: RunGraphResult | null = null

      const loopGapMs = Math.max(0, options.loopIntervalMs ?? 0)
      /**
       * 循环体「单次运行」：只跑指定循环节点的一项（0 基索引）。
       * 保留原索引而不是把数组切片 —— 选中第 N 项调试时，$item.__index / $index
       * 必须与预览序号一致，否则脚本与定位节点看到的轮次会错位。
       * 索引越界夹到末项；其它循环节点（含嵌套）不受影响。
       */
      const requested = options.loopItem?.index
      const singleIndex =
        options.loopItem?.nodeKey === node.id &&
        items.length > 0 &&
        typeof requested === 'number' &&
        Number.isFinite(requested)
          ? Math.max(0, Math.min(items.length - 1, Math.floor(requested)))
          : null
      // 「执行到此」命中本循环体：只跑第一项（显式 loopItem 优先，见上方 singleIndex）
      const stopOnly = stopTargetsThisLoop && singleIndex === null
      const startIndex = singleIndex ?? 0
      const endIndex = singleIndex !== null ? singleIndex + 1 : stopOnly ? 1 : items.length
      for (let index = startIndex; index < endIndex; index += 1) {
        if (signal.aborted) break
        await pauseGate.wait()

        // 循环轮次间隔：相邻两轮之间留缓冲，削平长循环的资源峰值（点停止立即中断）
        if (index > startIndex && loopGapMs > 0 && !signal.aborted) {
          await pacingSleep(loopGapMs, signal)
        }

        // 对象型迭代项注入 __index（双下划线 = 引擎旁挂约定，编辑器预览会剥除）：
        // 循环体内 browser 节点可用 {{run.__index}} 做按序定位（左右两块的行号联动），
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
          graph: bodyGraph,
          // 「执行到此」的目标继续下传（已剥掉本层前缀）：嵌套循环据此裁各自的子图
          stopAtNodeKey: childStopKey,
          workspaceDir: options.workspaceDir,
          downloadDir: options.downloadDir,
          defaultTimeoutMs: options.defaultTimeoutMs,
          headless: options.headless,
          maxBrowsers: options.maxBrowsers,
          maxPages: options.maxPages,
          // 循环体子图沿用同一套默认重试，否则「项目级重试」在循环里会静默失效
          defaultRetry: options.defaultRetry,
          /**
           * 工作流入参透传：循环体里 `{{input.*}}` 仍是外围那份数据，不被迭代项顶掉。
           * 顶层画布上循环节点的「外围那份数据」就是它收到的连线数据（完整上游输出）；
           * 工作流内部的循环沿用图级 workflowInput。
           */
          workflowInput: ctx.topLevelCanvas
            ? (ctx.inputFallbacks?.input ?? ctx.inputs.input ?? ctx.runInput)
            : ctx.runInput,
          // 迭代项单独给：非首节点拿不到 initialInput，脚本 $item 靠它
          iteratedItem: item,
          // 轮次单独给：$item.__index 只对对象项注入，标量数组靠 $index
          iteratedIndex: index,
          // 作用域变量从迭代项开始：体内 run 局部共享，且每轮重置、看不到外层
          runSeed: item,
          // 弹窗策略同理：浏览器会话一旦按默认策略开出来，循环体里就没法再改
          popupPolicy: options.popupPolicy,
          env: options.env,
          concurrency: 1,
          // 循环体子图沿用同一套运行节奏：体内批次间/嵌套轮次间都保持节流
          nodeIntervalMs: options.nodeIntervalMs,
          loopIntervalMs: options.loopIntervalMs,
          // 单次运行选择按 nodeKey 命中：嵌套循环各裁各的，不误伤其它循环
          loopItem: options.loopItem,
          initialInput: item,
          initialInputFallback: item,
          signal,
          pauseGate,
          sharedVars: runVars,
          keepBrowserSession: true,
          // 全局变量同一引用穿透循环体：体内暴露的变量外层立即可见（同一运行实例）
          globals,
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
        // 单轮先过 summarize（>64KB 压成简短预览），再累计总量；超预算的后续轮次只留索引与提示
        const output = terminal ? summarize(terminal) : null
        let kept = output
        try {
          const bytes = JSON.stringify(output).length
          if (loopItemsBytes + bytes > LOOP_ITEMS_BUDGET) {
            kept = { _truncated: true, reason: '循环输出总量超过 2MB，本轮明细已省略', bytes }
          } else {
            loopItemsBytes += bytes
          }
        } catch {
          // 无法序列化的值不该让循环失败，交给 summarize 的兜底形态
        }
        results.push({ index, ok: true, output: kept })
        ctx.logger(`第 ${index + 1}/${items.length} 项完成`)
      }

      // 循环体节点对外只呈现最后一次迭代的状态：它确实跑过一次，不该显示成「跳过」
      if (last) {
        for (const id of bodyNodes.map((n) => n.id)) {
          const status = last.nodeStatuses[id]
          if (status) nodeStatuses[id] = status
          /**
           * 内部节点输出用「循环节点//内部节点」复合键留痕（取最后一轮）：
           * 编辑器要靠它展示「前面节点的数据」，并解析循环体内节点里
           * {{run.x}} / 输入面板的预览（见 renderer lib/upstream-refs）。
           * 不加前缀的话这些数据根本不会进运行记录，循环体内永远只能看到循环入口的数据。
           */
          const output = last.nodeOutputs[id]
          if (output !== undefined) nodeOutputs[`${node.id}//${id}`] = output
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
                  ? raceWithTimeout(executor.run(ctx, node), Number(timeoutMs), nodeAbort ?? undefined)
                  : executor.run(ctx, node)
              )
            : timeoutMs && Number(timeoutMs) > 0
              ? raceWithTimeout(executor.run(ctx, node), Number(timeoutMs), nodeAbort)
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
        // `__upstream` 同理：分支的「数据直通」由引擎接管，不留在输出里
        takePassthrough(result, node.id, passthroughByNode)
        nodeOutputs[node.id] = result
        // 作用域变量：成功节点的输出合并进 run（同名后写覆盖，像局部变量重新赋值）。
        // 分支 / 循环只产出控制信号（true/false、done 汇总），不参与变量累积。
        //
        // 合并粒度：端口键 + 对象端口值的字段铺平。
        // script 节点输出是 `{ result: 脚本返回值 }`、http 节点是 `{ status, body }` ——
        // 只按顶层键合并的话，脚本 `return { a: 1 }` 在 run 里就是 `run.result.a`，
        // 与「像局部变量一样直接 run.a」的直觉不符；铺平后 `run.a` 直接可用，
        // 同时保留 `run.result`（端口键）不破坏按端口引用的写法。
        if (
          result &&
          typeof result === 'object' &&
          !Array.isArray(result) &&
          node.type !== 'flow.branch' &&
          node.type !== 'flow.loop'
        ) {
          for (const [key, value] of Object.entries(result as Record<string, unknown>)) {
            if (key.startsWith('__')) continue
            runScope[key] = value
            if (value && typeof value === 'object' && !Array.isArray(value)) {
              for (const [field, fieldValue] of Object.entries(value as Record<string, unknown>)) {
                if (!field.startsWith('__')) runScope[field] = fieldValue
              }
            }
          }
        }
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
        // 浏览器节点结束后消费「本节点期间被自动关闭的浮层」：
        // 只在节点开始前消费会漏掉最后一个节点（例如等待期间弹窗被关掉）的记录
        if (node.type.startsWith('browser.')) {
          await drainPopupsToLogger(runVars, (message, detail) =>
            options.onNodeLog(node.id, node.name, message, detail)
          )
        }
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
        /**
         * 浏览器节点失败时补一条浮层线索：守卫只关「有明确关闭语义」的浮层，
         * 业务弹窗（确定 / 同意 / 带输入框）会被刻意跳过 —— 报错里只有
         * 「元素不可见 / 超时」，看不出是被弹窗挡住的。把仍在页面上的浮层
         * （class + 文案）写进错误消息，用户才知道该把哪个弹窗加进自定义选择器。
         */
        let message = lastError.message
        if (node.type.startsWith('browser.')) {
          // 先把本节点期间已被自动关闭的浮层记进日志，再诊断「仍挡路的」
          await drainPopupsToLogger(runVars, (text, detail) =>
            options.onNodeLog(node.id, node.name, text, detail)
          )
          const hint = await popupDiagnostics(runVars)
          if (hint) message += `\n可能遮挡流程的浮层：${hint}`
        }
        firstError = {
          message,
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

  /**
   * ── 钉住输出预置 · 剪枝（方案 A「节点钉住输出」）──────────────────────
   * 钉住节点跳过真实执行（下方预置块），它们不消费任何真实上游数据。
   * 于是一个非钉住节点若所有下游路径都汇进钉住节点（没有任何路径能到达
   * 非钉住节点），它的产出无人消费 —— 整段标记 skipped：
   * 这正是「钉住下游、冻住上游」的调度含义（n8n 同款心智）。
   * 必须在 ready 初始化之前落状态，否则被剪的入度为 0 节点会混进首批队列。
   */
  const pinnedMap = options.pinnedOutputs
  const pinnedIds = new Set<string>()
  if (pinnedMap) for (const node of nodes) if (pinnedMap[node.id]) pinnedIds.add(node.id)
  const prunedIds: string[] = []
  if (pinnedIds.size) {
    const pinOutgoing = new Map<string, string[]>()
    for (const edge of edges) {
      const list = pinOutgoing.get(edge.source)
      if (list) list.push(edge.target)
      else pinOutgoing.set(edge.source, [edge.target])
    }
    /** 从 start（不含）出发的下游是否触及钉住节点（触不到钉住节点的产出没人等） */
    const touchesPinned = (start: string): boolean => {
      const visited = new Set<string>([start])
      const queue = [...(pinOutgoing.get(start) ?? [])]
      while (queue.length) {
        const id = queue.shift()!
        if (visited.has(id)) continue
        visited.add(id)
        if (pinnedIds.has(id)) return true
        for (const next of pinOutgoing.get(id) ?? []) queue.push(next)
      }
      return false
    }
    /**
     * 剪枝不动点：非钉住节点 X 被剪 ⇔ X 的下游能汇进钉住节点，
     * 且 X 的全部出边都指向「钉住节点或已被剪的节点」（没有任何活消费者）。
     * 剪一个节点会让它上游的「活消费者」判断跟着变，所以迭代到收敛 ——
     * 例：A→B→C(钉住)，剪 C 后 B 无活下游也随之剪掉，再轮到 A。
     * 画布顶层图已验证无环，迭代必然收敛；规模小（画布节点数），开销可忽略。
     */
    const prunedSet = new Set<string>()
    let changed = true
    while (changed) {
      changed = false
      for (const node of nodes) {
        if (pinnedIds.has(node.id) || prunedSet.has(node.id)) continue
        if (!touchesPinned(node.id)) continue
        const hasLiveConsumer = (pinOutgoing.get(node.id) ?? []).some(
          (target) => !pinnedIds.has(target) && !prunedSet.has(target)
        )
        if (!hasLiveConsumer) {
          prunedSet.add(node.id)
          prunedIds.push(node.id)
          nodeStatuses[node.id] = 'skipped'
          emit({
            type: 'node:failed',
            nodeKey: node.id,
            nodeName: node.name,
            status: 'skipped',
            message: '下游输出已钉住，该节点无需真实执行'
          })
          options.onNodeLog(node.id, node.name, '下游输出已钉住，该节点被跳过')
          changed = true
        }
      }
    }
  }

  // Kahn 拓扑推进：入度为 0 的节点按并发上限批量执行
  // （已剪枝的钉住上游此刻已是 skipped，不进首批队列）
  const concurrency = Math.max(1, options.concurrency ?? 1)
  // 运行节奏：批次之间的缓冲（0 = 不间隔，行为与旧版一致）
  const nodeGapMs = Math.max(0, options.nodeIntervalMs ?? 0)
  const ready = nodes
    .filter(
      (node) =>
        (remaining.get(node.id) ?? 0) === 0 &&
        nodeStatuses[node.id] === 'pending' &&
        // 钉住节点不进真实调度（入度 0 的钉住节点若入队会被真实执行，与虚拟执行双重推进下游）
        !pinnedIds.has(node.id)
    )
    .map((n) => n.id)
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

  /**
   * ── 钉住输出预置 · 虚拟执行成功 ─────────────────────────────────────
   * 钉住节点不进调度队列：直接写入历史输出、合并作用域变量、落成功态，
   * 再放行它的全部出边 —— 下游按普通调度拿到钉住数据，
   * 与真实执行的差异只剩 durationMs=0 和事件 message 的来源标注。
   */
  if (pinnedIds.size) {
    for (const id of prunedIds) skipped.add(id)
    for (const node of nodes) {
      const pin = pinnedMap?.[node.id]
      if (!pin) continue
      const output = pin.output as NodeOutput
      nodeOutputs[node.id] = output
      // 分支形态钉住：补挂直通上游，下游 inputFallbacks 不被 {true:…} 包装截留
      // （真实执行时 branchExecutor 输出旁挂 __upstream 由 takePassthrough 摘走，虚拟执行无此环节）
      if (isBranchOutput(output) && pin.upstream !== undefined) {
        passthroughByNode.set(node.id, pin.upstream)
      }
      emit({
        type: 'node:start',
        nodeKey: node.id,
        nodeName: node.name,
        status: 'running',
        payload: { inputs: {} },
        message: '已钉住：跳过真实执行'
      })
      // 作用域合并与真实成功同一套规则：分支 / 循环只产控制信号，不参与变量累积
      if (
        output &&
        typeof output === 'object' &&
        !Array.isArray(output) &&
        node.type !== 'flow.branch' &&
        node.type !== 'flow.loop'
      ) {
        for (const [key, value] of Object.entries(output as Record<string, unknown>)) {
          if (key.startsWith('__')) continue
          runScope[key] = value
          if (value && typeof value === 'object' && !Array.isArray(value)) {
            for (const [field, fieldValue] of Object.entries(value as Record<string, unknown>)) {
              if (!field.startsWith('__')) runScope[field] = fieldValue
            }
          }
        }
      }
      nodeStatuses[node.id] = 'success'
      emit({
        type: 'node:success',
        nodeKey: node.id,
        nodeName: node.name,
        status: 'success',
        durationMs: 0,
        payload: summarize(output),
        message: `钉住数据来自 ${pin.runId}${pin.pinnedAt ? ` @ ${pin.pinnedAt}` : ''}`
      })
      options.onNodeLog(node.id, node.name, `已钉住：跳过真实执行，使用 ${pin.runId} 的历史输出喂下游`)
      for (const edge of edges) if (edge.source === node.id) advance(edge)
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
            const target = nodeById.get(descendant)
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
      if (nodeById.get(nodeId)?.type === 'flow.loop') {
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
        const target = nodeById.get(id)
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

    /**
     * 运行节奏节流（批次之间）：上一批处理完、下一批启动前留缓冲，
     * 形成「中间加载」的渐进推进——首批发跑、后续批缓行，削平内存/CPU 峰值。
     * 还有下一批才睡（最后一轮不白等）；睡眠按切片轮询 signal，点停止立即中断。
     */
    if (nodeGapMs > 0 && ready.length > 0 && !signal.aborted) {
      await pacingSleep(nodeGapMs, signal)
    }
  }

  /**
   * 收尾闸门：暂停作用于**整次运行**，不只是「下一个节点开始前」。
   * 编辑器「执行到此」的测试运行只有目标节点及其上游，最后一个节点跑完就直接落终态，
   * 旧实现只在新节点开始前等闸门 —— 没有下一个节点边界时，暂停请求永远等不到生效点，
   * 界面上就是「点了暂停没反应，跑完直接成功」。
   * 这里在落终态前再过一次闸门：暂停时冻结在收尾处（run:end 不发出、浏览器会话不回收），
   * resume 后才继续落库；stop() 会先 resume 再 abort，不会卡住收尾。
   */
  await pauseGate.wait()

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

/**
 * 摘走分支执行器旁挂的 `__upstream`（分支收到的完整上游），暂存到 passthroughByNode。
 * 与 `__active` 同一套机制：引擎旁挂键不能顺着连线流进下游数据/输出面板。
 */
function takePassthrough(
  output: NodeOutput,
  nodeId: string,
  passthroughByNode: Map<string, unknown>
): void {
  // 执行器可能返回原始值（如布尔信号），in 操作符对非对象会抛错
  if (!output || typeof output !== 'object' || !('__upstream' in output)) return
  const value = output.__upstream
  delete output.__upstream
  passthroughByNode.set(nodeId, value ?? null)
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
/**
 * 节点内部预算之外的兜底余量。
 *
 * 必须大于沙盒子进程的启动缓冲（SPAWN_BUFFER_MS = 2000）：沙盒总闸 =
 * config.timeoutMs + 2000，若这里的余量更小，runner 的 race 会先判死，
 * 用户看到的是干巴巴的「节点执行超时」，而不是沙盒给出的
 * 「脚本执行超过 Nms 被中止」—— 后者才指向真正可调的配置项。
 */
const NODE_TIMEOUT_GRACE_MS = 3000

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
  // 沙盒脚本节点（script.js / 自定义节点）的脚本可以 await html2png()：渲染期间
  // 沙盒总闸放宽到 HARD_TIMEOUT_MS + SPAWN_BUFFER_MS（见 sandbox.handleCall），
  // 外层 race 必须不早于这个上限 —— 否则大图还没渲染完就被判「节点执行超时」，
  // 沙盒给出的具体错误（渲染超时 / 脚本超时）永远冒不出来。
  const ceiling = isSandboxScriptNode(node.type)
    ? configured + HARD_TIMEOUT_MS + SPAWN_BUFFER_MS
    : configured
  return ceiling + NODE_TIMEOUT_GRACE_MS
}

/** 脚本在带 downloadDir 的沙盒里执行（可 await html2png）的节点类型 */
function isSandboxScriptNode(type: string): boolean {
  return type === 'script.js' || isCustomNodeType(type)
}

/**
 * 带超时的执行。
 *
 * 必须在超时之外**清理定时器**：`Promise.race` 不会取消落败的一方，
 * 节点成功后定时器仍会在 timeoutMs 后 reject —— 那不只是一个悬空定时器，
 * 还是一个无人接管的 rejected promise（Node 会报 unhandledRejection，
 * 而 Electron 主进程对此的默认行为是打印警告，长流程里会不断堆积）。
 */
function raceWithTimeout<T>(
  execution: Promise<T>,
  timeoutMs: number,
  abort?: AbortController
): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // 只 reject race 不够：落败的执行器可能还在等浏览器窗口 / 网络 / 沙箱，
      // 超时后不掐断信号就会留下离屏窗口到它自己的 90s 硬超时才销毁，连续超时会堆积。
      abort?.abort(new Error(`节点执行超时（${timeoutMs}ms）`))
      reject(new Error(`节点执行超时（${timeoutMs}ms）`))
    }, timeoutMs)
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
