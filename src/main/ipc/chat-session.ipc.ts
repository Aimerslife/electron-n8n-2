import { CH } from '@shared/channels'
import { zChatSessionSave, zIdPayload } from '@shared/schemas'
import { chatSessionDao } from '../store/dao/chat-session.dao'
import { handle } from './handle'

/**
 * AI 聊天会话持久化（SQLite，v22 ai_session 表）。
 * 渲染层序列化好的 turns JSON 原样存取，主进程不解析内容——
 * 附件剥离、轮数截断、标题生成等业务规则都留在渲染层。
 */
export function registerChatSessionIpc(): void {
  handle(CH.ai.chatSessionList, () =>
    chatSessionDao.list().map((r) => ({
      id: r.id,
      title: r.title,
      createdAt: r.created_at,
      updatedAt: r.updated_at
    }))
  )

  handle(
    CH.ai.chatSessionGet,
    (payload) => {
      const row = chatSessionDao.get(payload.id)
      if (!row) return null
      return {
        id: row.id,
        title: row.title,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        turnsJson: row.turns_json
      }
    },
    zIdPayload
  )

  handle(
    CH.ai.chatSessionSave,
    (payload) => {
      chatSessionDao.save(payload)
      return { saved: true }
    },
    zChatSessionSave
  )

  handle(
    CH.ai.chatSessionRemove,
    (payload) => {
      chatSessionDao.remove(payload.id)
      return { removed: true }
    },
    zIdPayload
  )
}
