/**
 * 节点执行器注册表 —— 引擎的插件化入口。
 * 新增节点类型只需注册执行器，引擎与状态机无需改动。
 */
import type { LoopItemSelection, NodeRetryPolicy, PopupPolicy, WorkflowNode } from '@shared/types'

/**
 * 人工介入的用户响应：确认 / 拒绝（note 为面板上填写的备注）。
 */
export interface ManualResponse {
  action: 'confirm' | 'reject'
  note?: string
}

/** 人工介入的提示信息（执行器视角；节点身份由 runner 补齐） */
export interface ManualWaitRequest {
  prompt: string
  requireNote: boolean
  /** 等待上限毫秒；0 = 不限时（到点按「拒绝」结算，由实现方负责） */
  timeoutMs: number
}

/**
 * 人工介入桥：执行器通过它把流程挂起，等运行面板上的用户操作唤醒。
 * 实现方（run.service）负责待办登记、事件广播、超时与运行中止时的结算；
 * 缺省（编辑器「发送测试」等旁路）时 manual.confirm 直接报错，而不是假装挂起。
 */
export interface ManualBridge {
  waitFor: (req: ManualWaitRequest) => Promise<ManualResponse>
}

/** RunGraphOptions 层的底层桥（带完整节点身份，由 runner 转发时补齐） */
export interface ManualBridgeImpl {
  waitFor: (req: ManualWaitRequest & { nodeKey: string; nodeName: string }) => Promise<ManualResponse>
}

/**
 * 引用语义（全工作流统一，v18 起不再按类型分轨）：
 * `input` = 工作流入参（全局，含循环体），`run` = 本节点最近的数据
 * （连线喂进来的上游输出 / 循环体的迭代项）。其余根（entry / out / vars / env）与此无关。
 */
export interface RunContext {
  runId: string
  workflowId: string | null
  projectId: string | null
  /** 全局变量（上游输出、环境变量、凭证引用） */
  vars: Record<string, unknown>
  /** 上游节点的全部输出，按端口 key 取值 */
  inputs: Record<string, unknown>
  /**
   * `inputs` 各端口的「兜底来源」：该端口对应的上游节点**完整输出**。
   *
   * 为什么需要它：项目画布的节点卡只有一个输出锚点，连线必然带上
   * `sourceHandle = 首端口`（如 http.request 的 `status`），于是 `inputs.input`
   * 被收窄成单个字段；但「上游数据」面板拍平并推荐拖拽的是上游**完整输出**
   * （`{{run.body.data}}` 这类路径基于值树，与端口名无关）。
   * 若不做兜底，面板给的表达式在运行时必然取空 —— 界面与引擎语义打架。
   * 保守起见只做「主路径取不到才回退」，不改变任何原本能解析的引用。
   */
  inputFallbacks?: Record<string, unknown>
  /**
   * 本次运行的入参（「外面传进来的数据」）。
   *
   * 它就是模板里的 `{{input.xxx}}`（脚本沙盒里的 `input`），**整条工作流
   * 全局可见，包括循环体**：连线收窄、循环迭代都只影响 `run`，不会改写这份数据。
   * 顶层运行时等于该次运行的输入；嵌套工作流时由调用方（flow.workflow / 项目编排）
   * 逐层转发；循环体子图沿用外层的值（见 RunGraphOptions.workflowInput）。
   */
  runInput?: unknown
  /**
   * 作用域变量环境：**本图内已执行节点的输出合并视图**（`run` 根的数据源之一）。
   *
   * 语义与编程语言的局部变量一致：
   *  - 同一张图（工作流 / 循环体 / 画布）内，节点输出按执行顺序累积；
   *  - 后执行的节点出现同名字段时**覆盖**先前的值（最近写入优先）；
   *  - 循环体是独立作用域：外层 run 不进入体内，体内每轮迭代重新开始；
   *  - `flow.branch` / `flow.loop` 只产出控制信号（true/false、done 汇总），不参与累积。
   *
   * 直接上游输出仍然优先于累积值（见 data-roots.ts 的 runView），
   * 保证 `{{run.x}}` 取「最近一跳」的旧写法不受影响。
   */
  runScope?: Record<string, unknown>
  /**
   * 运行实例级共享全局变量（`$Global.名字` 根的数据源）。
   *
   * 语义：
   *  - HTTP 节点「输出映射暴露」把映射值写进来（同名后写覆盖）；
   *  - 同一次运行内**所有工作流共享同一引用**（项目画布的各工作流节点、
   *    嵌套子工作流、循环体、子项目都透传同一对象）——跨工作流免连线引用；
   *  - 生命周期 = 一次运行：运行结束即丢弃，并发运行各自隔离；
   *  - 模板 `{{ $Global.x }}`、分支/循环表达式 `$Global.x`、脚本沙盒
   *    标识符 `$Global` 都读它（脚本只读快照，写入只经 HTTP 暴露）。
   */
  globals: Record<string, unknown>
  /**
   * 节点间隔（ms）：同层调度批次之间的缓冲时间（0 = 不间隔）。
   * 属于「整次运行」的节奏配置：编排执行器透传给内层 runGraph，
   * 让画布上的工作流节点内部同样保持节流。
   */
  nodeIntervalMs?: number
  /** 循环轮次间隔（ms）：循环体相邻两轮之间的缓冲时间（0 = 不间隔） */
  loopIntervalMs?: number
  /**
   * 循环体「单次运行」：整次运行只对指定循环节点的某一项执行子图。
   * 编排执行器逐层转发，只有 nodeKey 命中的循环节点会收窄迭代范围。
   */
  loopItem?: LoopItemSelection
  /**
   * 当前节点是否在**项目画布顶层图**上执行（画布运行=true；工作流内部、
   * 循环体子图、嵌套子项目=false）。
   *
   * 用途：画布顶层节点的「全局数据」（input）是它自己收到的连线数据（完整上游输出），
   * 而子图内节点的全局数据继承图级 workflowInput（不随迭代/收窄变化）。
   * 见 executors/flow.ts 的 controlRoots 与 executors/workflow.ts 的 workflowInput。
   */
  topLevelCanvas?: boolean
  /**
   * 循环体内的「当前迭代项」（含引擎注入的 `__index`）。
   *
   * 只有循环体子图的节点才有值：模板里没有独立根（首节点用 `run` 就是它），
   * 脚本沙盒里通过 `$item` 访问 —— 循环一次只处理一项，这是那一项的显式出口。
   */
  item?: unknown
  /**
   * 循环轮次（0 基）：脚本里的 `$index`。
   *
   * 为什么不只靠 `$item.__index`：那个字段只对**对象型**迭代项注入，字符串/数字
   * 数组没法加属性 —— 而「当前第几项」与迭代项形态无关，轮次单独给。
   */
  itemIndex?: number
  logger: (message: string, payload?: unknown) => void
  signal: AbortSignal
  /** 等待暂停闸门（在节点边界挂起） */
  waitIfPaused: () => Promise<void>
  /**
   * 订阅「暂停请求」：pause() 被调用的瞬间同步触发回调。
   * 编排执行器（flow.workflow / flow.project）把它转发给内层闸门的 onPause，
   * 让内层的可中断节点（等待/提取/导航）也能被立即打断——只转发 wait 的话，
   * 内层只能等当前节点跑完才挂起，用户看到的就是「点了暂停还在跑」。
   * 外层闸门本身不支持订阅时为 undefined（内层自动降级为节点边界挂起）。
   */
  onPauseRequest?: (listener: () => void) => () => void
  /** 资源/时间限制 */
  defaultTimeoutMs: number
  workspaceDir: string
  downloadDir: string
  /** 正式运行的浏览器是否无头（来自设置项） */
  headless: boolean
  /** 本次运行的浏览器实例上限（项目配额 maxBrowsers） */
  maxBrowsers?: number
  /** 本次运行的页面数上限（项目配额 maxPages 与设置项 maxPagesPerProject 取小） */
  maxPages?: number
  /**
   * 项目级默认重试（M6）：嵌套运行时由 flow.workflow 执行器继续往里转发，
   * 让内层节点也能吃到项目里配置的重试策略。
   */
  defaultRetry?: NodeRetryPolicy
  /**
   * 项目级弹窗策略（是否自动关浮层 / 自定义关闭选择器）。
   *
   * 浏览器会话开出来之后不能改注入的脚本，所以必须在 `acquirePage` 之前
   * 就随上下文传进来；缺省时按「自动关闭、无自定义选择器」处理。
   */
  popupPolicy?: PopupPolicy
  /**
   * 当前生效的环境变量（M5 P1）。
   * 执行器里的 `{{env.KEY}}` 就查这张表；编排嵌套时由内层工作流自己的环境填充。
   */
  env: Record<string, string>
  /**
   * 人工介入桥（manual.confirm 专用）：由运行服务注入，嵌套运行由编排执行器
   * 转发外层桥 —— 待办统一挂在外层运行上，运行面板一处处理。
   */
  manual?: ManualBridge
}

export interface NodeOutput {
  [portKey: string]: unknown
}

export interface NodeExecutor {
  type: string
  /** 入参可用性校验，返回错误信息数组（空数组表示通过） */
  validate?: (node: WorkflowNode) => string[]
  run: (ctx: RunContext, node: WorkflowNode) => Promise<NodeOutput>
}

export class NodeRegistry {
  private readonly executors = new Map<string, NodeExecutor>()

  register(executor: NodeExecutor): this {
    this.executors.set(executor.type, executor)
    return this
  }

  has(type: string): boolean {
    return this.executors.has(type)
  }

  get(type: string): NodeExecutor | undefined {
    return this.executors.get(type)
  }

  require(type: string): NodeExecutor {
    const executor = this.executors.get(type)
    if (!executor) throw new Error(`节点类型未注册执行器：${type}`)
    return executor
  }

  list(): string[] {
    return [...this.executors.keys()]
  }
}

export const registry = new NodeRegistry()

/**
 * 端口类型兼容性检查已迁至 `@shared/port` —— 编排画布的连线交互与引擎/发布校验
 * 必须共用同一套规则，否则会出现「画布允许连、运行跑不通」的错配。
 * 这里保留同名再导出，既有调用点无需改动。
 */
export { isPortCompatible } from '@shared/port'
