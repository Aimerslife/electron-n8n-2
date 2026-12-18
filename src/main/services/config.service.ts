/**
 * 用户偏好配置（electron-store 11，纯 ESM）。
 * 说明：业务数据一律入 SQLite，这里只放「不参与业务查询的偏好项」。
 */
import { app, BrowserWindow } from 'electron'
import { renameSync } from 'node:fs'
import { join } from 'node:path'
import Store from 'electron-store'
import type { AppSettings } from '@shared/types'
import { EVENT_CH } from '@shared/channels'
import { mainLog } from '../utils/logger'
import { portableDataDir } from '../portable'

let store: Store<AppSettings> | null = null

function defaultSettings(): AppSettings {
  const portable = portableDataDir()
  return {
    // 默认亮色：Aura 的主形态是「纸白画布」，暗色是它的表面逻辑反转版本。
    // 注意这里是首启默认值的唯一真源 —— 渲染层的 readInitial() 只负责设置加载前的首帧。
    locale: 'zh-CN',
    theme: 'light',
    // 便携模式：工作区与下载目录落在程序旁 data/ 下（数据随程序走）；
    // 常规模式沿用系统目录。已存在的 config.json 里的显式路径始终优先。
    workspaceDir: portable ? join(portable, 'workspace') : join(app.getPath('documents'), 'FlowPilot'),
    downloadDir: portable ? join(portable, 'downloads') : join(app.getPath('downloads'), 'FlowPilot'),
    // browserDir 基于 userData（便携模式下已被 setPath 重定向到 data/userdata），自动跟随
    browserDir: join(app.getPath('userData'), 'browsers'),
    maxConcurrentRuns: 3,
    maxPagesPerProject: 4,
    /** 节点并行度默认串行：行为与 v1.0 完全一致，想要提速的用户显式打开 */
    maxNodeConcurrency: 1,
    /** 运行节奏默认不间隔：行为与 v1.0 完全一致，想要削峰的用户显式打开 */
    nodeIntervalMs: 0,
    loopIntervalMs: 0,
    // 运行结束桌面提醒默认开：主窗口收起时用户看不到界面，需要结果通知
    runNotify: true,
    // 弹窗位置默认右下：与历史行为一致（旧 config.json 缺键时由 getSettings 浅合并兜底）
    runNotifyPosition: 'bottom-right',
    // 专家模式默认关：普通用户先看到简单形态；技术性参数随开关显示
    expertMode: false,
    memoryLimitMb: 2048,
    memoryPolicy: 'warn',
    headless: true,
    defaultTimeoutMs: 30_000,
    logRetentionDays: 30,
    logRetentionCount: 5000,
    // 没有分发渠道时的正确默认值：留空 → 设置页显示「未配置更新源」
    updateFeedUrl: '',
    /** 下载单文件上限默认 512MB（R7）：0 = 不限制 */
    maxDownloadSizeMb: 512,
    /** AI 辅助（P2）默认未配置：三项全空 → 选择器修复只走规则式 */
    ai: { baseUrl: '', model: '', apiKeyEnc: '' },
    /** MCP 服务器默认关闭；令牌留空 = 首次启用时自动生成 */
    mcp: { enabled: false, port: 39315, token: '' },
    /** 数据分析 Agent 默认拒绝：未授权时聊天页给引导，不静默读任何数据源 */
    dataAgent: { allowAll: false, dataSourceIds: [] },
    /** 飞书应用机器人默认未配置：私聊推送跳过，群 webhook 不受影响 */
    feishuApp: { enabled: false, appId: '', appSecretEnc: '' }
  }
}

function instance(): Store<AppSettings> {
  if (!store) {
    store = createStore()
    dropUnknownKeys(store)
    mainLog.info('配置文件已加载', { path: store.path })
  }
  return store
}

/**
 * 创建配置存储，并容忍配置文件损坏。
 *
 * 为什么必须容忍：electron-store 在构造时就会 JSON.parse 整个文件，
 * 一旦内容不合法（写入过程断电、被其他工具写成带 BOM 的编码、手工编辑出错），
 * 构造就会抛错 —— 而配置在启动链路的**最前端**，这会让应用从此永远起不来，
 * 用户只能自己去 userData 目录删文件。把坏文件改名留证、用默认值继续跑，才是可恢复的行为。
 */
function createStore(): Store<AppSettings> {
  const options = { name: 'config', defaults: defaultSettings() } as const
  try {
    return new Store<AppSettings>(options)
  } catch (error) {
    const path = join(app.getPath('userData'), 'config.json')
    const backup = `${path}.broken-${Date.now()}`
    try {
      renameSync(path, backup)
    } catch {
      // 改名也失败时不阻断启动：宁可被下一次写入覆盖，也不要卡在无法启动的状态
      mainLog.error('配置文件改名失败', { path })
    }
    mainLog.error('配置文件损坏，已备份并恢复默认设置', {
      backup,
      message: error instanceof Error ? error.message : String(error)
    })
    return new Store<AppSettings>(options)
  }
}

/**
 * 清掉已经不存在的设置项。
 * electron-store 会把历史键原样留着（`store.store` 里能读出来），
 * 而界面已经不展示它们了 —— 留在 config.json 里只会让排障的人以为「这个设置还在」。
 */
function dropUnknownKeys(target: Store<AppSettings>): void {
  const known = new Set(Object.keys(defaultSettings()))
  const stale = Object.keys(target.store).filter((key) => !known.has(key))
  if (!stale.length) return
  for (const key of stale) target.delete(key as keyof AppSettings)
  mainLog.info('清理了已废弃的设置项', { keys: stale })
}

export function getSettings(): AppSettings {
  // 顶层浅合并默认值：手改/精简/旧版 config.json 缺键时免疫（locale 缺失曾致渲染层 i18n 崩页）
  return { ...defaultSettings(), ...instance().store }
}

export function updateSettings(patch: Partial<AppSettings>): AppSettings {
  const target = instance()
  const allowed = Object.keys(defaultSettings()) as Array<keyof AppSettings>
  for (const key of Object.keys(patch) as Array<keyof AppSettings>) {
    if (!allowed.includes(key)) continue
    const value = patch[key]
    if (value === undefined) continue
    target.set(key, value as never)
  }
  const next = target.store
  broadcastSettings(next)
  return next
}

export function resetSettings(): AppSettings {
  instance().clear()
  const next = getSettings()
  broadcastSettings(next)
  return next
}

/**
 * 广播用的脱敏 DTO：`setting:changed` 是推给所有窗口的全局事件，
 * 渲染层一旦被注入脚本，就能从事件载荷里读到 MCP 令牌（本地 MCP 的唯一鉴权凭据）。
 * 令牌与 AI 密钥密文在这里清空；需要它们的设置页在挂载/保存时通过
 * `setting:get`（受控的主动请求）拿到完整值。
 */
export function publicSettings(payload: AppSettings): AppSettings {
  return {
    ...payload,
    ai: { ...payload.ai, apiKeyEnc: '', apiKeyEncByModel: {} },
    mcp: { ...payload.mcp, token: '' },
    feishuApp: { ...payload.feishuApp, appSecretEnc: '' }
  }
}

function broadcastSettings(payload: AppSettings): void {
  const safe = publicSettings(payload)
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send(EVENT_CH.settingChanged, safe)
  }
}
