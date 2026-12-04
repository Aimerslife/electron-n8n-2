import { CH } from '@shared/channels'
import {
  zAiAskContext,
  zAiDataAgent,
  zAiDiagnose,
  zAiEnhancePrompt,
  zAiGenerateWorkflow,
  zAiModifyCanvas,
  zAiRepair,
  zAiStopChat,
  zAiSummarizeHistory,
  zAiTestConnection
} from '@shared/schemas'
import { testAiConnection } from '../services/ai.service'
import {
  answerContextQuestion,
  diagnoseRun,
  enhancePrompt,
  generateWorkflowFromChat,
  modifyProjectCanvas,
  repairWorkflow,
  stopChatGeneration,
  summarizeHistory
} from '../services/ai-workflow.service'
import { runDataAgent, stopDataAgent } from '../services/data-agent.service'
import { handle } from './handle'

/** AI 工作流助手 IPC：生成 / 停止 / 增强提示词 / 画布问答 / 失败诊断 / 失败自愈 / 画布编排 / 连接测试（校验与重试都在服务层） */
export function registerAiIpc(): void {
  handle(CH.ai.generateWorkflow, (payload) => generateWorkflowFromChat(payload), zAiGenerateWorkflow)
  handle(CH.ai.stop, (payload) => ({ stopped: stopChatGeneration(payload.requestId) }), zAiStopChat)
  handle(CH.ai.enhancePrompt, (payload) => enhancePrompt(payload), zAiEnhancePrompt)
  handle(CH.ai.askContext, (payload) => answerContextQuestion(payload), zAiAskContext)
  handle(CH.ai.summarizeHistory, (payload) => summarizeHistory(payload), zAiSummarizeHistory)
  handle(CH.ai.diagnoseRun, (payload) => diagnoseRun(payload), zAiDiagnose)
  handle(CH.ai.repairWorkflow, (payload) => repairWorkflow(payload), zAiRepair)
  handle(CH.ai.modifyCanvas, (payload) => modifyProjectCanvas(payload), zAiModifyCanvas)
  handle(CH.ai.testConnection, (payload) => testAiConnection(payload), zAiTestConnection)
  // 数据分析 Agent：只读工具循环，权限 = 设置授权 ∩ 用户引用（两道闸门都在服务层）
  handle(CH.ai.dataAgent, (payload) => runDataAgent(payload), zAiDataAgent)
  handle(CH.ai.stopDataAgent, (payload) => ({ stopped: stopDataAgent(payload.requestId) }), zAiStopChat)
}
