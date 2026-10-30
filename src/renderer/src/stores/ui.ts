import { defineStore } from 'pinia'
import { ref } from 'vue'
import { useToast } from 'primevue/usetoast'
import type { ToastMessageOptions } from 'primevue/toast'
import type { Tone } from '@/ui/types'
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
    return () => {
      offWindow()
      offSchedule()
    }
  }

  return { maximized, focused, toast, syncWindowState, bindEvents }
})
