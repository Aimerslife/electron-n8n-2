/**
 * M6 编排节点执行器：把「项目画布上的一个工作流引用」落成一次**嵌套的 DAG 执行**。
 *
 * 设计取舍：为什么复用 runGraph，而不是另写一个「项目运行器」？
 *  - 拓扑顺序、重试、超时、暂停/停止、下游 skipped、浏览器会话回收 —— 这些语义在
 *    M4/M5/M8 已经打磨过一遍，而项目编排需要的语义与它们**完全一致**：
 *    一个项目节点，本质上就是一个「更大的节点」。
 *  - 于是编排被简化为「把工作流当作一种节点类型注册进引擎」，M6 不碰引擎主循环一行代码。
 */
import type { NodeExecutor, NodeOutput } from '../registry'
import type { NodeStatus, WorkflowGraph } from '@shared/types'
import { activeEnvVars } from '@shared/env'
import { terminalNodes } from '@shared/port'
import { runGraph } from '../runner'
import { workflowDao } from '../../store/dao/workflow.dao'
import { globalEnvVars } from '../../services/env-vars.service'
import { engineLog } from '../../utils/logger'

/** 测试运行 = 跟随草稿；正式运行 = 锁定发布快照 */
export type ProjectRunMode = 'draft' | 'snapshot'

export interface WorkflowRefConfig {
  workflowId: string
  versionId: string | null
  mode: ProjectRunMode
}

export function readWorkflowRef(node: { config: Record<string, unknown> }): WorkflowRefConfig {
  return {
    workflowId: String(node.config.workflowId ?? ''),
    versionId: typeof node.config.versionId === 'string' ? node.config.versionId : null,
    mode: node.config.mode === 'snapshot' ? 'snapshot' : 'draft'
  }
}

export interface ResolvedLinkedGraph {
  graph: WorkflowGraph
  name: string
  source: ProjectRunMode
  version: number | null
}

/**
 * 解析被引用工作流真正要执行的图。
 * 正式运行必须命中锁定的发布快照 —— 快照失效时**报错而不是静默回退草稿**：
 * 「发布后行为漂移」比「运行失败」难查得多。
 */
export function resolveLinkedGraph(config: WorkflowRefConfig): ResolvedLinkedGraph {
  if (!config.workflowId) throw new Error('编排节点未绑定工作流')

  const workflow = workflowDao.get(config.workflowId)
  if (!workflow) throw new Error('引用的工作流已被删除，请在画布上移除或替换该节点')

  if (config.mode === 'snapshot') {
    if (!config.versionId) {
      throw new Error(`「${workflow.name}」尚未锁定发布快照，请重新发布项目`)
    }
    const version = workflowDao.versions(workflow.id).find((item) => item.id === config.versionId)
    if (!version) throw new Error(`「${workflow.name}」的发布快照已失效，请重新发布项目`)
    return { graph: version.snapshot, name: workflow.name, source: 'snapshot', version: version.version }
  }

  return { graph: workflow.draft, name: workflow.name, source: 'draft', version: null }
}

/** 工作流的产出 = 各出口节点的输出并集（与画布端口推导 `deriveWorkflowPorts` 同一规则） */
function flattenTerminalOutputs(
  graph: WorkflowGraph,
  nodeOutputs: Record<string, NodeOutput>
): NodeOutput {
  const out: NodeOutput = {}
  for (const node of terminalNodes(graph)) {
    for (const [key, value] of Object.entries(nodeOutputs[node.id] ?? {})) {
      if (!(key in out)) out[key] = value
    }
  }
  return out
}

interface LinkedStep {
  key: string
  name: string
  type: string
  status: NodeStatus
  output: NodeOutput | null
}

export const workflowRefExecutor: NodeExecutor = {
  type: 'flow.workflow',

  validate(node) {
    const config = readWorkflowRef(node)
    if (!config.workflowId) return ['编排节点未绑定工作流']
    if (!workflowDao.get(config.workflowId)) return ['引用的工作流已被删除']
    return []
  },

  async run(ctx, node) {
    const config = readWorkflowRef(node)
    const linked = resolveLinkedGraph(config)
    /**
     * 被引用工作流自己的环境变量：`{{env.KEY}}` 在内层按内层的 dev/staging/prod 解析。
     * 即使跑的是发布快照，环境变量也取**当前值** —— 域名/密钥属于部署配置，
     * 发布锁定的应该是「流程长什么样」，而不是把上一次的环境变量一起冻住。
     */
    const linkedWorkflow = workflowDao.get(config.workflowId)
    // 全局变量（设置页）打底，被引用工作流自己的环境变量同名覆盖；
    // 内层不继承外层工作流的环境（与既有语义一致：每层只看「全局 + 自己的」）
    const linkedEnv = { ...globalEnvVars(), ...activeEnvVars(linkedWorkflow?.environment) }

    engineLog.debug('编排节点开始', {
      node: node.name,
      workflowId: config.workflowId,
      source: linked.source,
      version: linked.version
    })

    if (!linked.graph.nodes.length) {
      ctx.logger(`「${linked.name}」是空工作流，本次跳过执行`)
      return { result: null }
    }

    const result = await runGraph({
      runId: ctx.runId,
      workflowId: config.workflowId,
      projectId: ctx.projectId,
      workflowName: linked.name,
      graph: linked.graph,
      workspaceDir: ctx.workspaceDir,
      downloadDir: ctx.downloadDir,
      defaultTimeoutMs: ctx.defaultTimeoutMs,
      // 内层沿用外层的无头设置：编排里不该出现「外层有头、内层无头」的分裂
      headless: ctx.headless,
      // 资源配额属于「整次运行」：内层浏览器也必须受同一个上限约束
      maxBrowsers: ctx.maxBrowsers,
      maxPages: ctx.maxPages,
      // 项目级重试向内层传递：重试的真正粒度是「工作流里的节点」，而不是整个工作流
      defaultRetry: ctx.defaultRetry,
      // 弹窗策略跟着被引用工作流走：同一项目里不同站点的浮层形态完全不同，
      // 用外层项目的一套配置去关内层页面只会误判。每条工作流各开一个浏览器会话，
      // 所以内层换策略不会影响外层已经开着的页面。
      popupPolicy: linkedWorkflow?.popupPolicy,
      env: linkedEnv,
      concurrency: 1,
      // 运行节奏属于「整次运行」：内层图保持同一节流（批次间/循环轮次间缓冲）
      nodeIntervalMs: ctx.nodeIntervalMs,
      loopIntervalMs: ctx.loopIntervalMs,
      // 循环体单次运行：内层图里若有同 key 的循环节点，同样只跑选中项
      loopItem: ctx.loopItem,
      /**
       * 子工作流的「工作流入参」= 全局数据（{{input.*}} 全局可见）：
       *  - 画布顶层节点：它收到的连线数据（完整上游输出优先——外层端口按
       *    sourceHandle 收窄过，而体内 `input.result.order_list` 期望按完整结构取路径）；
       *  - 子图内的嵌套工作流：继承图级 workflowInput（ctx.runInput），不随节点收窄变化。
       */
      workflowInput: ctx.topLevelCanvas
        ? (ctx.inputFallbacks?.input ?? ctx.inputs.input)
        : ctx.runInput,
      // 连同兜底完整输出一起转发：外层 input 被画布连线收窄过（见 RunContext.inputFallbacks）
      initialInputFallback: ctx.inputFallbacks?.input,
      // 循环体内的嵌套工作流：迭代项继续下传，体内脚本的 $item 取到当前项
      iteratedItem: ctx.item,
      // 变量快照：外层设置的变量在子工作流里可见（{{vars.xxx}}）。刻意拷贝而非共享
      // sharedVars —— 会话等引擎旁挂键挂在 vars 对象身份上（runner 会剥 __ 前缀），
      // 子工作流的浏览器会话仍然独立（见 RunGraphOptions.varsSnapshot）。
      varsSnapshot: { ...ctx.vars },
      // 全局变量同一引用穿透子工作流：外层暴露的 $Global 在内层可见，反之亦然
      globals: ctx.globals,
      signal: ctx.signal,
      // 转发外层的暂停闸门：wait 负责节点边界挂起，onPause 让内层可中断节点
      // （等待/提取/导航）也能被立即打断——只传 wait 的话，循环体引用的子工作流
      // 要等当前节点跑完才响应暂停，用户看到的就是「点了暂停还在跑」
      pauseGate: { wait: ctx.waitIfPaused, onPause: ctx.onPauseRequest },
      // 人工介入待办统一挂外层运行：内层 manual.confirm 复用外层的桥
      manualBridge: ctx.manual,
      onEvent: (event) => {
        // 内层步骤以日志形式留痕（日志中心可下钻），画布只按画布节点着色
        if (event.type === 'node:start') {
          ctx.logger(`▸ 步骤「${event.nodeName ?? ''}」开始`)
        } else if (event.type === 'node:success') {
          ctx.logger(`✓ 步骤「${event.nodeName ?? ''}」完成`, { durationMs: event.durationMs })
        } else if (event.type === 'node:failed') {
          ctx.logger(`✗ 步骤「${event.nodeName ?? ''}」失败：${event.message ?? ''}`)
        }
      },
      onNodeLog: (nodeId, nodeName, message, payload) => ctx.logger(`[${nodeName}] ${message}`, payload)
    })

    const steps: LinkedStep[] = linked.graph.nodes.map((inner) => ({
      key: inner.id,
      name: inner.name,
      type: inner.type,
      status: result.nodeStatuses[inner.id] ?? 'pending',
      output: result.nodeOutputs[inner.id] ?? null
    }))

    if (result.status !== 'success') {
      const failed = steps.find((step) => step.status === 'failed') ?? null
      const where = failed ? `步骤「${failed.name}」失败` : '执行未完成'
      const error = new Error(`「${linked.name}」${where}：${result.error?.message ?? '未知错误'}`)
      if (result.error?.stack) error.stack = result.error.stack
      /**
       * 把内层运行的失败截图带上来：外层（编排画布）的失败详情也要能给出当时页面的样子。
       * 内层是在自己的 runVars 里截的图，路径只有它能拿到。
       */
      if (result.error?.screenshotPath) {
        ;(error as Error & { screenshotPath?: string }).screenshotPath = result.error.screenshotPath
      }
      throw error
    }

    const output = flattenTerminalOutputs(linked.graph, result.nodeOutputs)
    if (!Object.keys(output).length) output.result = null
    /**
     * 内层步骤明细：输出面板「各环节数据」与失败详情「上下文快照」的下钻来源。
     * 它不参与端口连线（端口以节点规范的 outputs 为准），只是随输出一起落库的旁挂数据。
     */
    output.__steps = steps
    return output
  }
}
