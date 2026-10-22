import { defineStore } from 'pinia'
import type { AppInfo, AppSettings } from '@shared/types'
import { api, onEvent, ev } from '@/lib/api'
import { setThemeMode } from '@/design/theme'
import { applyLocale } from '@/i18n'

export const useSettingsStore = defineStore('settings', () => {
  const settings = ref<AppSettings | null>(null)
  const appInfo = ref<AppInfo | null>(null)
  const loading = ref(false)
  const error = ref<string | null>(null)

  const ready = computed(() => settings.value !== null && appInfo.value !== null)
  const workspaceName = computed(() => {
    const dir = settings.value?.workspaceDir ?? ''
    return dir.split(/[\\/]/).filter(Boolean).pop() ?? 'workspace'
  })

  async function load(): Promise<void> {
    loading.value = true
    error.value = null
    try {
      const [next, info] = await Promise.all([api.setting.get(), api.app.info()])
      settings.value = next
      appInfo.value = info
      setThemeMode(next.theme)
      applyLocale(next.locale)
    } catch (e) {
      error.value = e instanceof Error ? e.message : String(e)
    } finally {
      loading.value = false
    }
  }

  async function update(patch: Partial<AppSettings>): Promise<void> {
    const next = await api.setting.update(patch)
    settings.value = next
    if (patch.theme) setThemeMode(next.theme)
    if (patch.locale) applyLocale(next.locale)
  }

  async function reset(): Promise<void> {
    const next = await api.setting.reset()
    settings.value = next
    setThemeMode(next.theme)
    applyLocale(next.locale)
  }

  /** 主进程广播设置变更（例如从菜单或其他窗口改动）后同步到本地 */
  function bindEvents(): () => void {
    return onEvent(ev.settingChanged, (next) => {
      settings.value = next
      setThemeMode(next.theme)
      applyLocale(next.locale)
    })
  }

  return {
    settings,
    appInfo,
    loading,
    error,
    ready,
    workspaceName,
    load,
    update,
    reset,
    bindEvents
  }
})
