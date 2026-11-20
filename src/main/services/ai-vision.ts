/**
 * AI 聊天多模态消息组装：把带附件的对话轮次转成 chat/completions 消息。
 * 独立成模块是为了让单测打包链最轻（不拉 ai-workflow.service 的服务依赖）。
 *
 * 规则：
 *  - 无附件：content 保持 string（兼容不支持多模态的 OpenAI 兼容端点）；
 *  - 文本附件：内容拼进文本段，标注附件名（模型能看到文件全文）；
 *  - 图片附件：升级为 vision content parts（text + 每图一个 image_url/data URL）。
 * 校验重试轮的后续消息保持纯文本——图片已在第一轮上下文里，无需重复携带。
 */
import type { AiChatAttachment, AiWorkflowTurn } from '@shared/api'
import type { ChatContentPart, ChatMessage } from './ai.service'

export function turnToChatMessage(turn: AiWorkflowTurn): ChatMessage {
  const attachments = turn.attachments ?? []
  const images = attachments.filter((a): a is AiChatAttachment & { dataUrl: string } =>
    a.kind === 'image' && Boolean(a.dataUrl)
  )
  const texts = attachments.filter((a) => a.kind === 'text' && a.text)
  if (!images.length && !texts.length) return { role: turn.role, content: turn.content }
  const textBlock = [turn.content, ...texts.map((a) => `\n\n【附件文件：${a.name}】\n${a.text}`)].join('')
  if (!images.length) return { role: turn.role, content: textBlock }
  const parts: ChatContentPart[] = [{ type: 'text', text: textBlock }]
  for (const image of images) {
    parts.push({ type: 'image_url', image_url: { url: image.dataUrl } })
  }
  return { role: turn.role, content: parts }
}
