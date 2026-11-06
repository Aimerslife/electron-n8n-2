<script setup lang="ts">
/**
 * M9 设置。左侧胶囊分类 + 右侧表单；所有改动即时落 electron-store 并广播。
 */
import ContextBar from '@/components/shell/ContextBar.vue'
import UiButton from '@/ui/UiButton.vue'
import UiChip from '@/ui/UiChip.vue'
import UiField from '@/ui/UiField.vue'
import UiInput from '@/ui/UiInput.vue'
import UiSelect from '@/ui/UiSelect.vue'
import UiToggle from '@/ui/UiToggle.vue'
import UiBadge from '@/ui/UiBadge.vue'
import UiMeter from '@/ui/UiMeter.vue'
import UiMono from '@/ui/UiMono.vue'
import UiSegmented from '@/ui/UiSegmented.vue'
import UiIcon from '@/ui/UiIcon.vue'
import type { IconName } from '@/ui/icons'
import ConfirmDialog from '@/components/common/ConfirmDialog.vue'
import { useI18n } from 'vue-i18n'
import { useSettingsStore } from '@/stores/settings'
import { useUiStore } from '@/stores/ui'
import { useLogStore } from '@/stores/log'
import { api, ev, onEvent } from '@/lib/api'
import { setThemeMode, themeMode } from '@/design/theme'
import { formatMemory } from '@/lib/format'
import type { BrowserDownloadStatus, UpdateCheckResult, WorkspaceStats } from '@shared/types'

const settings = useSettingsStore()
const ui = useUiStore()
const log = useLogStore()
const { t } = useI18n()

type Category = 'appearance' | 'storage' | 'resource' | 'playwright' | 'sandbox' | 'ai' | 'logs' | 'about'

const CATEGORIES: Array<{ key: Category; icon: IconName }> = [
  { key: 'appearance', icon: 'palette' },
  { key: 'storage', icon: 'objects-column' },
  { key: 'resource', icon: 'gauge' },
  { key: 'playwright', icon: 'lock' },
  { key: 'sandbox', icon: 'code' },
  { key: 'ai', icon: 'sparkles' },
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
/** 密钥是否已配置（只看密文存在与否；渲染层永远拿不到明文） */
const aiHasKey = computed(() => Boolean(settings.settings?.ai?.apiKeyEnc))

/** 进入 AI 段时从当前设置同步 baseUrl / model；密钥不回填，只显示「已配置」徽标 */
watch(active, (key) => {
  if (key !== 'ai') return
  aiBaseUrl.value = settings.settings?.ai?.baseUrl ?? ''
  aiModel.value = settings.settings?.ai?.model ?? ''
  aiApiKeyInput.value = ''
})

/**
 * 保存 AI 配置：baseUrl / model 每次全量提交；密钥按最小暴露原则提交——
 * 输入了新值才带 apiKey 字段（更新），留空 = 现有密钥保持不动，清除走专门按钮。
 */
async function saveAi(clearKey = false): Promise<void> {
  aiSaving.value = true
  try {
    const ai: Record<string, string> = { baseUrl: aiBaseUrl.value.trim(), model: aiModel.value.trim() }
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
onUnmounted(() => stopDlWatch?.())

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
    <div v-if="!settings.settings && settings.error" class="flex flex-1 flex-col items-center justify-center gap-[12px]">
      <span class="text-[13px] text-2">{{ t('settings.loadFailed', { error: settings.error }) }}</span>
      <UiButton variant="secondary" size="sm" icon="refresh" :loading="settings.loading"
        @click="settings.load()">
        {{ t('settings.retry') }}
      </UiButton>
    </div>

    <div v-else-if="!settings.settings" class="flex flex-1 items-center justify-center">
      <span class="text-[12px] text-3">{{ t('settings.loading') }}</span>
    </div>

    <div v-else class="flex flex-1 min-h-0">
      <nav class="flex w-[190px] flex-none flex-col gap-[2px] border-r border-hairline surface-panel px-[8px] py-[12px]">
        <UiButton
          v-for="item in CATEGORIES"
          :key="item.key"
          variant="bare"
          class="flex h-[36px] w-full cursor-pointer items-center gap-[8px] rounded-[var(--r-field)] bg-transparent px-[10px] text-left text-[12px] text-2 transition-colors duration-[var(--t-fast)] hover:bg-subtle hover:text-1"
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
          <div class="grid grid-cols-3 gap-[10px]">
            <div class="flex flex-col gap-[6px] border border-hairline rounded-[var(--r-card)] p-[12px] !bg-black !text-white">
              <span class="text-[11px] font-600">Uber Black</span>
              <code class="font-[var(--font-mono)] text-[11px] opacity-70">#000000</code>
            </div>
            <div class="flex flex-col gap-[6px] border border-hairline rounded-[var(--r-card)] p-[12px] !bg-white !text-black">
              <span class="text-[11px] font-600">Pure White</span>
              <code class="font-[var(--font-mono)] text-[11px] opacity-70">#ffffff</code>
            </div>
            <button
              type="button"
              class="flex cursor-pointer flex-col gap-[6px] border rounded-[var(--r-card)] p-[12px] text-left transition-colors !bg-[#efefef] !text-black"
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
          <UiField :label="t('settings.resource.maxRuns')" :hint="t('settings.resource.maxRunsHint')">
            <UiInput
              type="number"
              block
              :model-value="settings.settings.maxConcurrentRuns"
              @update:model-value="patch('maxConcurrentRuns', Number($event))"
            />
          </UiField>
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
          <div class="flex items-center justify-between gap-[16px] border border-hairline rounded-[var(--r-card)] bg-surface px-[14px] py-[12px]">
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

          <div class="flex flex-col gap-[10px] border border-hairline rounded-[var(--r-card)] bg-surface p-[var(--pad-panel)]">
            <div class="flex min-w-0 items-center justify-between gap-[12px]">
              <span class="text-[11px] text-2">{{ t('settings.playwright.currentKernel') }}</span>
              <UiBadge :tone="browserTone" size="sm">{{ info?.browserLabel ?? '—' }}</UiBadge>
            </div>
            <div class="flex min-w-0 items-center justify-between gap-[12px]">
              <span class="text-[11px] text-2">{{ t('settings.playwright.executable') }}</span>
              <UiMono :text="info?.browserPath ?? t('settings.playwright.unresolved')" copyable />
            </div>
            <div class="flex min-w-0 items-center justify-between gap-[12px]">
              <span class="text-[11px] text-2">{{ t('settings.playwright.coreVersion') }}</span>
              <UiBadge tone="muted" size="sm">{{ info?.playwrightVersion ?? '—' }}</UiBadge>
            </div>
            <div class="flex min-w-0 items-center justify-between gap-[12px]">
              <span class="text-[11px] text-2">{{ t('settings.playwright.bundledChromiumFull') }}</span>
              <UiBadge :tone="info?.chromiumInstalled ? 'success' : 'muted'" size="sm">
                {{ info?.chromiumInstalled ? t('settings.playwright.revision', { revision: info?.chromiumRevision }) : t('settings.playwright.notInstalled') }}
              </UiBadge>
            </div>
            <div class="flex min-w-0 items-center justify-between gap-[12px]">
              <span class="text-[11px] text-2">{{ t('settings.playwright.dirKernel') }}</span>
              <UiBadge :tone="dl?.installedRevision ? 'success' : 'muted'" size="sm">
                {{ dl?.installedRevision ? t('settings.playwright.revision', { revision: dl.installedRevision }) : t('settings.playwright.notInstalled') }}
              </UiBadge>
            </div>

            <!-- 下载 / 更新（M9）：官方源下载到浏览器目录，完成后新会话立即使用 -->
            <div class="mt-[2px] flex flex-col gap-[8px] border-t border-hairline pt-[10px]">
              <div class="flex min-w-0 items-center justify-between gap-[12px]">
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
            <div class="grid grid-cols-[110px_110px_80px_1fr] gap-x-[12px] border-b border-hairline bg-[var(--surface-sunken)] px-[14px] py-[8px] text-[11px] font-500 text-3">
              <span>{{ t('settings.sandbox.columns.globalName') }}</span>
              <span>{{ t('settings.sandbox.columns.package') }}</span>
              <span>{{ t('settings.sandbox.columns.version') }}</span>
              <span>{{ t('settings.sandbox.columns.description') }}</span>
            </div>
            <div
              v-for="lib in info?.sandboxLibs ?? []"
              :key="lib.name"
              class="grid grid-cols-[110px_110px_80px_1fr] items-center gap-x-[12px] border-b border-hairline px-[14px] py-[10px] text-[12px] last:border-b-0"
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
            <UiInput v-model="aiModel" mono block placeholder="gpt-4o-mini" />
          </UiField>
          <UiField :label="t('settings.ai.apiKey')">
            <div class="flex items-center gap-[8px]">
              <UiInput
                v-model="aiApiKeyInput"
                type="password"
                block
                :placeholder="aiHasKey ? t('settings.ai.apiKeySetPlaceholder') : t('settings.ai.apiKeyPlaceholder')"
              />
              <UiBadge :tone="aiHasKey ? 'success' : 'neutral'" size="sm">
                {{ aiHasKey ? t('settings.ai.keyConfigured') : t('settings.ai.keyMissing') }}
              </UiBadge>
            </div>
          </UiField>
          <p class="m-0 text-[11px] leading-[1.6] text-3">{{ t('settings.ai.encryptedHint') }}</p>
          <div class="flex gap-[8px]">
            <UiButton variant="primary" icon="check" :loading="aiSaving" @click="saveAi()">
              {{ t('settings.ai.save') }}
            </UiButton>
            <UiButton v-if="aiHasKey" variant="bare" icon="eraser" :loading="aiSaving" @click="saveAi(true)">
              {{ t('settings.ai.clearKey') }}
            </UiButton>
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
          <div class="grid gap-x-[16px] gap-y-[12px] grid-cols-[repeat(auto-fit,minmax(180px,1fr))] [&_dd]:mt-[4px] [&_dd]:text-[12px] [&_dd]:text-1 [&_dt]:text-[11px] [&_dt]:font-500 [&_dt]:text-3">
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
          <div class="flex flex-col gap-[10px] border border-hairline rounded-[var(--r-card)] bg-surface p-[var(--pad-panel)]">
            <div class="flex min-w-0 items-center justify-between gap-[12px]">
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
                placeholder="https://example.com/flowpilot-update.json"
                @update:model-value="patch('updateFeedUrl', $event)"
              />
            </UiField>
            <div v-if="updateBadge" class="flex min-w-0 items-center justify-between gap-[12px]">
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

          <div class="flex flex-col gap-[10px] border border-hairline rounded-[var(--r-card)] bg-surface p-[var(--pad-panel)]">
            <div class="flex min-w-0 items-center justify-between gap-[12px]">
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
