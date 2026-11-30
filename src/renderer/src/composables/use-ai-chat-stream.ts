import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { EVENT_CH } from '@shared/channels'
import { api, onEvent } from '@/lib/api'

/** 工具查询步骤（不含 ts：展示只需顺序与摘要） */
export type ToolStepLite = { name: string; summary: string; round: number }

interface StreamState {
  requestId: string
  reasoning: string
  content: string
  toolCalls: ToolStepLite[]
}

/**
 * AI 聊天流式生成（思考过程 / 正文 / 工具步骤按 requestId 累积）。
 * 封装：状态与尾截预览、面板自动滚动、aiChatDelta 订阅与解绑、
 * 生成开始/结束/停止、页面销毁时无主请求中止。
 */
export function useAiChatStream() {
  const streaming = ref<StreamState | null>(null)
  const thinkingOpen = ref(true)
  const reasoningRef = ref<HTMLElement>()
  const contentRef = ref<HTMLElement>()
  const streamingReasoning = computed(() => streaming.value?.reasoning ?? '')
  const streamingContent = computed(() => streaming.value?.content ?? '')
  /** 正文预览只显示尾部：完整 JSON 动辄几万字符，全量渲染拖慢滚动 */
  const STREAM_TAIL_CHARS = 4000
  const streamingTail = computed(() => {
    const c = streamingContent.value
    return c.length > STREAM_TAIL_CHARS ? `…${c.slice(-STREAM_TAIL_CHARS)}` : c
  })

  // 流式内容追加时把对应面板滚到最新
  watch(streamingReasoning, () =>
    nextTick(() => {
      const el = reasoningRef.value
      if (el) el.scrollTop = el.scrollHeight
    })
  )
  watch(streamingContent, () =>
    nextTick(() => {
      const el = contentRef.value
      if (el) el.scrollTop = el.scrollHeight
    })
  )

  // 聊天流式增量（思考过程）：按 requestId 过滤，只累积当前这次生成
  let unbindAiDelta: (() => void) | undefined
  onMounted(() => {
    unbindAiDelta = onEvent(EVENT_CH.aiChatDelta, (delta) => {
      const s = streaming.value
      if (!s || delta.requestId !== s.requestId) return
      // 校验重试轮开始：清空上一轮正文预览，重新累积（思考过程保留连贯历史）
      if (delta.contentReset) {
        s.content = ''
        return
      }
      // 工具步骤：探测阶段执行了一个只读工具，追加查询轨迹行
      if (delta.toolStep) {
        s.toolCalls.push({ name: delta.toolStep.name, summary: delta.toolStep.summary, round: delta.toolStep.round })
        return
      }
      if (delta.reasoning) s.reasoning += delta.reasoning
      if (delta.content) s.content += delta.content
    })
  })
  onUnmounted(() => {
    unbindAiDelta?.()
    unbindAiDelta = undefined
    // 页面销毁时若仍在生成，通知主进程中止，避免留下无主请求
    if (streaming.value) void api.ai.stopChat(streaming.value.requestId).catch(() => undefined)
  })

  /** 开始一次流式生成：生成 requestId、重置累积、展开思考面板；返回本次调用标识 */
  function beginStream(): string {
    const requestId = `chat-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    thinkingOpen.value = true
    streaming.value = { requestId, reasoning: '', content: '', toolCalls: [] }
    return requestId
  }

  /** 收尾（finally）：清空流式状态 */
  function endStream(): void {
    streaming.value = null
  }

  /** 停止按钮：掐断主进程生成；进行中的请求随即 reject，走失败分支收尾 */
  async function stopStream(): Promise<void> {
    const id = streaming.value?.requestId
    if (!id) return
    await api.ai.stopChat(id).catch(() => undefined)
  }

  return {
    streaming,
    thinkingOpen,
    reasoningRef,
    contentRef,
    streamingReasoning,
    streamingContent,
    streamingTail,
    beginStream,
    endStream,
    stopStream
  }
}
