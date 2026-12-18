import { BrowserWindow, app, clipboard, dialog, net, shell } from 'electron'
import { CH } from '@shared/channels'
import type { ApiMap, WindowState } from '@shared/api'
import type { UpdateCheckResult } from '@shared/types'
import { compareVersions } from '@shared/version'
import { isSafeExternalUrl } from '@shared/http-config'
import {
  zClipboardWrite,
  zEnvRename,
  zEnvSet,
  zFeishuTest,
  zPathPayload,
  zSettingPatch,
  zUrlPayload
} from '@shared/schemas'
import { handle } from './handle'
import { getAppInfo, getWorkspaceStats } from '../services/info.service'
import { getSettings, resetSettings, updateSettings } from '../services/config.service'
import { encryptApiKey } from '../services/ai.service'
import { encryptAppSecret, resetFeishuTokenCache, testFeishuApp } from '../services/feishu-app.service'
import { updaterService } from '../services/updater.service'
import { clearGlobalEnvVars, listGlobalEnvVars, renameGlobalEnvVar, setGlobalEnvVar } from '../services/env-vars.service'
import { mcpService } from '../services/mcp.service'
import {
  browserWindowState,
  chatWindowOpen,
  closeChatWindow,
  navigateMainWindow,
  respondCloseConfirm,
  openBrowserWindow,
  openChatWindow,
  relayBrowserPickAction,
  syncBrowserWindow
} from '../window'
import { nowIso } from '../utils/id'
import type { AppSettings } from '@shared/types'

/**
 * setting:update / setting:import 共用的补丁归一化：ai 段折叠成完整 AiSettings——
 * 明文 apiKey 在这里加密成 apiKeyEnc（绝不明文落盘），baseUrl/model 缺省回填现值
 * （ai 是整段覆盖式存储，缺省回填防丢键）。mcp 段同理整段折叠回填现值。
 * 其余键原样透传。
 * 导入路径上，外部配置文件里的 apiKeyEnc 密文与 mcp 令牌都会被丢弃
 * （换机器 safeStorage 解不开密文；令牌属于本机凭证）——这是安全上正确的行为。
 */
function normalizeSettingsPatch(
  patch: ApiMap['setting:update']['req'],
  opts: { dropSecrets?: boolean } = {}
): Partial<AppSettings> {
  const current = getSettings()
  const ai = patch.ai
    ? (() => {
        // 明文密钥归属：绑定 patch.model（保存时输入框当前模型）——按模型各存各的，
        // 替换某模型的密钥不再顶掉其它模型的密钥；全局 apiKeyEnc 保留为兜底
        //（未配置专属密钥的模型回落用它）。空串 = 清除（全局与该模型的专属槽一起清）。
        const owner = patch.ai.model ?? current.ai.model
        const byModel: Record<string, string> = { ...(current.ai.apiKeyEncByModel ?? {}) }
        let apiKeyEnc = current.ai.apiKeyEnc
        if (patch.ai.apiKey !== undefined) {
          apiKeyEnc = encryptApiKey(patch.ai.apiKey)
          if (patch.ai.apiKey.trim() === '') delete byModel[owner]
          else byModel[owner] = apiKeyEnc
        }
        return {
          baseUrl: patch.ai.baseUrl ?? current.ai.baseUrl,
          model: patch.ai.model ?? current.ai.model,
          models: patch.ai.models ?? current.ai.models,
          apiKeyEnc,
          apiKeyEncByModel: byModel
        }
      })()
    : current.ai
  const mcp = patch.mcp
    ? {
        enabled: patch.mcp.enabled ?? current.mcp.enabled,
        port: patch.mcp.port ?? current.mcp.port,
        token: opts.dropSecrets ? '' : (patch.mcp.token ?? current.mcp.token)
      }
    : opts.dropSecrets
      ? { ...current.mcp, token: '' }
      : current.mcp
  const feishuApp = patch.feishuApp
    ? {
        enabled: patch.feishuApp.enabled ?? current.feishuApp.enabled,
        appId: patch.feishuApp.appId ?? current.feishuApp.appId,
        // 明文 appSecret 只在这一刻存在：加密后写 appSecretEnc；空串 = 清除
        appSecretEnc:
          patch.feishuApp.appSecret === undefined
            ? current.feishuApp.appSecretEnc
            : encryptAppSecret(patch.feishuApp.appSecret)
      }
    : opts.dropSecrets
      ? { ...current.feishuApp, appSecretEnc: '' }
      : current.feishuApp
  return { ...patch, ai, mcp, feishuApp }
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
  // 自动更新（electron-updater + GitHub Releases）：设置页「关于」区块的四个动作。
  // 全部无 zod schema（无入参）；supported=false 时服务层短路返回快照，不抛错。
  handle(CH.app.updateStatus, () => updaterService.state())
  handle(CH.app.updateCheck, () => updaterService.check())
  handle(CH.app.updateDownload, () => updaterService.download())
  handle(CH.app.updateInstall, () => updaterService.install())
  handle(CH.app.openExternal, async ({ url }) => {
    // 只放行 http(s)：file: / smb: / javascript: 等交给系统处理器会变成任意文件打开原语
    if (!isSafeExternalUrl(url)) throw new Error('只允许打开 http:// 或 https:// 外链')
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
  // 应用内关闭确认的结果回传：confirm=false 时主窗口保持打开
  handle(CH.app.closeConfirmResult, ({ confirm }) => {
    respondCloseConfirm(confirm)
  })

  // 独立 AI 聊天窗口：打开/关闭/查询 + 独立窗口请求主窗口导航。
  // 打开与否会通过 EVENT_CH.chatWindowChanged 广播（窗口 ready-to-show 与 closed 两个时机），
  // 这里返回值只是当次动作的直接结果，渲染层状态以广播为准。
  handle(CH.app.openChatWindow, () => {
    openChatWindow()
    return { open: true }
  })
  handle(CH.app.closeChatWindow, () => {
    closeChatWindow()
  })
  handle(CH.app.chatWindowState, () => ({ open: chatWindowOpen() }))
  handle(CH.app.revealMainWindow, ({ route }) => {
    navigateMainWindow(route)
  })

  // 独立浏览器窗口：打开（单例，聚焦+补推会话快照）/ 静默同步 / 查询状态 / 拾取动作回传主窗口。
  // 会话推送走 EVENT_CH.browserWindowSync（did-finish-load 补推 + 每次 sync），渲染层状态以此为准。
  handle(CH.app.openBrowserWindow, (payload) => {
    openBrowserWindow(payload)
  })
  handle(CH.app.syncBrowserWindow, (payload) => {
    syncBrowserWindow(payload)
  })
  handle(CH.app.browserWindowState, () => browserWindowState())
  handle(CH.app.relayBrowserPick, (payload) => {
    relayBrowserPickAction(payload)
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
  // 保存后立即应用 MCP 启停；返回值取「生效设置」而非补丁结果——
  // 启用时令牌留空会在 applySettings 里自动生成并落盘，UI 要拿到生成后的值
  handle(CH.setting.update, (patch) => {
    const next = updateSettings(normalizeSettingsPatch(patch))
    mcpService.applySettings(next)
    // 凭据/开关可能变了：丢弃进程内飞书令牌，下一次发送用新凭据换
    resetFeishuTokenCache()
    return getSettings()
  }, zSettingPatch)
  // 重置偏好设置时连全局变量一起清空（与 AI 密钥随 clear() 归零的语义一致）
  handle(CH.setting.reset, () => {
    clearGlobalEnvVars()
    const next = resetSettings()
    mcpService.applySettings(next)
    resetFeishuTokenCache()
    return next
  })
  handle(CH.env.list, () => ({ keys: listGlobalEnvVars() }))
  handle(CH.env.set, ({ key, value }) => ({ keys: setGlobalEnvVar(key, value) }), zEnvSet)
  handle(CH.env.rename, ({ key, newKey }) => ({ keys: renameGlobalEnvVar(key, newKey) }), zEnvRename)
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
    // 与导入侧的 dropSecrets 对称：导出的配置文件不携带本机 MCP 令牌与 AI 密钥密文
    const safe: AppSettings = {
      ...getSettings(),
      ai: { ...getSettings().ai, apiKeyEnc: '', apiKeyEncByModel: {} },
      mcp: { ...getSettings().mcp, token: '' },
      feishuApp: { ...getSettings().feishuApp, appSecretEnc: '' }
    }
    await writeFile(result.filePath, JSON.stringify(safe, null, 2), 'utf8')
    return result.filePath
  })
  // 导出 MCP 连接配置：标准 mcpServers JSON（stdio 桥 + 端口/令牌 env），
  // 保存后的文件可直接导入 Claude Desktop / Cursor 等客户端
  handle(CH.mcp.exportConfig, async () => {
    const win = currentWindow()
    const s = getSettings()
    const status = mcpService.status()
    const config = {
      mcpServers: {
        flowpilot: {
          command: 'node',
          args: [status.bridgePath],
          env: {
            FLOWPILOT_MCP_PORT: String(s.mcp.port),
            FLOWPILOT_MCP_TOKEN: s.mcp.token
          }
        }
      }
    }
    const options = {
      title: '导出 MCP 连接配置',
      defaultPath: 'flowpilot-mcp.json',
      filters: [{ name: 'JSON', extensions: ['json'] }]
    }
    const result = win
      ? await dialog.showSaveDialog(win, options)
      : await dialog.showSaveDialog(options)
    if (result.canceled || !result.filePath) return { saved: false, path: null }
    const { writeFile } = await import('node:fs/promises')
    await writeFile(result.filePath, JSON.stringify(config, null, 2), 'utf8')
    return { saved: true, path: result.filePath }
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
    // 导入丢弃外部令牌（归一化 dropSecrets），随后应用启停——若导入配置启用 MCP，
    // 令牌为空会自动重新生成本机令牌
    const next = updateSettings(normalizeSettingsPatch(patch, { dropSecrets: true }))
    mcpService.applySettings(next)
    resetFeishuTokenCache()
    return getSettings()
  })

  // 飞书应用机器人连通性测试：不传 openId = 只验证凭据；传了则真发一条私聊测试卡片
  handle(CH.feishu.test, ({ openId }) => testFeishuApp(openId), zFeishuTest)

  /**
   * M9「检查更新」断链收口：类型、设置项、通道、渲染层 api 早已就绪，唯独缺这个 handler。
   * 更新源两种形态（按 URL 自动识别）：
   *  1. GitHub 仓库页 / Releases 页 / api.github.com 仓库 API —— 归一化后走 Releases
   *     latest API（tag_name = 版本，html_url = 下载页，body = 更新说明）；
   *  2. 其余一律按「返回 { version, url?, notes? } 的 JSON feed」处理。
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
    // GitHub 仓库地址归一化：owner/repo 从 URL 提取，Releases API 只认这个组合
    const github = feedUrl.match(/^https?:\/\/(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/(?:releases|tags)(?:\/.*)?)?\/?$/i)
    const apiUrl = github
      ? `https://api.github.com/repos/${github[1]}/${github[2]}/releases/latest`
      : null
    // 备用探测通道：github.com 网页跳转（不走 api.github.com 配额，API 被限流时仍可用）。
    // 无 Release 时 302 落回 /releases 列表页；有 Release 时落点带 tag。
    const pageUrl = github
      ? `https://github.com/${github[1]}/${github[2]}/releases/latest`
      : null
    try {
      const fetchOpts: RequestInit = { signal: AbortSignal.timeout(10_000) }
      if (apiUrl) {
        fetchOpts.headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'FlowPilot-Updater' }
      }
      let response = await net.fetch(apiUrl ?? feedUrl, fetchOpts)
      // API 通道 403/429 = 匿名配额耗尽（api.github.com 每小时 60 次/IP，共享出口 IP 常被耗光）：
      // 退到 releases 页面重定向探测，普通网页通道不计 API 配额
      if ((response.status === 403 || response.status === 429) && pageUrl) {
        const page = await net.fetch(pageUrl, { ...fetchOpts, redirect: 'follow' })
        if (page.ok || page.status === 302) {
          // 落回 /releases（无 tag）= 一次 Release 都没有；落点带 /tag/xxx = 最新版
          const finalUrl = page.url || pageUrl
          const tag = finalUrl.match(/\/releases\/tag\/([^/?#]+)/i)?.[1]
          if (!tag) {
            throw new Error(
              `GitHub 仓库 ${github?.[1]}/${github?.[2]} 还没有发布过 Release（版本清单不存在）；打 tag 并发布 Release 后即可检测到新版本`
            )
          }
          return {
            current,
            latest: decodeURIComponent(tag),
            hasUpdate: compareVersions(decodeURIComponent(tag), current) > 0,
            url: finalUrl,
            notes: null,
            configured: true,
            error: null,
            checkedAt
          }
        }
      }
      if (!response.ok) {
        // GitHub 无 Release 时 latest API 返回 404：给「怎么做」而不只是「失败了」
        if (apiUrl && response.status === 404) {
          throw new Error(
            `GitHub 仓库 ${github?.[1]}/${github?.[2]} 还没有发布过 Release（版本清单不存在）；打 tag 并发布 Release 后即可检测到新版本`
          )
        }
        throw new Error(`更新源返回 HTTP ${response.status}`)
      }
      // GitHub API 与 JSON feed 都按对象取字段：tag_name/version 双兼容
      const feed = (await response.json()) as Record<string, unknown>
      const rawVersion =
        (typeof feed.tag_name === 'string' && feed.tag_name.trim()) ||
        (typeof feed.version === 'string' && feed.version.trim()) ||
        null
      if (!rawVersion) throw new Error('更新源数据缺少 version 字段')
      const latest = rawVersion.trim()
      const htmlUrl =
        (typeof feed.html_url === 'string' && feed.html_url.trim()) ||
        (typeof feed.url === 'string' && feed.url.trim()) ||
        null
      return {
        current,
        latest,
        hasUpdate: compareVersions(latest, current) > 0,
        url: htmlUrl,
        // JSON feed 用 notes；GitHub Release 的说明在 body
        notes:
          (typeof feed.notes === 'string' && feed.notes.trim()) ||
          (typeof feed.body === 'string' && feed.body.trim()) ||
          null,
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
