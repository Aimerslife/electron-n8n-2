<script setup lang="ts">
/**
 * M9 设置。左侧胶囊分类 + 右侧表单；所有改动即时落 electron-store 并广播。
 */
import ContextBar from '@/components/shell/ContextBar.vue'
import UiButton from '@/ui/UiButton.vue'
import UiField from '@/ui/UiField.vue'
import UiInput from '@/ui/UiInput.vue'
import UiSelect from '@/ui/UiSelect.vue'
import UiToggle from '@/ui/UiToggle.vue'
import UiBadge from '@/ui/UiBadge.vue'
import UiMeter from '@/ui/UiMeter.vue'
import UiMono from '@/ui/UiMono.vue'
import UiSegmented from '@/ui/UiSegmented.vue'
import UiIcon from '@/ui/UiIcon.vue'
import UiLoading from '@/ui/UiLoading.vue'
import type { IconName } from '@/ui/icons'
import ConfirmDialog from '@/components/common/ConfirmDialog.vue'
import { useI18n } from 'vue-i18n'
import { useSettingsStore } from '@/stores/settings'
import { useUiStore } from '@/stores/ui'
import { useLogStore } from '@/stores/log'
import { api, ev, onEvent } from '@/lib/api'
import { setThemeMode, themeMode } from '@/design/theme'
import { formatMemory } from '@/lib/format'
import type { BrowserDownloadStatus, DataSource, UpdateCheckResult, WorkspaceStats } from '@shared/types'

const settings = useSettingsStore()
const ui = useUiStore()
const log = useLogStore()
const { t } = useI18n()

type Category =
  | 'appearance'
  | 'storage'
  | 'resource'
  | 'playwright'
  | 'sandbox'
  | 'ai'
  | 'feishu'
  | 'dataAgent'
  | 'env'
  | 'mcp'
  | 'logs'
  | 'about'

const CATEGORIES: Array<{ key: Category; icon: IconName }> = [
  { key: 'appearance', icon: 'palette' },
  { key: 'storage', icon: 'objects-column' },
  { key: 'resource', icon: 'gauge' },
  { key: 'playwright', icon: 'lock' },
  { key: 'sandbox', icon: 'code' },
  { key: 'ai', icon: 'sparkles' },
  { key: 'feishu', icon: 'send' },
  { key: 'dataAgent', icon: 'database' },
  { key: 'env', icon: 'shield' },
  { key: 'mcp', icon: 'server' },
  { key: 'logs', icon: 'align-left' },
  { key: 'about', icon: 'info' }
]

const active = ref<Category>('appearance')
const resetOpen = ref(false)
const busy = ref(false)
const stats = ref<WorkspaceStats | null>(null)

const memoryPolicyOptions = computed(() => [
  { value: 'warn', label: t('settings.resource.warnOnly') },
  { value: 'stop', label: t('settings.resource.autoStop') }
])

const memoryLimitOptions = computed(() => [
  { value: '0', label: t('settings.resource.unlimited') },
  { value: '512', label: '512 MB' },
  { value: '1024', label: '1 GB' },
  { value: '2048', label: '2 GB' },
  { value: '4096', label: '4 GB' },
  { value: '8192', label: '8 GB' }
])

const themeItems = computed(() => [
  { value: 'light', label: t('settings.appearance.light'), icon: 'sun' as IconName },
  { value: 'dark', label: t('settings.appearance.dark'), icon: 'moon' as IconName },
  { value: 'chipGray', label: t('settings.appearance.chipGray'), icon: 'palette' as IconName }
])

/** 桌面提醒弹窗位置（工作区四角）：默认右下 = 历史行为 */
const toastPositionItems = computed(() => [
  { value: 'bottom-right', label: t('settings.appearance.posBottomRight') },
  { value: 'bottom-left', label: t('settings.appearance.posBottomLeft') },
  { value: 'top-right', label: t('settings.appearance.posTopRight') },
  { value: 'top-left', label: t('settings.appearance.posTopLeft') }
])

/**
 * 语言（M9）。词条与 applyLocale 早已就绪，这里补上唯一缺失的入口：
 * patch('locale') 由 settings store 广播给全部窗口，切换不需要重启。
 */
const localeItems = [
  { value: 'zh-CN', label: '简体中文' },
  { value: 'en-US', label: 'English' }
]

/* ---------------- AI 服务（P2）：选择器修复的 LLM 兜底 ---------------- */

const aiBaseUrl = ref('')
const aiModel = ref('')
const aiApiKeyInput = ref('')
const aiSaving = ref(false)
/** 可选模型清单：设置页 chips 一键切换（点选即保存生效） */
const aiModels = ref<string[]>([])
/** 清单为空时的引导预设（点选即入清单并设为当前） */
const MODEL_PRESETS = ['gpt-4o-mini', 'gpt-4o', 'claude-sonnet-4-5', 'deepseek-chat', 'qwen-max', 'glm-4.6']
/** 密钥状态（渲染层只见密文有无）：当前模型是否绑定了专属密钥 / 是否存在全局兜底密钥 */
const aiModelHasKey = computed(() =>
  Boolean(settings.settings?.ai?.apiKeyEncByModel?.[aiModel.value.trim()])
)
const aiHasGlobalKey = computed(() => Boolean(settings.settings?.ai?.apiKeyEnc))

/** 进入 AI 段时从当前设置同步 baseUrl / model / 清单；密钥不回填，只显示「已配置」徽标 */
watch(active, (key) => {
  if (key !== 'ai') return
  aiBaseUrl.value = settings.settings?.ai?.baseUrl ?? ''
  aiModel.value = settings.settings?.ai?.model ?? ''
  aiModels.value = [...(settings.settings?.ai?.models ?? [])]
  aiApiKeyInput.value = ''
})

/**
 * 保存 AI 配置：baseUrl / model / 清单每次全量提交；密钥按最小暴露原则提交——
 * 输入了新值才带 apiKey 字段（更新），留空 = 现有密钥保持不动，清除走专门按钮。
 */
async function saveAi(clearKey = false): Promise<void> {
  aiSaving.value = true
  try {
    const ai: Record<string, unknown> = {
      baseUrl: aiBaseUrl.value.trim(),
      model: aiModel.value.trim(),
      models: aiModels.value
    }
    if (clearKey) ai.apiKey = ''
    else if (aiApiKeyInput.value.trim()) ai.apiKey = aiApiKeyInput.value.trim()
    await settings.update({ ai } as never)
    aiApiKeyInput.value = ''
    ui.toast(t('settings.ai.saved'), 'success')
  } catch (error) {
    ui.toast(t('settings.toast.saveFailed'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    aiSaving.value = false
  }
}

/** 点选清单 chip：设为当前模型并立即保存生效（无需再手动点保存） */
async function pickModel(name: string): Promise<void> {
  if (aiSaving.value || name === aiModel.value.trim()) return
  // 输入框里有未保存的密钥草稿：先按当前模型落库，防止被误绑到切换后的模型（保存失败则中断切换）
  if (aiApiKeyInput.value.trim()) {
    await saveAi()
    if (aiApiKeyInput.value.trim()) return
  }
  aiApiKeyInput.value = ''
  aiModel.value = name
  if (!aiModels.value.includes(name)) aiModels.value = [...aiModels.value, name]
  await saveAi()
}

/** 把输入框里的模型名收进清单（去重），顺带保存清单 */
async function addCurrentModel(): Promise<void> {
  const name = aiModel.value.trim()
  if (!name || aiModels.value.includes(name)) return
  aiModels.value = [...aiModels.value, name]
  await saveAi()
}

/** 从清单移除候选模型（当前生效的 model 不受影响，只是不再是快捷候选） */
async function removeModel(name: string): Promise<void> {
  if (!aiModels.value.includes(name)) return
  aiApiKeyInput.value = ''
  aiModels.value = aiModels.value.filter((m) => m !== name)
  await saveAi()
}

/** 「测试连接」：用输入框当前值（含未保存的修改）发最小请求验证连通性，失败原因直接展示 */
const aiTesting = ref(false)
const aiTestResult = ref<{ ok: boolean; text: string } | null>(null)

async function testAi(): Promise<void> {
  if (aiTesting.value) return
  aiTesting.value = true
  aiTestResult.value = null
  try {
    const r = await api.ai.testConnection({
      baseUrl: aiBaseUrl.value.trim() || undefined,
      model: aiModel.value.trim() || undefined,
      apiKey: aiApiKeyInput.value.trim() || undefined
    })
    aiTestResult.value = r.ok
      ? { ok: true, text: t('settings.ai.testOk', { model: r.model ?? '', ms: r.latencyMs ?? 0 }) }
      : { ok: false, text: r.error || t('settings.ai.testFail') }
  } catch (error) {
    aiTestResult.value = { ok: false, text: error instanceof Error ? error.message : String(error) }
  } finally {
    aiTesting.value = false
  }
}

/* ---------------- 飞书应用机器人：私聊推个人（全局唯一凭据） ---------------- */

const feishuEnabled = ref(false)
const feishuAppId = ref('')
const feishuSecretInput = ref('')
const feishuSaving = ref(false)
const feishuTesting = ref(false)
const feishuTestResult = ref<{ ok: boolean; text: string } | null>(null)
/** 渲染层只见密文有无（明文永不回显） */
const feishuHasSecret = computed(() => Boolean(settings.settings?.feishuApp?.appSecretEnc))

watch(active, (key) => {
  if (key !== 'feishu') return
  feishuEnabled.value = settings.settings?.feishuApp?.enabled ?? false
  feishuAppId.value = settings.settings?.feishuApp?.appId ?? ''
  feishuSecretInput.value = ''
  feishuTestResult.value = null
})

/**
 * 保存飞书应用机器人：App ID / 开关每次全量提交；
 * Secret 走最小暴露（输入了新值才带 appSecret，留空 = 保持现有密文）。清除走专门按钮。
 */
async function saveFeishu(clearSecret = false): Promise<void> {
  feishuSaving.value = true
  try {
    const feishuApp: Record<string, unknown> = {
      enabled: feishuEnabled.value,
      appId: feishuAppId.value.trim()
    }
    if (clearSecret) feishuApp.appSecret = ''
    else if (feishuSecretInput.value.trim()) feishuApp.appSecret = feishuSecretInput.value.trim()
    await settings.update({ feishuApp } as never)
    feishuSecretInput.value = ''
    ui.toast(t('settings.feishu.saved'), 'success')
  } catch (error) {
    ui.toast(t('settings.toast.saveFailed'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    feishuSaving.value = false
  }
}

/** 测试凭据：只验证能否换到 tenant_access_token，不发消息 */
async function testFeishu(): Promise<void> {
  if (feishuTesting.value) return
  feishuTesting.value = true
  feishuTestResult.value = null
  try {
    const r = await api.feishu.test({})
    feishuTestResult.value = r.ok
      ? { ok: true, text: t('settings.feishu.testOk', { ms: r.latencyMs }) }
      : { ok: false, text: r.message || t('settings.feishu.testFail') }
  } catch (error) {
    feishuTestResult.value = { ok: false, text: error instanceof Error ? error.message : String(error) }
  } finally {
    feishuTesting.value = false
  }
}

/* ---------------- 数据分析 Agent：数据源访问权限（默认拒绝） ---------------- */

const dataSources = ref<DataSource[]>([])
const dataAgentSaving = ref(false)

/** 授权白名单（allowAll=false 时生效）；allowAll=true 时清单仅作展示 */
const dataAgentAllowAll = computed(() => settings.settings?.dataAgent?.allowAll ?? false)
const dataAgentIds = computed(() => settings.settings?.dataAgent?.dataSourceIds ?? [])

async function refreshDataSources(): Promise<void> {
  try {
    dataSources.value = await api.datasource.list()
  } catch {
    dataSources.value = []
  }
}

watch(active, (key) => {
  if (key === 'dataAgent') void refreshDataSources()
})

/** 整段提交 dataAgent（allowAll + 白名单）：设置是整段覆盖式存储，缺键会丢 */
async function saveDataAgent(next: { allowAll: boolean; dataSourceIds: string[] }): Promise<void> {
  if (dataAgentSaving.value) return
  dataAgentSaving.value = true
  try {
    await settings.update({ dataAgent: next })
  } catch (error) {
    ui.toast(t('settings.toast.saveFailed'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    dataAgentSaving.value = false
  }
}

function toggleAllowAll(value: boolean): void {
  // 关闭「允许全部」时保留已勾选的白名单（用户可能只是临时收回全量权限）
  void saveDataAgent({ allowAll: value, dataSourceIds: dataAgentIds.value })
}

function toggleDataSource(id: string, checked: boolean): void {
  const current = new Set(dataAgentIds.value)
  if (checked) current.add(id)
  else current.delete(id)
  void saveDataAgent({ allowAll: dataAgentAllowAll.value, dataSourceIds: [...current] })
}

/* ---------------- 全局变量：safeStorage 加密落盘，节点配置里以 {{env.变量名}} 引用 ---------------- */

const envKeys = ref<string[]>([])
const envKeyInput = ref('')
const envValueInput = ref('')
const envBusy = ref(false)

/** 生成引用示例文本（模板插值里不能写字面 }}，由 script 生成） */
function envRef(key: string): string {
  return `{{env.${key}}}`
}

async function refreshEnvKeys(): Promise<void> {
  try {
    envKeys.value = (await api.env.list()).keys
  } catch (error) {
    ui.toast(t('settings.toast.saveFailed'), 'danger', error instanceof Error ? error.message : String(error))
  }
}

void refreshEnvKeys()

watch(active, (key) => {
  if (key === 'env') void refreshEnvKeys()
})

/** 添加/更新变量：明文只在这一次 IPC 里出现，保存后立即从输入框抹掉 */
async function saveEnvVar(): Promise<void> {
  if (envBusy.value) return
  envBusy.value = true
  try {
    envKeys.value = (await api.env.set(envKeyInput.value.trim(), envValueInput.value)).keys
    envKeyInput.value = ''
    envValueInput.value = ''
    ui.toast(t('settings.env.saved'), 'success')
  } catch (error) {
    ui.toast(t('settings.toast.saveFailed'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    envBusy.value = false
  }
}

/** 删除变量（值传空字符串 = 删除该键） */
async function removeEnvVar(key: string): Promise<void> {
  if (envBusy.value) return
  envBusy.value = true
  try {
    envKeys.value = (await api.env.set(key, '')).keys
    ui.toast(t('settings.env.removed'), 'success')
  } catch (error) {
    ui.toast(t('settings.toast.saveFailed'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    envBusy.value = false
  }
}

/** 改名：行内编辑（同一时间只允许一行处于改名态）；值不动，主进程原子改名 */
const envRenaming = ref<string | null>(null)
const envRenameInput = ref('')

function startEnvRename(key: string): void {
  envRenaming.value = key
  envRenameInput.value = key
}

function cancelEnvRename(): void {
  envRenaming.value = null
  envRenameInput.value = ''
}

async function confirmEnvRename(): Promise<void> {
  const oldKey = envRenaming.value
  const newKey = envRenameInput.value.trim()
  if (!oldKey || envBusy.value) return
  if (newKey === oldKey) {
    cancelEnvRename()
    return
  }
  envBusy.value = true
  try {
    envKeys.value = (await api.env.rename(oldKey, newKey)).keys
    ui.toast(t('settings.env.renamed'), 'success')
    cancelEnvRename()
  } catch (error) {
    ui.toast(t('settings.toast.saveFailed'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    envBusy.value = false
  }
}

/* ---------------- MCP 服务器：把工作流暴露为外部 AI 客户端（Claude / Cursor）可调用的工具 ---------------- */

const mcpEnabled = ref(false)
const mcpPortInput = ref('')
const mcpSaving = ref(false)

const mcpStatus = computed(() => settings.appInfo?.mcp ?? null)
const mcpRunning = computed(() => Boolean(mcpStatus.value?.running))
const mcpToken = computed(() => settings.settings?.mcp?.token ?? '')
// 展示与保存必须共用同一个归一化函数：否则输入 100 时界面显示 :100、实际存 1024
const mcpEndpoint = computed(() => 'http://127.0.0.1:' + mcpPortNumber() + '/mcp')

function mcpPortNumber(): number {
  return Math.min(65535, Math.max(1024, Math.round(Number(mcpPortInput.value)) || 39315))
}

/**
 * 连接指引里的 stdio 配置示例：i18n 词条禁花括号，JSON 在这里生成。
 * 端口/令牌/桥路径全部取自当前设置，复制即可用。
 */
const stdioSnippet = computed(() => {
  const path = mcpStatus.value?.bridgePath ?? ''
  return JSON.stringify(
    {
      mcpServers: {
        flowpilot: {
          command: 'node',
          args: [path],
          env: {
            FLOWPILOT_MCP_PORT: String(mcpPortNumber()),
            FLOWPILOT_MCP_TOKEN: mcpToken.value
          }
        }
      }
    },
    null,
    2
  )
})

function syncMcpForm(): void {
  mcpEnabled.value = settings.settings?.mcp?.enabled ?? false
  mcpPortInput.value = String(settings.settings?.mcp?.port ?? 39315)
}

watch(active, (key) => {
  if (key === 'mcp') {
    syncMcpForm()
    void settings.refreshInfo()
  }
})

/** 全量提交 mcp 段；保存后刷新 appInfo 拿服务器实时状态（运行中/启动失败） */
async function saveMcp(): Promise<void> {
  mcpSaving.value = true
  try {
    const port = mcpPortNumber()
    await settings.update({
      mcp: { enabled: mcpEnabled.value, port, token: mcpToken.value }
    })
    mcpPortInput.value = String(port)
    await settings.refreshInfo()
    ui.toast(t('settings.mcp.saved'), 'success')
  } catch (error) {
    ui.toast(t('settings.toast.saveFailed'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    mcpSaving.value = false
  }
}

/** 切换启用开关即保存：服务器启停即时生效，状态徽标随 refreshInfo 回来 */
async function toggleMcp(value: boolean): Promise<void> {
  if (mcpSaving.value) return
  mcpEnabled.value = value
  await saveMcp()
}

/** 重新生成令牌：token 传空串，主进程生成并落盘，随设置广播回来 */
async function regenerateToken(): Promise<void> {
  if (mcpSaving.value) return
  mcpSaving.value = true
  try {
    const port = mcpPortNumber()
    await settings.update({ mcp: { enabled: mcpEnabled.value, port, token: '' } })
    await settings.refreshInfo()
    ui.toast(t('settings.mcp.saved'), 'success')
  } catch (error) {
    ui.toast(t('settings.toast.saveFailed'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    mcpSaving.value = false
  }
}

async function copyText(text: string, toastKey: string): Promise<void> {
  try {
    await api.clipboard.writeText(text)
    ui.toast(t(toastKey), 'success')
  } catch (error) {
    ui.toast(t('settings.toast.saveFailed'), 'danger', error instanceof Error ? error.message : String(error))
  }
}

/** 导出 stdio 连接配置为 JSON 文件（标准 mcpServers 格式，可直接导入 Claude Desktop / Cursor） */
async function exportMcpConfig(): Promise<void> {
  try {
    const res = await api.mcp.exportConfig()
    if (res.saved) ui.toast(t('settings.mcp.exported'), 'success')
  } catch (error) {
    ui.toast(t('settings.toast.saveFailed'), 'danger', error instanceof Error ? error.message : String(error))
  }
}

onMounted(async () => {
  if (!settings.ready || settings.error) await settings.load()
  if (!settings.ready && settings.error) {
    // 首次失败可能是启动竞态，自动补一次
    await settings.load()
  }
  stats.value = await api.app.stats().catch(() => null)
})

async function patch(key: string, value: unknown): Promise<void> {
  try {
    await settings.update({ [key]: value } as never)
  } catch (error) {
    ui.toast(t('settings.toast.saveFailed'), 'danger', error instanceof Error ? error.message : String(error))
  }
}

/**
 * 哪些目录必须重启才生效。
 * 只有工作空间：数据库句柄在启动时就钉在那个目录上了。
 * 浏览器目录是**立即生效**的 —— 内核解析在每次打开会话时进行。
 */
const RESTART_REQUIRED = new Set(['workspaceDir'])

async function chooseDir(key: 'workspaceDir' | 'downloadDir' | 'browserDir'): Promise<void> {
  const dir = await api.app.pickDirectory({
    title: t('settings.toast.chooseDir'),
    defaultPath: settings.settings?.[key]
  })
  if (!dir) return
  await patch(key, dir)
  if (RESTART_REQUIRED.has(key)) {
    ui.toast(t('settings.toast.dirRestart'), 'warning')
  } else {
    ui.toast(t('settings.toast.dirUpdated'), 'success')
  }
}

async function exportConfig(): Promise<void> {
  try {
    const file = await api.setting.exportFile()
    if (file) ui.toast(t('settings.toast.exported'), 'success', file)
  } catch (error) {
    // 不吞错：保存对话框 / 写盘失败要让用户看见，而不是静默 rejection
    ui.toast(
      t('settings.toast.exportFailed'),
      'danger',
      error instanceof Error ? error.message : String(error)
    )
  }
}

async function importConfig(): Promise<void> {
  try {
    const next = await api.setting.importFile()
    if (!next) return
    ui.toast(t('settings.toast.imported'), 'success')
  } catch (error) {
    // 典型失败：选了非 JSON 文件或结构不符合设置 schema —— 给出具体原因
    ui.toast(
      t('settings.toast.importFailed'),
      'danger',
      error instanceof Error ? error.message : String(error)
    )
  }
}

/* ---------------- 检查更新（M9）：handler 断链收口后的 UI 入口 ---------------- */
const updateChecking = ref(false)
const updateResult = ref<UpdateCheckResult | null>(null)

async function checkForUpdate(): Promise<void> {
  updateChecking.value = true
  try {
    // 主进程把网络/格式错误都折叠进 result.error，这里无需 try/catch
    updateResult.value = await api.app.checkUpdate()
  } finally {
    updateChecking.value = false
  }
}

function openReleasePage(): void {
  const url = updateResult.value?.url
  if (url) void api.app.openExternal(url)
}

/* ---------------- 自动更新（electron-updater + GitHub Releases） ----------------
 * 与上面的轻量检查并存：这里走完整链路（检查 → 下载 → 退出安装）。
 * 状态由主进程经 app:update:event 全量推送，reload 后用 updateStatus 恢复。
 */
import type { AppUpdateState } from '@shared/types'

const appUpdate = ref<AppUpdateState | null>(null)
let stopUpdateWatch: (() => void) | null = null

const appUpdateBusy = computed(() => {
  const s = appUpdate.value?.status
  return s === 'checking' || s === 'downloading'
})

/** 速度展示：B/s → 可读文本（MB/s 一位小数，不足 1MB/s 走 KB/s） */
function formatSpeed(bps: number): string {
  if (bps >= 1024 * 1024) return `${(bps / 1024 / 1024).toFixed(1)} MB/s`
  if (bps >= 1024) return `${Math.round(bps / 1024)} KB/s`
  return `${bps} B/s`
}

async function checkAppUpdate(): Promise<void> {
  appUpdate.value = await api.app.updateCheck()
}

async function downloadAppUpdate(): Promise<void> {
  appUpdate.value = await api.app.updateDownload()
}

/** 退出并安装：主进程 quitAndInstall() 后应用自行收尾退出 */
async function installAppUpdate(): Promise<void> {
  const ok = await api.app.updateInstall()
  if (!ok) ui.toast(t('settings.about.updateInstallFailed'), 'danger')
}

/** 徽标语义与 updateBadge 同构：supported=false 灰 / 出错红 / 下载中蓝 / 有新版橙 / 已最新绿 */
const appUpdateBadge = computed<{ tone: 'muted' | 'danger' | 'warning' | 'success' | 'running'; text: string } | null>(
  () => {
    const s = appUpdate.value
    if (!s || !s.supported) return null
    switch (s.status) {
      case 'checking':
        return { tone: 'running', text: t('settings.about.updateChecking') }
      case 'available':
        return {
          tone: 'warning',
          text: t('settings.about.badgeHasUpdate', { latest: s.version ?? '—', current: s.currentVersion })
        }
      case 'downloading': {
        const p = s.progress
        const pct = p ? ` ${p.percent}%` : ''
        return { tone: 'running', text: t('settings.about.updateDownloading') + pct }
      }
      case 'downloaded':
        return { tone: 'success', text: t('settings.about.updateDownloaded', { version: s.version ?? '—' }) }
      case 'none':
        return { tone: 'success', text: t('settings.about.badgeUpToDate', { current: s.currentVersion }) }
      case 'error':
        return { tone: 'danger', text: t('settings.about.badgeCheckFailed', { error: s.error ?? '' }) }
      default:
        return null
    }
  }
)

onMounted(async () => {
  // reload 后恢复：先查快照再订阅推送（订阅先于查询会丢一次推送间隙）
  stopUpdateWatch = onEvent(ev.appUpdate, (next) => {
    appUpdate.value = next
  })
  appUpdate.value = await api.app.updateStatus().catch(() => null)
})

/** 结果徽标：未配置=灰、出错=红、有新版=橙、已最新=绿 */
const updateBadge = computed<{ tone: 'muted' | 'danger' | 'warning' | 'success'; text: string } | null>(
  () => {
    const r = updateResult.value
    if (!r) return null
    if (!r.configured) return { tone: 'muted', text: t('settings.about.badgeNotConfigured') }
    if (r.error) return { tone: 'danger', text: t('settings.about.badgeCheckFailed', { error: r.error }) }
    if (r.hasUpdate)
      return { tone: 'warning', text: t('settings.about.badgeHasUpdate', { latest: r.latest, current: r.current }) }
    return { tone: 'success', text: t('settings.about.badgeUpToDate', { current: r.current }) }
  }
)

const nodeConcurrencyOptions = computed(() => [
  { value: '1', label: t('settings.resource.serial') },
  { value: '2', label: t('settings.resource.parallelN', { n: 2 }) },
  { value: '3', label: t('settings.resource.parallelN', { n: 3 }) },
  { value: '4', label: t('settings.resource.parallelN', { n: 4 }) },
  { value: '6', label: t('settings.resource.parallelN', { n: 6 }) },
  { value: '8', label: t('settings.resource.parallelN', { n: 8 }) }
])

const downloadSizeOptions = computed(() => [
  { value: '0', label: t('settings.resource.unlimited') },
  { value: '64', label: '64 MB' },
  { value: '256', label: '256 MB' },
  { value: '512', label: `512 MB${t('settings.resource.defaultSuffix')}` },
  { value: '1024', label: '1 GB' },
  { value: '2048', label: '2 GB' }
])

async function confirmReset(): Promise<void> {
  await settings.reset()
  setThemeMode(settings.settings?.theme ?? 'dark')
  resetOpen.value = false
  ui.toast(t('settings.reset.done'), 'neutral')
}

async function runPrune(): Promise<void> {
  busy.value = true
  try {
    const removed = await log.prune()
    ui.toast(t('settings.logs.pruned', { count: removed }), 'success')
  } finally {
    busy.value = false
  }
}

const info = computed(() => settings.appInfo)

/** 内核来源着色：自定义/自带 = 正常；系统回退 = 需要提醒；解析不到 = 阻断 */
const browserTone = computed(() => {
  switch (info.value?.browserSource) {
    case 'custom':
    case 'bundled':
      return 'success' as const
    case 'system':
      return 'warning' as const
    default:
      return 'danger' as const
  }
})

/**
 * 应用内下载/更新内核（M9 / 文档 7.1）：状态由主进程经 browser:download:event 推送，
 * 这里负责首次查询、订阅与按钮动作。下载完成后自动刷新 info，内核来源徽标跟着变。
 */
const dl = ref<BrowserDownloadStatus | null>(null)
let stopDlWatch: (() => void) | null = null

onMounted(async () => {
  dl.value = await api.browser.downloadStatus().catch(() => null)
  stopDlWatch = onEvent(ev.browserDownload, (next) => {
    dl.value = dl.value ? { ...dl.value, ...next } : (next as BrowserDownloadStatus)
    if (next.phase === 'done') void settings.refreshInfo()
  })
})
onUnmounted(() => {
  stopDlWatch?.()
  stopUpdateWatch?.()
})

/** 已装内核就是期望版本：按钮降级为修复性重装，避免用户误以为每次都要下 160MB */
const kernelUpToDate = computed(
  () => !!dl.value?.installedRevision && dl.value.installedRevision === dl.value.expectedRevision
)

const downloadButtonLabel = computed(() => {
  if (!dl.value?.installedRevision) return t('settings.playwright.downloadFresh')
  if (kernelUpToDate.value) return t('settings.playwright.downloadRepair')
  return t('settings.playwright.downloadUpdate', { revision: dl.value.expectedRevision ?? '—' })
})

async function startKernelDownload(): Promise<void> {
  dl.value = await api.browser.download('start').catch(() => dl.value)
}

async function cancelKernelDownload(): Promise<void> {
  dl.value = await api.browser.download('cancel').catch(() => dl.value)
}
</script>

<template>
  <div class="flex flex-1 min-h-0 flex-col">
    <ContextBar :title="t('settings.title')">
      <template #actions>
        <UiButton variant="secondary" size="sm" icon="download" @click="exportConfig">
          {{ t('settings.exportConfig') }}
        </UiButton>
        <UiButton variant="secondary" size="sm" icon="upload" @click="importConfig">
          {{ t('settings.importConfig') }}
        </UiButton>
      </template>
    </ContextBar>

    <!-- 设置加载失败：给错误与重试入口，而不是整页空白 -->
    <div v-if="!settings.settings && settings.error" class="flex flex-1 flex-col items-center justify-center gap-[var(--pad-panel-md)]">
      <span class="text-[13px] text-2">{{ t('settings.loadFailed', { error: settings.error }) }}</span>
      <UiButton variant="secondary" size="sm" icon="refresh" :loading="settings.loading"
        @click="settings.load()">
        {{ t('settings.retry') }}
      </UiButton>
    </div>

    <UiLoading v-else-if="!settings.settings" :text="t('settings.loading')" />

    <div v-else class="flex flex-1 min-h-0">
      <nav class="flex w-[190px] flex-none flex-col gap-[2px] border-r border-hairline surface-panel px-[8px] py-[var(--pad-panel-md)]">
        <UiButton
          v-for="item in CATEGORIES"
          :key="item.key"
          variant="bare"
          class="flex h-[36px] w-full cursor-pointer items-center gap-[8px] rounded-[var(--r-field)] bg-transparent px-[var(--pad-panel-sm)] text-left text-[12px] text-2 transition-colors duration-[var(--t-fast)] hover:bg-subtle hover:text-1"
          :class="active === item.key && 'bg-subtle font-600 text-1'"
          @click="active = item.key"
        >
          <UiIcon :name="item.icon" />
          {{ t(`settings.categories.${item.key}`) }}
        </UiButton>
      </nav>

      <div class="flex-1 min-w-0 px-[24px] pb-[40px] pt-[20px] scroll-area">
        <!-- 外观 -->
        <section v-if="active === 'appearance'" class="flex max-w-[640px] flex-col gap-[18px]">
          <h2 class="mb-[2px] text-[16px] font-600">{{ t('settings.appearance.title') }}</h2>
          <UiField :label="t('settings.appearance.language')" :hint="t('settings.appearance.languageHint')">
            <UiSegmented
              :model-value="settings.settings.locale"
              :items="localeItems"
              @update:model-value="patch('locale', $event)"
            />
          </UiField>
          <UiField :label="t('settings.appearance.themeLabel')" :hint="t('settings.appearance.themeHint')">
            <UiSegmented
              :model-value="themeMode"
              :items="themeItems"
              @update:model-value="patch('theme', $event)"
            />
          </UiField>
          <div class="grid grid-cols-3 gap-[var(--pad-panel-sm)]">
            <div class="flex flex-col gap-[var(--pad-chip)] border border-hairline rounded-[var(--r-card)] p-[var(--pad-panel-md)] !bg-black !text-white">
              <span class="text-[11px] font-600">Uber Black</span>
              <code class="font-[var(--font-mono)] text-[11px] opacity-70">#000000</code>
            </div>
            <div class="flex flex-col gap-[var(--pad-chip)] border border-hairline rounded-[var(--r-card)] p-[var(--pad-panel-md)] !bg-white !text-black">
              <span class="text-[11px] font-600">Pure White</span>
              <code class="font-[var(--font-mono)] text-[11px] opacity-70">#ffffff</code>
            </div>
            <button
              type="button"
              class="flex cursor-pointer flex-col gap-[var(--pad-chip)] border rounded-[var(--r-card)] p-[var(--pad-panel-md)] text-left transition-colors !bg-[#efefef] !text-black"
              :class="
                themeMode === 'chipGray'
                  ? 'border-[#0A0A0A]'
                  : 'border-hairline hover:border-[#BDBDBD]'
              "
              :aria-pressed="themeMode === 'chipGray'"
              @click="patch('theme', 'chipGray')"
            >
              <span class="text-[11px] font-600">Chip Gray</span>
              <code class="font-[var(--font-mono)] text-[11px] opacity-70">#efefef</code>
            </button>
          </div>
          <!-- 运行弹窗：是否显示 + 弹出位置（与数据告警共用同一自绘 toast） -->
          <div
            class="flex items-center justify-between gap-[16px] border border-hairline rounded-[var(--r-card)] bg-surface px-[var(--pad-row)] py-[var(--pad-panel-md)]"
          >
            <div class="flex min-w-0 flex-col gap-[3px]">
              <span class="text-[12px] font-500 text-1">{{ t('settings.appearance.runNotify') }}</span>
              <span class="text-[11px] text-3">{{ t('settings.appearance.runNotifyHint') }}</span>
            </div>
            <UiToggle
              :model-value="settings.settings.runNotify"
              @update:model-value="patch('runNotify', $event)"
            />
          </div>
          <UiField
            :label="t('settings.appearance.runNotifyPosition')"
            :hint="t('settings.appearance.runNotifyPositionHint')"
          >
            <UiSelect
              block
              :model-value="settings.settings.runNotifyPosition"
              :options="toastPositionItems"
              @update:model-value="patch('runNotifyPosition', $event)"
            />
          </UiField>
        </section>

        <!-- 存储位置 -->
        <section v-if="active === 'storage'" class="flex max-w-[640px] flex-col gap-[18px]">
          <h2 class="mb-[2px] text-[16px] font-600">{{ t('settings.storage.title') }}</h2>
          <UiField :label="t('settings.storage.workspace')" :hint="t('settings.storage.workspaceHint')">
            <div class="flex items-center gap-[8px]">
              <UiInput :model-value="settings.settings.workspaceDir" block readonly />
              <UiButton variant="secondary" icon="folder-open" @click="chooseDir('workspaceDir')">
                {{ t('settings.storage.choose') }}
              </UiButton>
            </div>
          </UiField>
          <UiField :label="t('settings.storage.download')" :hint="t('settings.storage.downloadHint')">
            <div class="flex items-center gap-[8px]">
              <UiInput :model-value="settings.settings.downloadDir" block readonly />
              <UiButton variant="secondary" icon="folder-open" @click="chooseDir('downloadDir')">
                {{ t('settings.storage.choose') }}
              </UiButton>
            </div>
          </UiField>
          <UiField :label="t('settings.storage.browser')" :hint="t('settings.storage.browserHint')">
            <div class="flex items-center gap-[8px]">
              <UiInput :model-value="settings.settings.browserDir" block readonly />
              <UiButton variant="secondary" icon="folder-open" @click="chooseDir('browserDir')">
                {{ t('settings.storage.choose') }}
              </UiButton>
            </div>
          </UiField>
          <UiField :label="t('settings.storage.database')" :hint="t('settings.storage.databaseHint')">
            <UiMono :text="info?.dbPath ?? ''" copyable />
          </UiField>
        </section>

        <!-- 资源限额 -->
        <section v-if="active === 'resource'" class="flex max-w-[640px] flex-col gap-[18px]">
          <h2 class="mb-[2px] text-[16px] font-600">{{ t('settings.resource.title') }}</h2>
          <!-- 专家模式开关：关闭（默认）时隐藏并发/节奏等高级参数，界面保持简单 -->
          <div
            class="flex items-center justify-between gap-[16px] border border-hairline rounded-[var(--r-card)] bg-surface px-[var(--pad-row)] py-[var(--pad-panel-md)]"
          >
            <div class="flex min-w-0 flex-col gap-[3px]">
              <span class="text-[12px] font-500 text-1">{{ t('settings.resource.expertMode') }}</span>
              <span class="text-[11px] text-3">{{ t('settings.resource.expertModeHint') }}</span>
            </div>
            <UiToggle
              :model-value="settings.settings.expertMode"
              @update:model-value="patch('expertMode', $event)"
            />
          </div>
          <UiField :label="t('settings.resource.maxRuns')" :hint="t('settings.resource.maxRunsHint')">
            <UiInput
              type="number"
              block
              :model-value="settings.settings.maxConcurrentRuns"
              @update:model-value="patch('maxConcurrentRuns', Number($event))"
            />
          </UiField>
          <template v-if="settings.settings.expertMode">
            <UiField
              :label="t('settings.resource.concurrency')"
              :hint="t('settings.resource.concurrencyHint')"
            >
              <UiSelect
                block
                :model-value="String(settings.settings.maxNodeConcurrency)"
                :options="nodeConcurrencyOptions"
                @update:model-value="patch('maxNodeConcurrency', Number($event))"
              />
            </UiField>
            <UiField
              :label="t('settings.resource.nodeInterval')"
              :hint="t('settings.resource.nodeIntervalHint')"
            >
              <UiInput
                type="number"
                block
                :model-value="settings.settings.nodeIntervalMs"
                @update:model-value="patch('nodeIntervalMs', Math.max(0, Number($event) || 0))"
              />
            </UiField>
            <UiField
              :label="t('settings.resource.loopInterval')"
              :hint="t('settings.resource.loopIntervalHint')"
            >
              <UiInput
                type="number"
                block
                :model-value="settings.settings.loopIntervalMs"
                @update:model-value="patch('loopIntervalMs', Math.max(0, Number($event) || 0))"
              />
            </UiField>
          </template>
          <UiField
            :label="t('settings.resource.memoryLimit')"
            :hint="t('settings.resource.memoryLimitHint')"
          >
            <UiSelect
              block
              :model-value="String(settings.settings.memoryLimitMb)"
              :options="memoryLimitOptions"
              @update:model-value="patch('memoryLimitMb', Number($event))"
            />
          </UiField>
          <UiField :label="t('settings.resource.policy')" :hint="t('settings.resource.policyHint')">
            <UiSelect
              block
              :model-value="settings.settings.memoryPolicy"
              :options="memoryPolicyOptions"
              @update:model-value="patch('memoryPolicy', $event)"
            />
          </UiField>
          <UiField
            :label="t('settings.resource.downloadSize')"
            :hint="t('settings.resource.downloadSizeHint')"
          >
            <UiSelect
              block
              :model-value="String(settings.settings.maxDownloadSizeMb)"
              :options="downloadSizeOptions"
              @update:model-value="patch('maxDownloadSizeMb', Number($event))"
            />
          </UiField>
        </section>

        <!-- Playwright -->
        <section v-if="active === 'playwright'" class="flex max-w-[640px] flex-col gap-[18px]">
          <h2 class="mb-[2px] text-[16px] font-600">{{ t('settings.playwright.title') }}</h2>
          <div class="flex items-center justify-between gap-[16px] border border-hairline rounded-[var(--r-card)] bg-surface px-[var(--pad-row)] py-[var(--pad-panel-md)]">
            <div class="flex min-w-0 flex-col gap-[3px]">
              <span class="text-[12px] font-500 text-1">{{ t('settings.playwright.headless') }}</span>
              <span class="text-[11px] text-3">{{ t('settings.playwright.headlessHint') }}</span>
            </div>
            <UiToggle
              :model-value="settings.settings.headless"
              @update:model-value="patch('headless', $event)"
            />
          </div>
          <UiField :label="t('settings.playwright.timeout')" :hint="t('settings.playwright.timeoutHint')">
            <UiInput
              type="number"
              block
              :model-value="settings.settings.defaultTimeoutMs"
              @update:model-value="patch('defaultTimeoutMs', Number($event))"
            />
          </UiField>

          <div class="flex flex-col gap-[var(--pad-panel-sm)] border border-hairline rounded-[var(--r-card)] bg-surface p-[var(--pad-panel)]">
            <div class="flex min-w-0 items-center justify-between gap-[var(--pad-panel-md)]">
              <span class="text-[11px] text-2">{{ t('settings.playwright.currentKernel') }}</span>
              <UiBadge :tone="browserTone" size="sm">{{ info?.browserLabel ?? '—' }}</UiBadge>
            </div>
            <div class="flex min-w-0 items-center justify-between gap-[var(--pad-panel-md)]">
              <span class="text-[11px] text-2">{{ t('settings.playwright.executable') }}</span>
              <UiMono :text="info?.browserPath ?? t('settings.playwright.unresolved')" copyable />
            </div>
            <div class="flex min-w-0 items-center justify-between gap-[var(--pad-panel-md)]">
              <span class="text-[11px] text-2">{{ t('settings.playwright.coreVersion') }}</span>
              <UiBadge tone="muted" size="sm">{{ info?.playwrightVersion ?? '—' }}</UiBadge>
            </div>
            <div class="flex min-w-0 items-center justify-between gap-[var(--pad-panel-md)]">
              <span class="text-[11px] text-2">{{ t('settings.playwright.bundledChromiumFull') }}</span>
              <UiBadge :tone="info?.chromiumInstalled ? 'success' : 'muted'" size="sm">
                {{ info?.chromiumInstalled ? t('settings.playwright.revision', { revision: info?.chromiumRevision }) : t('settings.playwright.notInstalled') }}
              </UiBadge>
            </div>
            <div class="flex min-w-0 items-center justify-between gap-[var(--pad-panel-md)]">
              <span class="text-[11px] text-2">{{ t('settings.playwright.dirKernel') }}</span>
              <UiBadge :tone="dl?.installedRevision ? 'success' : 'muted'" size="sm">
                {{ dl?.installedRevision ? t('settings.playwright.revision', { revision: dl.installedRevision }) : t('settings.playwright.notInstalled') }}
              </UiBadge>
            </div>

            <!-- 下载 / 更新（M9）：官方源下载到浏览器目录，完成后新会话立即使用 -->
            <div class="mt-[2px] flex flex-col gap-[8px] border-t border-hairline pt-[var(--pad-panel-sm)]">
              <div class="flex min-w-0 items-center justify-between gap-[var(--pad-panel-md)]">
                <div class="flex min-w-0 flex-col gap-[2px]">
                  <span class="text-[12px] font-500 text-1">{{ t('settings.playwright.downloadTitle') }}</span>
                  <span class="text-[11px] text-3">
                    {{ t('settings.playwright.downloadHint', { revision: dl?.expectedRevision ?? '—' }) }}
                  </span>
                </div>
                <UiButton
                  v-if="dl?.phase !== 'downloading'"
                  variant="secondary"
                  size="sm"
                  @click="startKernelDownload"
                >
                  {{ downloadButtonLabel }}
                </UiButton>
                <UiButton v-else variant="secondary" size="sm" @click="cancelKernelDownload">
                  {{ t('settings.playwright.cancel') }}
                </UiButton>
              </div>

              <div v-if="dl?.phase === 'downloading'" class="flex flex-col gap-[4px]">
                <UiMeter :value="dl.percent" :max="100" tone="running" :height="5" />
                <span class="text-[11px] tabular text-3">
                  {{ dl.message }}{{ dl.percent > 0 ? `（${dl.percent}%）` : '' }}
                </span>
              </div>
              <span
                v-else-if="dl?.phase === 'failed'"
                class="text-[11px] leading-[1.6] text-[var(--state-danger)]"
              >
                {{ t('settings.playwright.downloadFailedHint', { error: dl.error }) }}
              </span>
              <span
                v-else-if="dl?.phase === 'done'"
                class="text-[11px] text-[var(--state-success)]"
              >
                {{ t('settings.playwright.downloadDone') }}
              </span>
            </div>

            <UiMono v-if="dl?.installDir" :text="dl.installDir" copyable />

            <p class="m-0 text-[11px] leading-[1.6] text-3">
              {{ t('settings.playwright.kernelNote') }}
            </p>
          </div>
        </section>

        <!-- 脚本环境：展示脚本沙箱内置的工具库白名单 -->
        <section v-if="active === 'sandbox'" class="flex max-w-[640px] flex-col gap-[18px]">
          <h2 class="mb-[2px] text-[16px] font-600">{{ t('settings.sandbox.title') }}</h2>
          <p class="m-0 text-[12px] text-3">{{ t('settings.sandbox.libsHint') }}</p>
          <div class="overflow-hidden border border-hairline rounded-[var(--r-card)]">
            <div class="grid grid-cols-[110px_110px_80px_1fr] gap-x-[var(--pad-panel-md)] border-b border-hairline bg-[var(--surface-sunken)] px-[var(--pad-row)] py-[8px] text-[11px] font-500 text-3">
              <span>{{ t('settings.sandbox.columns.globalName') }}</span>
              <span>{{ t('settings.sandbox.columns.package') }}</span>
              <span>{{ t('settings.sandbox.columns.version') }}</span>
              <span>{{ t('settings.sandbox.columns.description') }}</span>
            </div>
            <div
              v-for="lib in info?.sandboxLibs ?? []"
              :key="lib.name"
              class="grid grid-cols-[110px_110px_80px_1fr] items-center gap-x-[var(--pad-panel-md)] border-b border-hairline px-[var(--pad-row)] py-[var(--pad-panel-sm)] text-[12px] last:border-b-0"
            >
              <UiMono :text="lib.globalName" />
              <span class="text-2">{{ lib.name }}</span>
              <span class="font-[var(--font-mono)] text-[11px] text-3">{{ lib.version || '—' }}</span>
              <span class="min-w-0 break-words text-[11px] leading-[1.5] text-3">{{ t(`settings.sandbox.desc${lib.name[0].toUpperCase()}${lib.name.slice(1)}`) }}</span>
            </div>
          </div>
          <p class="m-0 text-[11px] leading-[1.6] text-3">{{ t('settings.sandbox.safetyNote') }}</p>
        </section>

        <!-- AI 服务（P2）：选择器修复的 LLM 兜底，OpenAI 兼容端点 -->
        <section v-if="active === 'ai'" class="flex max-w-[640px] flex-col gap-[18px]">
          <h2 class="mb-[2px] text-[16px] font-600">{{ t('settings.ai.title') }}</h2>
          <p class="m-0 text-[12px] leading-[1.6] text-3">{{ t('settings.ai.intro') }}</p>
          <UiField :label="t('settings.ai.baseUrl')" :hint="t('settings.ai.baseUrlHint')">
            <UiInput
              v-model="aiBaseUrl"
              mono
              block
              :placeholder="t('settings.ai.baseUrlPlaceholder')"
            />
          </UiField>
          <UiField :label="t('settings.ai.model')">
            <div class="flex items-center gap-[8px]">
              <UiInput v-model="aiModel" mono block placeholder="gpt-4o-mini" />
              <UiButton
                variant="secondary"
                icon="plus"
                :disabled="!aiModel.trim() || aiModels.includes(aiModel.trim())"
                :title="t('settings.ai.addModel')"
                @click="addCurrentModel"
              >
                {{ t('settings.ai.addModel') }}
              </UiButton>
            </div>
            <!-- 模型清单：点选即保存生效；空清单时给常用预设引导 -->
            <div class="mt-[8px] flex flex-wrap items-center gap-[var(--pad-chip)]">
              <template v-if="aiModels.length">
                <span
                  v-for="m in aiModels"
                  :key="m"
                  class="group inline-flex cursor-pointer items-center gap-[var(--pad-chip)] rounded-full border px-[11px] py-[5px] text-[12px] leading-none transition-colors"
                  :class="
                    m === aiModel.trim()
                      ? 'border-[color-mix(in_srgb,var(--state-success)_45%,transparent)] bg-[var(--state-success-tint)] text-[var(--state-success-text)]'
                      : 'border-[var(--border-default)] bg-[var(--surface-panel)] text-slate-500 hover:bg-[var(--surface-hover)]'
                  "
                  role="button"
                  @click="pickModel(m)"
                >
                  <span class="max-w-[220px] truncate">{{ m }}</span>
                  <span
                    class="inline-flex text-[var(--text-tertiary)] hover:text-red-500"
                    role="button"
                    :title="t('settings.ai.removeModel')"
                    @click.stop="removeModel(m)"
                  >
                    <UiIcon name="times" size="11" />
                  </span>
                </span>
              </template>
              <template v-else>
                <span
                  v-for="m in MODEL_PRESETS"
                  :key="m"
                  class="inline-flex cursor-pointer items-center gap-[5px] rounded-full border border-dashed border-[var(--border-default)] px-[11px] py-[5px] text-[12px] leading-none text-slate-400 transition-colors hover:border-[color-mix(in_srgb,var(--state-success)_40%,transparent)] hover:text-[var(--state-success-text)]"
                  role="button"
                  @click="pickModel(m)"
                >
                  {{ m }}
                  <UiIcon name="plus" size="11" />
                </span>
              </template>
            </div>
            <p class="m-0 mt-[var(--pad-chip)] text-[11px] leading-[1.6] text-3">{{ t('settings.ai.modelListHint') }}</p>
          </UiField>
          <UiField :label="t('settings.ai.apiKey')">
            <div class="flex items-center gap-[8px]">
              <UiInput
                v-model="aiApiKeyInput"
                type="password"
                block
                :placeholder="
                  aiModelHasKey ? t('settings.ai.apiKeySetPlaceholder') : t('settings.ai.apiKeyPlaceholder')
                "
              />
              <UiBadge :tone="aiModelHasKey ? 'success' : 'neutral'" size="sm">
                {{
                  aiModelHasKey
                    ? t('settings.ai.keyPerModel')
                    : aiHasGlobalKey
                      ? t('settings.ai.keyGlobalFallback')
                      : t('settings.ai.keyMissing')
                }}
              </UiBadge>
            </div>
          </UiField>
          <p class="m-0 text-[11px] leading-[1.6] text-3">{{ t('settings.ai.encryptedHint') }}</p>
          <div class="flex items-center gap-[8px]">
            <UiButton variant="primary" size="sm" icon="check" :loading="aiSaving" @click="saveAi()">
              {{ t('settings.ai.save') }}
            </UiButton>
            <UiButton variant="secondary" size="sm" :loading="aiTesting" @click="testAi">
              {{ t('settings.ai.testConnection') }}
            </UiButton>
            <UiButton
              v-if="aiModelHasKey || aiHasGlobalKey"
              variant="danger"
              size="sm"
              icon="eraser"
              :loading="aiSaving"
              @click="saveAi(true)"
            >
              {{ t('settings.ai.clearKey') }}
            </UiButton>
          </div>
          <p
            v-if="aiTestResult"
            class="m-0 font-[var(--font-mono)] text-[11px] leading-[1.6]"
            :class="aiTestResult.ok ? 'text-[var(--state-success-text)]' : 'text-[var(--state-danger-text)]'"
          >
            {{ aiTestResult.text }}
          </p>
        </section>

        <!-- 飞书应用机器人：报告/告警/快照私聊推个人的统一凭据 -->
        <section v-if="active === 'feishu'" class="flex max-w-[640px] flex-col gap-[18px]">
          <h2 class="mb-[2px] text-[16px] font-600">{{ t('settings.feishu.title') }}</h2>
          <p class="m-0 text-[12px] leading-[1.6] text-3">{{ t('settings.feishu.intro') }}</p>
          <div
            class="flex items-center justify-between gap-[16px] border border-hairline rounded-[var(--r-card)] bg-surface px-[var(--pad-row)] py-[var(--pad-panel-md)]"
          >
            <div class="flex min-w-0 flex-col gap-[2px]">
              <span class="text-[12px] font-500 text-1">{{ t('settings.feishu.enabled') }}</span>
              <span class="text-[11px] text-3">{{ t('settings.feishu.enabledHint') }}</span>
            </div>
            <UiToggle
              v-model="feishuEnabled"
              :label="t('settings.feishu.enabled')"
              :disabled="feishuSaving"
            />
          </div>
          <UiField :label="t('settings.feishu.appId')" :hint="t('settings.feishu.appIdHint')">
            <UiInput v-model="feishuAppId" mono block :placeholder="t('settings.feishu.appIdPlaceholder')" />
          </UiField>
          <UiField :label="t('settings.feishu.appSecret')">
            <div class="flex items-center gap-[8px]">
              <UiInput
                v-model="feishuSecretInput"
                type="password"
                block
                :placeholder="
                  feishuHasSecret ? t('settings.feishu.secretSetPlaceholder') : t('settings.feishu.secretPlaceholder')
                "
              />
              <UiBadge :tone="feishuHasSecret ? 'success' : 'neutral'" size="sm">
                {{ feishuHasSecret ? t('settings.feishu.secretConfigured') : t('settings.feishu.secretMissing') }}
              </UiBadge>
            </div>
          </UiField>
          <p class="m-0 text-[11px] leading-[1.6] text-3">{{ t('settings.feishu.encryptedHint') }}</p>
          <p class="m-0 text-[11px] leading-[1.6] text-3">{{ t('settings.feishu.scopeHint') }}</p>
          <div class="flex items-center gap-[8px]">
            <UiButton variant="primary" size="sm" icon="check" :loading="feishuSaving" @click="saveFeishu()">
              {{ t('settings.feishu.save') }}
            </UiButton>
            <UiButton variant="secondary" size="sm" :loading="feishuTesting" @click="testFeishu">
              {{ t('settings.feishu.test') }}
            </UiButton>
            <UiButton
              v-if="feishuHasSecret"
              variant="danger"
              size="sm"
              icon="eraser"
              :loading="feishuSaving"
              @click="saveFeishu(true)"
            >
              {{ t('settings.feishu.clearSecret') }}
            </UiButton>
          </div>
          <p
            v-if="feishuTestResult"
            class="m-0 font-[var(--font-mono)] text-[11px] leading-[1.6]"
            :class="feishuTestResult.ok ? 'text-[var(--state-success-text)]' : 'text-[var(--state-danger-text)]'"
          >
            {{ feishuTestResult.text }}
          </p>
        </section>

        <!-- 数据分析 Agent：数据源访问权限（默认拒绝；Agent 只能读这里授权 ∩ 用户引用的数据源） -->
        <section v-if="active === 'dataAgent'" class="flex max-w-[640px] flex-col gap-[18px]">
          <h2 class="mb-[2px] text-[16px] font-600">{{ t('settings.dataAgent.title') }}</h2>
          <p class="m-0 text-[12px] leading-[1.6] text-3">{{ t('settings.dataAgent.intro') }}</p>
          <div
            class="flex items-center justify-between gap-[16px] border border-hairline rounded-[var(--r-card)] bg-surface px-[var(--pad-row)] py-[var(--pad-panel-md)]"
          >
            <div class="flex min-w-0 flex-col gap-[3px]">
              <span class="text-[12px] font-500 text-1">{{ t('settings.dataAgent.allowAll') }}</span>
              <span class="text-[11px] text-3">{{ t('settings.dataAgent.allowAllHint') }}</span>
            </div>
            <UiToggle
              :model-value="dataAgentAllowAll"
              :disabled="dataAgentSaving"
              @update:model-value="toggleAllowAll"
            />
          </div>
          <UiField
            v-if="!dataAgentAllowAll"
            :label="t('settings.dataAgent.whitelist')"
            :hint="t('settings.dataAgent.whitelistHint')"
          >
            <div
              v-if="dataSources.length"
              class="overflow-hidden border border-hairline rounded-[var(--r-card)]"
            >
              <label
                v-for="source in dataSources"
                :key="source.id"
                class="flex cursor-pointer items-center gap-[10px] border-b border-hairline px-[var(--pad-row)] py-[9px] last:border-b-0"
              >
                <input
                  type="checkbox"
                  class="cursor-pointer"
                  :checked="dataAgentIds.includes(source.id)"
                  :disabled="dataAgentSaving"
                  @change="toggleDataSource(source.id, ($event.target as HTMLInputElement).checked)"
                />
                <span class="min-w-0 flex-1 truncate text-[12px] text-1">{{ source.name }}</span>
                <UiBadge tone="neutral" size="sm">{{ source.type }}</UiBadge>
              </label>
            </div>
            <p v-else class="m-0 text-[11px] leading-[1.6] text-3">
              {{ t('settings.dataAgent.noDataSources') }}
            </p>
          </UiField>
          <p class="m-0 text-[11px] leading-[1.6] text-3">{{ t('settings.dataAgent.readonlyNote') }}</p>
        </section>

        <!-- 全局变量：应用级环境变量，safeStorage 加密落盘，节点配置里以 {{env.变量名}} 引用 -->
        <section v-if="active === 'env'" class="flex max-w-[640px] flex-col gap-[18px]">
          <h2 class="mb-[2px] text-[16px] font-600">{{ t('settings.env.title') }}</h2>
          <p class="m-0 text-[12px] leading-[1.6] text-3">{{ t('settings.env.intro') }}</p>

          <!-- 已保存的变量：只显示变量名，值加密后不可查看 -->
          <div v-if="envKeys.length" class="overflow-hidden border border-hairline rounded-[var(--r-card)]">
            <div
              v-for="key in envKeys"
              :key="key"
              class="flex items-center gap-[var(--pad-panel-sm)] border-b border-hairline px-[var(--pad-row)] py-[9px] last:border-b-0"
            >
              <!-- 改名态：输入框 + 保存/取消；值加密在主进程，改名原子完成 -->
              <template v-if="envRenaming === key">
                <UiInput
                  v-model="envRenameInput"
                  mono
                  block
                  class="flex-1"
                  :placeholder="t('settings.env.keyPlaceholder')"
                  :disabled="envBusy"
                  @enter="confirmEnvRename"
                />
                <UiButton variant="primary" size="sm" :disabled="envBusy" @click="confirmEnvRename">
                  {{ t('common.save') }}
                </UiButton>
                <UiButton variant="bare" size="sm" :disabled="envBusy" @click="cancelEnvRename">
                  {{ t('common.cancel') }}
                </UiButton>
              </template>
              <template v-else>
                <code class="font-[var(--font-mono)] text-[12px] text-1">{{ key }}</code>
                <UiBadge tone="success" size="sm">{{ t('settings.env.configured') }}</UiBadge>
                <span class="min-w-0 flex-1 truncate font-[var(--font-mono)] text-[11px] text-3">
                  {{ envRef(key) }}
                </span>
                <UiButton variant="bare" size="sm" icon="pencil" :title="t('common.edit')" :disabled="envBusy" @click="startEnvRename(key)">
                </UiButton>
                <UiButton variant="bare" size="sm" icon="eraser" :title="t('common.delete')" :disabled="envBusy" @click="removeEnvVar(key)">
                </UiButton>
              </template>
            </div>
          </div>
          <p v-else class="m-0 text-[12px] text-3">{{ t('settings.env.empty') }}</p>

          <UiField :label="t('settings.env.addLabel')" :hint="t('settings.env.keyHint')">
            <div class="flex flex-col gap-[8px]">
              <UiInput v-model="envKeyInput" mono block :placeholder="t('settings.env.keyPlaceholder')" />
              <div class="flex items-center gap-[8px]">
                <UiInput
                  v-model="envValueInput"
                  type="password"
                  block
                  :placeholder="t('settings.env.valuePlaceholder')"
                />
                <UiButton
                  variant="primary"
                  icon="check"
                  :loading="envBusy"
                  :disabled="!envKeyInput.trim()"
                  @click="saveEnvVar"
                >
                  {{ t('settings.env.save') }}
                </UiButton>
              </div>
            </div>
          </UiField>
          <p class="m-0 text-[11px] leading-[1.6] text-3">{{ t('settings.env.note') }}</p>
        </section>

        <!-- MCP 服务器：把工作流暴露为外部 AI 客户端（Claude / Cursor）可调用的工具 -->
        <section v-if="active === 'mcp'" class="flex max-w-[640px] flex-col gap-[18px]">
          <h2 class="mb-[2px] text-[16px] font-600">{{ t('settings.mcp.title') }}</h2>
          <p class="m-0 text-[12px] leading-[1.6] text-3">{{ t('settings.mcp.intro') }}</p>

          <div class="flex items-center gap-[var(--pad-panel-sm)]">
            <UiToggle :model-value="mcpEnabled" :disabled="mcpSaving" @update:model-value="toggleMcp" />
            <span class="text-[13px]">{{ t('settings.mcp.enabled') }}</span>
            <UiBadge v-if="!mcpEnabled" size="sm">{{ t('settings.mcp.statusDisabled') }}</UiBadge>
            <UiBadge v-else-if="mcpRunning" tone="success" size="sm">{{ t('settings.mcp.statusRunning') }}</UiBadge>
            <UiBadge v-else-if="mcpStatus?.error" tone="danger" size="sm">{{ t('settings.mcp.statusError') }}</UiBadge>
            <UiBadge v-else tone="warning" size="sm">{{ t('settings.mcp.statusPending') }}</UiBadge>
          </div>
          <p
            v-if="mcpEnabled && mcpStatus?.error"
            class="m-0 font-[var(--font-mono)] text-[11px] leading-[1.6] text-[var(--state-danger-text)]"
          >
            {{ mcpStatus.error }}
          </p>

          <UiField :label="t('settings.mcp.endpoint')" :hint="t('settings.mcp.endpointHint')">
            <div class="flex items-center gap-[8px]">
              <UiInput :model-value="mcpEndpoint" mono block readonly />
              <UiButton variant="secondary" icon="copy" @click="copyText(mcpEndpoint, 'settings.mcp.copied')">
                {{ t('settings.mcp.copy') }}
              </UiButton>
            </div>
          </UiField>

          <UiField :label="t('settings.mcp.token')" :hint="t('settings.mcp.tokenHint')">
            <div class="flex items-center gap-[8px]">
              <UiInput :model-value="mcpToken" mono block readonly />
              <UiButton variant="secondary" icon="copy" @click="copyText(mcpToken, 'settings.mcp.copied')">
                {{ t('settings.mcp.copy') }}
              </UiButton>
              <UiButton
                variant="secondary"
                icon="undo"
                :loading="mcpSaving"
                :title="t('settings.mcp.regenerate')"
                @click="regenerateToken"
              >
                {{ t('settings.mcp.regenerate') }}
              </UiButton>
            </div>
          </UiField>

          <UiField :label="t('settings.mcp.port')" :hint="t('settings.mcp.portHint')">
            <UiInput v-model="mcpPortInput" type="number" block />
          </UiField>

          <div class="flex items-center gap-[8px]">
            <UiButton variant="primary" icon="check" :loading="mcpSaving" @click="saveMcp">
              {{ t('settings.mcp.save') }}
            </UiButton>
          </div>

          <div class="flex flex-col gap-[var(--pad-panel-sm)] rounded-[var(--r-card)] border border-hairline p-[var(--pad-row)]">
            <p class="m-0 text-[12px] font-600">{{ t('settings.mcp.connectTitle') }}</p>
            <p class="m-0 text-[12px] leading-[1.6] text-3">{{ t('settings.mcp.connectHttp') }}</p>
            <p class="m-0 text-[12px] leading-[1.6] text-3">{{ t('settings.mcp.connectStdio') }}</p>
            <div class="flex items-start gap-[8px]">
              <pre
                class="m-0 min-w-0 flex-1 overflow-auto rounded-[var(--r-field)] bg-[var(--surface-inset)] p-[var(--pad-panel-sm)] font-[var(--font-mono)] text-[11px] leading-[1.6] text-2"
              >{{ stdioSnippet }}</pre>
              <div class="flex flex-col gap-[8px]">
                <UiButton variant="secondary" icon="copy" @click="copyText(stdioSnippet, 'settings.mcp.copied')">
                  {{ t('settings.mcp.copy') }}
                </UiButton>
                <UiButton variant="secondary" icon="download" @click="exportMcpConfig">
                  {{ t('settings.mcp.export') }}
                </UiButton>
              </div>
            </div>
            <p class="m-0 text-[11px] leading-[1.6] text-3">{{ t('settings.mcp.toolsHint') }}</p>
          </div>
        </section>

        <!-- 日志 -->
        <section v-if="active === 'logs'" class="flex max-w-[640px] flex-col gap-[18px]">
          <h2 class="mb-[2px] text-[16px] font-600">{{ t('settings.logs.title') }}</h2>
          <UiField :label="t('settings.logs.days')" :hint="t('settings.logs.daysHint')">
            <UiInput
              type="number"
              block
              :model-value="settings.settings.logRetentionDays"
              @update:model-value="patch('logRetentionDays', Number($event))"
            />
          </UiField>
          <UiField :label="t('settings.logs.count')" :hint="t('settings.logs.countHint')">
            <UiInput
              type="number"
              block
              :model-value="settings.settings.logRetentionCount"
              @update:model-value="patch('logRetentionCount', Number($event))"
            />
          </UiField>
          <div class="flex items-center gap-[8px]">
            <UiButton variant="secondary" icon="eraser" :loading="busy" @click="runPrune">
              {{ t('settings.logs.pruneNow') }}
            </UiButton>
            <UiButton variant="danger" icon="undo" @click="resetOpen = true">
              {{ t('settings.logs.resetDefaults') }}
            </UiButton>
          </div>
        </section>

        <!-- 关于 -->
        <section v-if="active === 'about'" class="flex max-w-[640px] flex-col gap-[18px]">
          <h2 class="mb-[2px] text-[16px] font-600">{{ t('settings.about.title') }}</h2>
          <div class="grid gap-x-[16px] gap-y-[var(--pad-panel-md)] grid-cols-[repeat(auto-fit,minmax(180px,1fr))] [&_dd]:mt-[4px] [&_dd]:text-[12px] [&_dd]:text-1 [&_dt]:text-[11px] [&_dt]:font-500 [&_dt]:text-3">
            <div><dt>{{ t('settings.about.appVersion') }}</dt><dd>{{ info?.appVersion ?? '—' }}</dd></div>
            <div><dt>Electron</dt><dd>{{ info?.electronVersion ?? '—' }}</dd></div>
            <div><dt>Chromium</dt><dd>{{ info?.chromeVersion ?? '—' }}</dd></div>
            <div><dt>Node</dt><dd>{{ info?.nodeVersion ?? '—' }}</dd></div>
            <div><dt>{{ t('settings.about.platform') }}</dt><dd>{{ info?.platform }} / {{ info?.arch }}</dd></div>
            <div>
              <dt>{{ t('settings.about.encryption') }}</dt>
              <dd class="flex flex-col gap-[4px]">
                <div>
                  <UiBadge :tone="info?.encryptionAvailable ? 'success' : 'warning'" size="sm">
                    {{ info?.encryptionAvailable ? t('settings.about.keychainAvailable') : t('settings.about.degraded') }}
                  </UiBadge>
                </div>
                <!-- 降级后果说明（Linux 无钥匙串场景）：密码不落盘、快照明文但权限收紧 -->
                <span v-if="!info?.encryptionAvailable" class="text-[11px] leading-[1.5] text-3">
                  {{ t('settings.about.degradedHint') }}
                </span>
              </dd>
            </div>
          </div>

          <!-- 检查更新（M9）：配置更新源 + 一键检查，结果就地展示 -->
          <div class="flex flex-col gap-[var(--pad-panel-sm)] border border-hairline rounded-[var(--r-card)] bg-surface p-[var(--pad-panel)]">
            <div class="flex min-w-0 items-center justify-between gap-[var(--pad-panel-md)]">
              <div class="flex min-w-0 flex-col gap-[2px]">
                <span class="text-[12px] font-500 text-1">{{ t('settings.about.checkUpdateTitle') }}</span>
                <span class="text-[11px] text-3">{{ t('settings.about.checkUpdateHint') }}</span>
              </div>
              <UiButton size="sm" icon="refresh" :loading="updateChecking" @click="checkForUpdate">
                {{ t('settings.about.checkNow') }}
              </UiButton>
            </div>
            <UiField :label="t('settings.about.feedUrl')">
              <UiInput
                :model-value="settings.settings.updateFeedUrl"
                placeholder="https://github.com/owner/repo"
                @update:model-value="patch('updateFeedUrl', $event)"
              />
            </UiField>
            <div v-if="updateBadge" class="flex min-w-0 items-center justify-between gap-[var(--pad-panel-md)]">
              <UiBadge :tone="updateBadge.tone" size="sm">{{ updateBadge.text }}</UiBadge>
              <UiButton
                v-if="updateResult?.hasUpdate && updateResult.url"
                variant="bare"
                size="sm"
                class="underline underline-offset-[3px]"
                @click="openReleasePage"
              >
                {{ t('settings.about.openDownloadPage') }}
              </UiButton>
            </div>
          </div>

          <!-- 自动更新（electron-updater + GitHub Releases）：完整链路 下载→重启安装。
               supported=false（开发态 / 未配置发布通道）时整卡折叠，只保留上面的轻量检查。 -->
          <div v-if="appUpdate?.supported" class="flex flex-col gap-[var(--pad-panel-sm)] border border-hairline rounded-[var(--r-card)] bg-surface p-[var(--pad-panel)]">
            <div class="flex min-w-0 items-center justify-between gap-[var(--pad-panel-md)]">
              <div class="flex min-w-0 flex-col gap-[2px]">
                <span class="text-[12px] font-500 text-1">{{ t('settings.about.autoUpdateTitle') }}</span>
                <span class="text-[11px] text-3">{{ t('settings.about.autoUpdateHint') }}</span>
              </div>
              <UiButton size="sm" icon="sync" :loading="appUpdateBusy" @click="checkAppUpdate">
                {{ t('settings.about.checkNow') }}
              </UiButton>
            </div>

            <div v-if="appUpdateBadge" class="flex min-w-0 items-center justify-between gap-[var(--pad-panel-md)]">
              <UiBadge :tone="appUpdateBadge.tone" size="sm">{{ appUpdateBadge.text }}</UiBadge>
              <UiButton
                v-if="appUpdate?.status === 'available' && appUpdate.version"
                variant="bare"
                size="sm"
                class="underline underline-offset-[3px]"
                @click="openReleasePage"
              >
                {{ t('settings.about.openReleasePage') }}
              </UiButton>
            </div>

            <!-- 下载进度：主进程 download-progress 事件节流推送 -->
            <div v-if="appUpdate.status === 'downloading' && appUpdate.progress" class="flex flex-col gap-[var(--pad-chip)]">
              <UiMeter :value="appUpdate.progress.percent" :max="100" :height="4" tone="running" />
              <div class="flex items-center justify-between text-[11px] text-3">
                <span>
                  {{ t('settings.about.updateProgressDetail', {
                    transferred: appUpdate.progress.transferredMb,
                    total: appUpdate.progress.totalMb
                  }) }}
                </span>
                <span class="font-[var(--font-mono)]">{{ formatSpeed(appUpdate.progress.bytesPerSecond) }}</span>
              </div>
            </div>

            <!-- 动作区：available → 下载并安装；downloaded → 重启安装 -->
            <div v-if="appUpdate.status === 'available'" class="flex items-center gap-[8px]">
              <UiButton size="sm" icon="download" @click="downloadAppUpdate">
                {{ t('settings.about.updateDownloadNow') }}
              </UiButton>
              <span v-if="appUpdate.notes" class="min-w-0 flex-1 truncate text-[11px] text-3" :title="appUpdate.notes">
                {{ appUpdate.notes }}
              </span>
            </div>
            <div v-if="appUpdate.status === 'downloaded'" class="flex items-center gap-[8px]">
              <UiButton size="sm" icon="power-off" @click="installAppUpdate">
                {{ t('settings.about.updateRestartInstall') }}
              </UiButton>
              <span class="min-w-0 flex-1 text-[11px] text-3">{{ t('settings.about.updateRestartHint') }}</span>
            </div>

            <p v-if="appUpdate.error" class="m-0 text-[11px] leading-[1.6] text-[var(--state-danger)]">
              {{ appUpdate.error }}
            </p>
          </div>
          <p v-else-if="appUpdate && !appUpdate.supported" class="m-0 text-[11px] leading-[1.6] text-3">
            {{ t('settings.about.autoUpdateUnavailable') }}
          </p>

          <div class="flex flex-col gap-[var(--pad-panel-sm)] border border-hairline rounded-[var(--r-card)] bg-surface p-[var(--pad-panel)]">
            <div class="flex min-w-0 items-center justify-between gap-[var(--pad-panel-md)]">
              <span class="text-[11px] text-2">{{ t('settings.about.currentMemory') }}</span>
              <span class="font-[var(--font-mono)]">{{ formatMemory(stats?.appMemoryMb ?? 0) }}</span>
            </div>
            <UiMeter
              :value="stats?.appMemoryMb ?? 0"
              :max="settings.settings.memoryLimitMb || Math.max(512, stats?.appMemoryMb ?? 0)"
              :height="3"
              :tone="
                settings.settings.memoryLimitMb &&
                (stats?.appMemoryMb ?? 0) > settings.settings.memoryLimitMb * 0.8
                  ? 'warning'
                  : 'neutral'
              "
            />
            <p class="m-0 text-[11px] leading-[1.6] text-3">
              {{ t('settings.about.runTotal', { memory: formatMemory(stats?.totalMemoryMb ?? 0) }) }} ·
              {{ settings.settings.memoryLimitMb
                ? t('settings.about.waterline', { limit: formatMemory(settings.settings.memoryLimitMb) })
                : t('settings.about.unlimited') }}
            </p>
          </div>
        </section>
      </div>
    </div>

    <ConfirmDialog
      :open="resetOpen"
      danger
      :title="t('settings.reset.title')"
      :description="t('settings.reset.description')"
      :confirm-text="t('settings.reset.confirm')"
      @cancel="resetOpen = false"
      @confirm="confirmReset"
    />
  </div>
</template>
