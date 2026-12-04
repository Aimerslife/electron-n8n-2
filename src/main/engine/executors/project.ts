/**
 * M6 P1：项目嵌套执行器（一个画布节点 = 一个子项目）。
 *
 * 与 `flow.workflow` 同构：子项目先被装配成可执行 DAG，再复用 `runGraph` 跑一遍。
 * 差异只有三点：
 *  - 图来自 `composeProjectGraph(子项目, mode)`，而不是单个工作流的 draft/快照；
 *  - 正式运行要求子项目已发布（子项目自己的画布节点已各自锁定快照）；
 *  - 子项目之间不允许成环：校验层会拦，这里是运行期兜底（避免无限递归把进程打满）。
 */
import type { NodeExecutor, NodeOutput } from '../registry'
import type { NodeStatus, WorkflowGraph } from '@shared/types'
import { terminalNodes } from '@shared/port'
import { runGraph } from '../runner'
import { projectDao } from '../../store/dao/project.dao'
import { composeProjectGraph } from '../../services/project.service'
import { engineLog } from '../../utils/logger'

/**
 * 正在执行的子项目链：同一 runId 内重复进入同一子项目才算环。
 * 键必须带 runId —— 只按 projectId 会让「两次运行同时引用同一个子项目」被误判成循环引用。
 */
const activeProjects = new Set<string>()
const cycleKeyOf = (runId: string, projectId: string): string => `${runId}\u0000${projectId}`

/** 子项目产出 = 各出口画布节点的输出并集（与画布端口推导同一规则） */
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

interface NestedStep {
  key: string
  name: string
  type: string
  status: NodeStatus
  output: NodeOutput | null
}

export const projectRefExecutor: NodeExecutor = {
  type: 'flow.project',

  validate(node) {
    const projectId = String(node.config.projectId ?? '')
    if (!projectId) return ['嵌套节点未绑定子项目']
    if (!projectDao.get(projectId)) return ['引用的子项目已被删除']
    return []
  },

  async run(ctx, node) {
    const projectId = String(node.config.projectId ?? '')
    if (!projectId) throw new Error('嵌套节点未绑定子项目')

    const project = projectDao.get(projectId)
    if (!project) throw new Error('引用的子项目已被删除')

    const mode = node.config.mode === 'snapshot' ? 'snapshot' : 'draft'
    if (mode === 'snapshot' && project.status !== 'published') {
      throw new Error(`子项目「${project.name}」尚未发布：正式运行要求子项目已发布`)
    }
    const cycleKey = cycleKeyOf(ctx.runId, projectId)
    if (activeProjects.has(cycleKey)) {
      throw new Error(`检测到子项目循环引用：「${project.name}」`)
    }

    const graph = composeProjectGraph(project, mode)
    if (!graph.nodes.length) {
      ctx.logger(`子项目「${project.name}」是空画布，本次跳过执行`)
      return { result: null }
    }

    activeProjects.add(cycleKey)
    try {
      engineLog.debug('子项目开始', { project: project.name, mode, nodes: graph.nodes.length })

      const result = await runGraph({
        runId: ctx.runId,
        workflowId: null,
        projectId,
        workflowName: project.name,
        graph,
        workspaceDir: ctx.workspaceDir,
        downloadDir: ctx.downloadDir,
        defaultTimeoutMs: ctx.defaultTimeoutMs,
        headless: ctx.headless,
        maxBrowsers: ctx.maxBrowsers,
        maxPages: ctx.maxPages,
        defaultRetry: ctx.defaultRetry,
        // 子项目自己的弹窗策略优先：它可能引用了另一种站点，关法不一样
        popupPolicy: project.popupPolicy ?? ctx.popupPolicy,
        // 子项目内每个工作流各有自己的环境变量，由 flow.workflow 执行器注入
        env: {},
        concurrency: 1,
        // 运行节奏属于「整次运行」：内层图保持同一节流（批次间/循环轮次间缓冲）
      nodeIntervalMs: ctx.nodeIntervalMs,
      loopIntervalMs: ctx.loopIntervalMs,
      // 循环体单次运行：子项目里的同 key 循环节点也只跑选中项
      loopItem: ctx.loopItem,
      initialInput: ctx.inputs.input,
        /**
         * 子项目的「工作流入参」= 外层喂给它的数据（与 initialInput 同源）。
         * 完整上游输出优先：画布连线按 sourceHandle 收窄端口，而体内写
         * `input.result.order_list` 期望按上游工作流的完整结构取路径；
         * 子图内则继承图级数据（ctx.runInput），不随节点收窄变化。
         */
        workflowInput: ctx.topLevelCanvas
          ? (ctx.inputFallbacks?.input ?? ctx.inputs.input)
          : ctx.runInput,
        // 子项目画布也是「一个画布」：其顶层节点同样按连线数据定义全局数据
        topLevelCanvas: true,
        initialInputFallback: ctx.inputFallbacks?.input,
        // 循环体内的子项目：迭代项继续下传（子项目里的工作流脚本 $item 可见）
        iteratedItem: ctx.item,
        // 全局变量同一引用穿透子项目：同一运行实例内共享 $Global
        globals: ctx.globals,
        signal: ctx.signal,
        // 暂停的唯一入口是整次运行：wait 挂起 + onPause 立即打断一并转发（同 flow.workflow）
        pauseGate: { wait: ctx.waitIfPaused, onPause: ctx.onPauseRequest },
        // 人工介入待办统一挂外层运行：子项目里的 manual.confirm 复用外层的桥
        manualBridge: ctx.manual,
        onEvent: (event) => {
          if (event.type === 'node:start') {
            ctx.logger(`▸ 子项目步骤「${event.nodeName ?? ''}」开始`)
          } else if (event.type === 'node:success') {
            ctx.logger(`✓ 子项目步骤「${event.nodeName ?? ''}」完成`, {
              durationMs: event.durationMs
            })
          } else if (event.type === 'node:failed') {
            ctx.logger(`✗ 子项目步骤「${event.nodeName ?? ''}」失败：${event.message ?? ''}`)
          }
        },
        onNodeLog: (nodeId, nodeName, message, payload) =>
          ctx.logger(`[${nodeName}] ${message}`, payload)
      })

      if (result.status !== 'success') {
        throw new Error(
          `子项目「${project.name}」执行未完成：${result.error?.message ?? '未知错误'}`
        )
      }

      const output = flattenTerminalOutputs(graph, result.nodeOutputs)
      if (!Object.keys(output).length) output.result = null

      // 内层步骤留痕：输出面板可下钻到子项目的每个环节
      const steps: NestedStep[] = graph.nodes.map((inner) => ({
        key: inner.id,
        name: inner.name,
        type: inner.type,
        status: result.nodeStatuses[inner.id] ?? 'pending',
        output: result.nodeOutputs[inner.id] ?? null
      }))
      output.__steps = steps
      return output
    } finally {
      activeProjects.delete(cycleKey)
    }
  }
}
