/**
 * 节点执行器注册表 —— 引擎的插件化入口。
 * 新增节点类型只需注册执行器，引擎与状态机无需改动。
 */
import type { NodeRetryPolicy, PopupPolicy, WorkflowNode } from '@shared/types'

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
   * （`{{input.body.data}}` 这类路径基于值树，与端口名无关）。
   * 若不做兜底，面板给的表达式在运行时必然取空 —— 界面与引擎语义打架。
   * 保守起见只做「主路径取不到才回退」，不改变任何原本能解析的引用。
   */
  inputFallbacks?: Record<string, unknown>
  /**
   * 本次运行的输入（工作流首节点收到的那份数据）。
   *
   * 为什么需要它：数据沿链路只能「一跳」存活 —— 动作类节点（打开页面 / 点击）
   * 只输出自己的结果，`browser.goto` 之后下游就再也看不到订单号这类字段了。
   * 这里让 `{{input.xxx}}` 在整条工作流内都能解析到本次运行的输入，
   * 而不是逼用户把同一份数据用假节点逐跳搬运。
   * 优先级最低：节点自己的输入端口与上游完整输出都优先。
   */
  runInput?: unknown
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
