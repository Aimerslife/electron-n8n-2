import { defineStore } from 'pinia'
import { ref } from 'vue'
import type { Tone } from '@/ui/types'
import { api, onEvent, ev } from '@/lib/api'

export interface Toast {
  id: string
  message: string
  tone: Tone
  detail?: string
}

let toastSeq = 0

export const useUiStore = defineStore('ui', () => {
  const toasts = ref<Toast[]>([])
  const maximized = ref(false)
  const focused = ref(true)

  function toast(message: string, tone: Tone = 'neutral', detail?: string, ttl = 3600): void {
    const id = `t${++toastSeq}`
    toasts.value = [...toasts.value, { id, message, tone, detail }]
    window.setTimeout(() => dismiss(id), ttl)
  }

  function dismiss(id: string): void {
    toasts.value = toasts.value.filter((t) => t.id !== id)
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

  return { toasts, maximized, focused, toast, dismiss, syncWindowState, bindEvents }
})
