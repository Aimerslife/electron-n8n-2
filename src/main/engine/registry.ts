/**
 * 节点执行器注册表 —— 引擎的插件化入口。
 * 新增节点类型只需注册执行器，引擎与状态机无需改动。
 */
import type { NodeRetryPolicy, WorkflowNode } from '@shared/types'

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
  logger: (message: string, payload?: unknown) => void
  signal: AbortSignal
  /** 等待暂停闸门（在节点边界挂起） */
  waitIfPaused: () => Promise<void>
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
   * 当前生效的环境变量（M5 P1）。
   * 执行器里的 `{{env.KEY}}` 就查这张表；编排嵌套时由内层工作流自己的环境填充。
   */
  env: Record<string, string>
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
