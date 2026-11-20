import { defineStore } from 'pinia'
import { ref } from 'vue'
import { useToast } from 'primevue/usetoast'
import type { ToastMessageOptions } from 'primevue/toast'
import type { Tone } from '@/ui/types'
import { i18n } from '@/i18n'
import { api, onEvent, ev } from '@/lib/api'

/**
 * ui.toast 的 tone → PrimeVue toast severity 映射。
 * ToastService 已在 main.ts 注册，这里只做薄适配：
 * 调用方 API（toast(message, tone, detail, ttl)）保持不变，零调用点改动。
 */
const TONE_SEVERITY: Record<Tone, ToastMessageOptions['severity']> = {
  success: 'success',
  running: 'info',
  warning: 'warn',
  danger: 'error',
  neutral: 'secondary',
  muted: 'secondary',
  inverse: 'contrast'
}

export const useUiStore = defineStore('ui', () => {
  // store 首次在 App.vue 的 setup 中初始化，此处处于组件上下文，可安全调用 useToast
  const toastService = useToast()

  const maximized = ref(false)
  const focused = ref(true)
  /** 独立 AI 聊天窗口是否开着：主窗口据此隐藏 AppRail 的聊天入口 */
  const chatDetached = ref(false)

  function toast(message: string, tone: Tone = 'neutral', detail?: string, ttl = 3600): void {
    toastService.add({
      severity: TONE_SEVERITY[tone] ?? 'secondary',
      summary: message,
      detail,
      life: ttl
    })
  }

  async function syncWindowState(): Promise<void> {
    const state = await api.window.state()
    maximized.value = state.maximized
    focused.value = state.focused
  }

  /** 启动时（含窗口 reload）查询独立聊天窗口是否开着，恢复 AppRail 聊天入口的显隐 */
  async function syncChatWindow(): Promise<void> {
    try {
      chatDetached.value = (await api.app.chatWindowState()).open
    } catch {
      /* 主进程不可达时保守按「未独立」处理 */
    }
  }

  function bindEvents(): () => void {
    const offWindow = onEvent(ev.windowState, (state) => {
      maximized.value = state.maximized
      focused.value = state.focused
    })
    // 调度器提示（错过计划、被并发挡住等）：调度是后台行为，用户只能通过提示知道它发生了
    const offSchedule = onEvent(ev.scheduleNotice, (notice) => {
      toast(
        notice.projectName,
        notice.level === 'warn' ? 'warning' : 'neutral',
        notice.message,
        7000
      )
    })
    // AI 模型故障转移：默认模型请求失败、主进程自动切到了备选模型——全局提示结果实际来自谁
    const offAiNotice = onEvent(ev.aiNotice, (notice) => {
      if (notice.kind === 'failover') {
        toast(
          i18n.global.t('settings.ai.failoverToast', { from: notice.from, to: notice.to }),
          'warning',
          undefined,
          7000
        )
      } else if (notice.kind === 'retry') {
        // 校验重试：上一轮输出没过校验，主进程已带着问题清单自动重发——过程提示而非错误
        toast(
          i18n.global.t('settings.ai.retryToast', { n: notice.attempt }),
          'running',
          undefined,
          5000
        )
      }
    })
    // 独立聊天窗口开关：主窗口据此隐藏/恢复 AppRail 的聊天入口（独立窗口自己也收，无副作用）
    const offChatWindow = onEvent(ev.chatWindowChanged, ({ open }) => {
      chatDetached.value = open
    })
    return () => {
      offWindow()
      offSchedule()
      offAiNotice()
      offChatWindow()
    }
  }

  return { maximized, focused, chatDetached, toast, syncWindowState, syncChatWindow, bindEvents }
})
