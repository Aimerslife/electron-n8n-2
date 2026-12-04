import { defineStore } from 'pinia'
import { reactive } from 'vue'
import type { AiWorkflowResult } from '@shared/api'
import type { GraphDiff } from '@/lib/ai-diff'

/**
 * 编辑器 AI 助手面板（AiAssistantPanel）的会话存储。
 *
 * 面板实例随编辑器挂载/卸载（KeepAlive 逐出、路由切换重建），
 * 历史原来只存在组件内部 ref —— 切走再回来对话就没了。
 * 这里按 workflowId 分组保留最近会话：
 * - 「页面切换保留」：同一段对话跨编辑器实例存在；
 * - 「防串线」：不同工作流各一段，结果卡只在对应工作流的会话里，
 *   不会把 A 画布的生成结果应用到 B 画布（原 watch(workflowId) 清空语义的分组版）。
 *
 * 内存级：应用重启清零（独立聊天页 /chat 才有 SQLite 持久化，这里刻意不重复建设）。
 * create 模式（新建工作流面板）没有 workflowId，统一落在 '__create__' 键下。
 */

export interface AiPanelTurn {
  /** 稳定标识：recordTurn 入口统一分配；v-for key 用它，不再退化到 index */
  id: string
  role: 'user' | 'assistant'
  /** text = 问答/诊断/错误文本；result = 带图卡片 */
  kind: 'text' | 'result'
  content: string
  result?: AiWorkflowResult
  /** editor 模式生成时相对发送时画布的变更摘要 */
  diff?: GraphDiff | null
  /** 图已应用到画布（按钮禁用态） */
  applied?: boolean
  /** 文本回答里的代码块已应用到脚本源码（按钮禁用态） */
  codeApplied?: boolean
  /** 失败回复：仅展示，不进后续 history */
  failed?: boolean
}

/** 每段会话最多保留的轮次（结果卡带完整图 JSON，防止单段无限膨胀） */
const MAX_TURNS_PER_SESSION = 40
/** 最多保留多少段会话（最旧先丢） */
const MAX_SESSIONS = 20
/** create 模式（无 workflowId）的会话键 */
const CREATE_KEY = '__create__'

export const useAiPanelStore = defineStore('ai-panel', () => {
  const sessions = reactive<Record<string, AiPanelTurn[]>>({})

  /** 轮次稳定 id：store 级自增（面板可能多实例，组件级计数器会撞号） */
  let turnSeq = 0

  /** 取某工作流的会话（不存在则创建空段），返回的数组可直接 mutate（响应式） */
  function turnsOf(workflowId: string | null | undefined): AiPanelTurn[] {
    const key = workflowId ?? CREATE_KEY
    let turns = sessions[key]
    if (!turns) {
      const keys = Object.keys(sessions)
      if (keys.length >= MAX_SESSIONS) delete sessions[keys[0]]
      turns = reactive<AiPanelTurn[]>([])
      sessions[key] = turns
    }
    return turns
  }

  /** 追加一轮（补 id）并裁剪超出上限的旧轮次 */
  function recordTurn(workflowId: string | null | undefined, turn: Omit<AiPanelTurn, 'id'>): void {
    const turns = turnsOf(workflowId)
    turnSeq += 1
    turns.push({ ...turn, id: `apt_${turnSeq}` })
    if (turns.length > MAX_TURNS_PER_SESSION) {
      turns.splice(0, turns.length - MAX_TURNS_PER_SESSION)
    }
  }

  function clearAll(): void {
    for (const key of Object.keys(sessions)) delete sessions[key]
  }

  return { sessions, turnsOf, recordTurn, clearAll }
})
