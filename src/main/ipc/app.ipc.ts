import { BrowserWindow, app, clipboard, dialog, net, shell } from 'electron'
import { CH } from '@shared/channels'
import type { WindowState } from '@shared/api'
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

/**
 * 检查更新：读配置里的更新源（JSON: { version, url?, notes? }）并与当前版本比较。
 * 刻意不引入 electron-updater：本项目没有签名/发布渠道，自动下载安装会带来「装到一半失败」的
 * 更差体验；这里只做「有没有新版本 + 去哪下载」，把决定权留给用户。
 */
async function checkUpdate(): Promise<UpdateCheckResult> {
  const current = app.getVersion()
  const feed = (getSettings().updateFeedUrl ?? '').trim()
  const base: UpdateCheckResult = {
    current,
    latest: null,
    hasUpdate: false,
    url: null,
    notes: null,
    configured: Boolean(feed),
    error: null,
    checkedAt: new Date().toISOString()
  }
  if (!feed) return base

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 8000)
  try {
    const response = await net.fetch(feed, { signal: controller.signal })
    if (!response.ok) throw new Error(`更新源返回 HTTP ${response.status}`)
    const payload = (await response.json()) as { version?: unknown; url?: unknown; notes?: unknown }
    const latest = typeof payload.version === 'string' ? payload.version.trim() : ''
    if (!latest) throw new Error('更新源缺少 version 字段')
    return {
      ...base,
      latest,
      hasUpdate: compareVersions(latest, current) > 0,
      url: typeof payload.url === 'string' && payload.url ? payload.url : null,
      notes: typeof payload.notes === 'string' && payload.notes ? payload.notes : null
    }
  } catch (error) {
    const message =
      error instanceof Error
        ? error.name === 'AbortError'
          ? '请求更新源超时（8s）'
          : error.message
        : String(error)
    return { ...base, error: message }
  } finally {
    clearTimeout(timer)
  }
}

export function registerAppIpc(): void {
  handle(CH.app.info, () => getAppInfo())
  handle(CH.app.stats, () => getWorkspaceStats())
  handle(CH.app.checkUpdate, () => checkUpdate())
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
  handle(CH.setting.update, (patch) => updateSettings(patch), zSettingPatch)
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
    return updateSettings(patch)
  })
}
