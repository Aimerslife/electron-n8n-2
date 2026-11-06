import { BrowserWindow, app, clipboard, dialog, net, shell } from 'electron'
import { CH } from '@shared/channels'
import type { ApiMap, WindowState } from '@shared/api'
import type { UpdateCheckResult } from '@shared/types'
import { compareVersions } from '@shared/version'
import {
  zClipboardWrite,
  zPathPayload,
  zSettingPatch,
  zUrlPayload
} from '@shared/schemas'
import { handle } from './handle'
import { getAppInfo, getWorkspaceStats } from '../services/info.service'
import { getSettings, resetSettings, updateSettings } from '../services/config.service'
import { encryptApiKey } from '../services/ai.service'
import { nowIso } from '../utils/id'
import type { AppSettings } from '@shared/types'

/**
 * setting:update / setting:import 共用的补丁归一化：ai 段折叠成完整 AiSettings——
 * 明文 apiKey 在这里加密成 apiKeyEnc（绝不明文落盘），baseUrl/model 缺省回填现值
 * （ai 是整段覆盖式存储，缺省回填防丢键）。其余键原样透传。
 * 导入路径上，外部配置文件里的 apiKeyEnc 密文会被丢弃（换机器 safeStorage 解不开），
 * 密钥保持本机现有值——这是安全上正确的行为。
 */
function normalizeSettingsPatch(patch: ApiMap['setting:update']['req']): Partial<AppSettings> {
  const current = getSettings().ai
  const ai = patch.ai
    ? {
        baseUrl: patch.ai.baseUrl ?? current.baseUrl,
        model: patch.ai.model ?? current.model,
        apiKeyEnc:
          patch.ai.apiKey !== undefined ? encryptApiKey(patch.ai.apiKey) : current.apiKeyEnc
      }
    : current
  return { ...patch, ai }
}

function currentWindow(): BrowserWindow | null {
  return BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? null
}

export function windowState(): WindowState {
  const win = currentWindow()
  return {
    maximized: win?.isMaximized() ?? false,
    focused: win?.isFocused() ?? false
  }
}

export function registerAppIpc(): void {
  handle(CH.app.info, () => getAppInfo())
  handle(CH.app.stats, () => getWorkspaceStats())
  handle(CH.app.openExternal, async ({ url }) => {
    await shell.openExternal(url)
  }, zUrlPayload)
  handle(
    CH.app.pickDirectory,
    async (payload) => {
      const win = currentWindow()
      const options = {
        title: payload?.title ?? '选择目录',
        defaultPath: payload?.defaultPath,
        properties: ['openDirectory', 'createDirectory'] as Array<'openDirectory' | 'createDirectory'>
      }
      const result = win
        ? await dialog.showOpenDialog(win, options)
        : await dialog.showOpenDialog(options)
      if (result.canceled || !result.filePaths.length) return null
      return result.filePaths[0]
    }
  )
  // M7 数据源表单的「浏览」按钮：选择数据文件（csv/json/xlsx/xls）
  handle(CH.app.pickFile, async (payload) => {
    const win = currentWindow()
    const options = {
      title: payload?.title ?? '选择文件',
      defaultPath: payload?.defaultPath,
      properties: ['openFile'] as Array<'openFile'>,
      filters: payload?.filters ?? [
        { name: '数据文件', extensions: ['csv', 'tsv', 'txt', 'json', 'xlsx', 'xls', 'db', 'sqlite', 'sqlite3'] }
      ]
    }
    const result = win
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options)
    if (result.canceled || !result.filePaths.length) return null
    return result.filePaths[0]
  })
  handle(CH.app.revealPath, async ({ path }) => {
    const error = await shell.openPath(path)
    if (error) throw new Error(error)
  }, zPathPayload)
  handle(CH.app.quit, () => {
    app.quit()
  })

  handle(CH.window.minimize, () => {
    currentWindow()?.minimize()
  })
  handle(CH.window.toggleMaximize, () => {
    const win = currentWindow()
    if (!win) return windowState()
    if (win.isMaximized()) win.unmaximize()
    else win.maximize()
    return windowState()
  })
  handle(CH.window.close, () => {
    currentWindow()?.close()
  })
  handle(CH.window.state, () => windowState())

  // Electron 44：clipboard 已从渲染进程移除，所有剪贴板读写必须走此处
  handle(CH.clipboard.writeText, async ({ text }) => {
    await Promise.resolve(clipboard.writeText(text))
  }, zClipboardWrite)
  handle(CH.clipboard.readText, async () => Promise.resolve(clipboard.readText()))

  handle(CH.setting.get, () => getSettings())
  handle(CH.setting.update, (patch) => updateSettings(normalizeSettingsPatch(patch)), zSettingPatch)
  handle(CH.setting.reset, () => resetSettings())
  handle(CH.setting.export, async () => {
    const win = currentWindow()
    const result = win
      ? await dialog.showSaveDialog(win, {
          title: '导出配置',
          defaultPath: 'flowpilot-config.json',
          filters: [{ name: 'JSON', extensions: ['json'] }]
        })
      : await dialog.showSaveDialog({ defaultPath: 'flowpilot-config.json' })
    if (result.canceled || !result.filePath) return null
    const { writeFile } = await import('node:fs/promises')
    await writeFile(result.filePath, JSON.stringify(getSettings(), null, 2), 'utf8')
    return result.filePath
  })
  handle(CH.setting.import, async () => {
    const win = currentWindow()
    const options = {
      title: '导入配置',
      properties: ['openFile'] as Array<'openFile'>,
      filters: [{ name: 'JSON', extensions: ['json'] }]
    }
    const result = win
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options)
    if (result.canceled || !result.filePaths.length) return null
    const { readFile } = await import('node:fs/promises')
    const raw = await readFile(result.filePaths[0], 'utf8')
    const patch = zSettingPatch.parse(JSON.parse(raw))
    return updateSettings(normalizeSettingsPatch(patch))
  })

  /**
   * M9「检查更新」断链收口：类型、设置项、通道、渲染层 api 早已就绪，唯独缺这个 handler。
   * 更新源是返回 { version, url?, notes? } 的 JSON（url = 下载页，notes = 更新说明）。
   * 主进程只做「取号 + 语义化版本比较」，不下载不安装；网络失败 / 格式不对都折叠进
   * error 字段，渲染层永远拿到完整的 UpdateCheckResult，无需再 try/catch。
   */
  handle(CH.app.checkUpdate, async (): Promise<UpdateCheckResult> => {
    const checkedAt = nowIso()
    const current = app.getVersion()
    const feedUrl = getSettings().updateFeedUrl.trim()
    if (!feedUrl) {
      return {
        current, latest: null, hasUpdate: false, url: null, notes: null,
        configured: false, error: null, checkedAt
      }
    }
    try {
      const response = await net.fetch(feedUrl, { signal: AbortSignal.timeout(10_000) })
      if (!response.ok) throw new Error(`更新源返回 HTTP ${response.status}`)
      const feed = (await response.json()) as Record<string, unknown>
      const latest =
        typeof feed.version === 'string' && feed.version.trim() ? feed.version.trim() : null
      if (!latest) throw new Error('更新源数据缺少 version 字段')
      return {
        current,
        latest,
        hasUpdate: compareVersions(latest, current) > 0,
        url: typeof feed.url === 'string' && feed.url.trim() ? feed.url.trim() : null,
        notes: typeof feed.notes === 'string' && feed.notes.trim() ? feed.notes.trim() : null,
        configured: true,
        error: null,
        checkedAt
      }
    } catch (error) {
      return {
        current, latest: null, hasUpdate: false, url: null, notes: null,
        configured: true,
        error: error instanceof Error ? error.message : String(error),
        checkedAt
      }
    }
  })
}
