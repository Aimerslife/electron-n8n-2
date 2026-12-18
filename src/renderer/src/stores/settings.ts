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
      // 用 allSettled 而不是 Promise.all：两项各自独立赋值，
      // 「app.info 失败」不再连累 settings —— 否则设置页会整页空白
      const [next, info] = await Promise.allSettled([api.setting.get(), api.app.info()])
      if (next.status === 'fulfilled') {
        settings.value = next.value
        setThemeMode(next.value.theme)
        applyLocale(next.value.locale)
      }
      if (info.status === 'fulfilled') appInfo.value = info.value
      const failed = [next, info].find((r) => r.status === 'rejected')
      if (failed && failed.status === 'rejected') {
        error.value = failed.reason instanceof Error ? failed.reason.message : String(failed.reason)
      }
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

  /** 只刷新应用信息（如内核下载完成后更新版本徽标），不动设置本体 */
  async function refreshInfo(): Promise<void> {
    try {
      appInfo.value = await api.app.info()
    } catch {
      // 保持旧值：info 是展示性数据，失败不值得打扰用户
    }
  }

  /**
   * 主进程广播设置变更（例如从菜单或其他窗口改动）后同步到本地；空载荷直接忽略。
   * 广播是脱敏 DTO（令牌/密钥密文被清空）：合并时保留本地已有的敏感字段，
   * 否则设置页的令牌展示与「按模型配置密钥」会被空串冲掉。
   */
  function bindEvents(): () => void {
    return onEvent(ev.settingChanged, (next) => {
      if (!next) return
      const current = settings.value
      settings.value = {
        ...next,
        ai: {
          ...next.ai,
          ...(current?.ai?.apiKeyEnc ? { apiKeyEnc: current.ai.apiKeyEnc } : {}),
          ...(current?.ai?.apiKeyEncByModel ? { apiKeyEncByModel: current.ai.apiKeyEncByModel } : {})
        },
        mcp: { ...next.mcp, ...(current?.mcp?.token ? { token: current.mcp.token } : {}) },
        // 飞书 App Secret 密文同样在广播里被清空：保留本地值，否则设置页「已配置」会闪回未配置
        feishuApp: {
          ...next.feishuApp,
          ...(current?.feishuApp?.appSecretEnc ? { appSecretEnc: current.feishuApp.appSecretEnc } : {})
        }
      }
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
    refreshInfo,
    bindEvents
  }
})
