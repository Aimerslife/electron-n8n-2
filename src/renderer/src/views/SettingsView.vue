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
import { api } from '@/lib/api'
import { setThemeMode, themeMode } from '@/design/theme'
import { formatMemory } from '@/lib/format'
import type { UpdateCheckResult, WorkspaceStats } from '@shared/types'

const { t } = useI18n()
const settings = useSettingsStore()
const ui = useUiStore()
const log = useLogStore()

type Category = 'appearance' | 'storage' | 'resource' | 'playwright' | 'logs' | 'about'

const CATEGORIES = computed<Array<{ key: Category; label: string; icon: IconName }>>(() => [
  { key: 'appearance', label: t('settings.categories.appearance'), icon: 'palette' },
  { key: 'storage', label: t('settings.categories.storage'), icon: 'objects-column' },
  { key: 'resource', label: t('settings.categories.resource'), icon: 'gauge' },
  { key: 'playwright', label: 'Playwright', icon: 'lock' },
  { key: 'logs', label: t('settings.categories.logs'), icon: 'align-left' },
  { key: 'about', label: t('settings.categories.about'), icon: 'info' }
])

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
  { value: 'system', label: t('settings.appearance.system'), icon: 'desktop' as IconName },
  { value: 'chipGray', label: 'Chip Gray', icon: 'palette' as IconName }
])

/**
 * 语言（M9）。词条与 applyLocale 早已就绪，这里补上唯一缺失的入口：
 * patch('locale') 由 settings store 广播给全部窗口，切换不需要重启。
 */
const localeItems = [
  { value: 'zh-CN', label: '简体中文' },
  { value: 'en-US', label: 'English' }
]

onMounted(async () => {
  if (!settings.ready) await settings.load()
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
  const file = await api.setting.exportFile()
  if (file) ui.toast(t('settings.toast.exported'), 'success', file)
}

async function importConfig(): Promise<void> {
  const next = await api.setting.importFile()
  if (!next) return
  ui.toast(t('settings.toast.imported'), 'success')
}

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

/* ---------------- 检查更新（M9 版本信息） ---------------- */

const checkingUpdate = ref(false)
const updateResult = ref<UpdateCheckResult | null>(null)

async function checkUpdate(): Promise<void> {
  checkingUpdate.value = true
  try {
    updateResult.value = await api.app.checkUpdate()
  } catch (error) {
    ui.toast(t('settings.about.checkError'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    checkingUpdate.value = false
  }
}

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

    <div v-if="settings.settings" class="flex flex-1 min-h-0">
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
          {{ item.label }}
        </UiButton>
      </nav>

      <div class="flex-1 min-w-0 bg-[var(--surface-sunken)] px-[24px] pb-[40px] pt-[20px] scroll-area">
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
          <UiField :label="t('settings.appearance.mode')" :hint="t('settings.appearance.modeHint')">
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
        </section>

        <!-- Playwright -->
        <section v-if="active === 'playwright'" class="flex max-w-[640px] flex-col gap-[18px]">
          <h2 class="mb-[2px] text-[16px] font-600">Playwright</h2>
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
              <span class="text-[11px] text-2">playwright-core</span>
              <UiBadge tone="muted" size="sm">{{ info?.playwrightVersion ?? '—' }}</UiBadge>
            </div>
            <div class="flex min-w-0 items-center justify-between gap-[12px]">
              <span class="text-[11px] text-2">{{ t('settings.playwright.bundledChromium') }}</span>
              <UiBadge :tone="info?.chromiumInstalled ? 'success' : 'muted'" size="sm">
                {{
                  info?.chromiumInstalled
                    ? t('settings.playwright.revision', { revision: info?.chromiumRevision })
                    : t('settings.playwright.notInstalled')
                }}
              </UiBadge>
            </div>
            <p class="m-0 text-[11px] leading-[1.6] text-3">
              {{ t('settings.playwright.kernelNote') }}
            </p>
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
              <dd>
                <UiBadge :tone="info?.encryptionAvailable ? 'success' : 'warning'" size="sm">
                  {{
                    info?.encryptionAvailable
                      ? t('settings.about.keychainAvailable')
                      : t('settings.about.degraded')
                  }}
                </UiBadge>
              </dd>
            </div>
          </div>

          <!-- 检查更新：只做「取版本号 + 比较」，下载安装交给浏览器 -->
          <div class="flex flex-col gap-[10px] border border-hairline rounded-[var(--r-card)] bg-surface p-[var(--pad-panel)]">
            <div class="flex min-w-0 items-center justify-between gap-[12px]">
              <div class="flex min-w-0 flex-col gap-[2px]">
                <span class="text-[12px] font-500 text-body">{{ t('settings.about.checkUpdate') }}</span>
                <span class="text-[11px] text-3">{{ t('settings.about.checkUpdateHint') }}</span>
              </div>
              <UiButton variant="secondary" size="sm" icon="refresh" :loading="checkingUpdate" @click="checkUpdate">
                {{ t('settings.about.checkUpdateAction') }}
              </UiButton>
            </div>
            <UiInput
              :model-value="settings.settings?.updateFeedUrl ?? ''"
              block
              mono
              placeholder="https://example.com/flowpilot/latest.json"
              @update:model-value="patch('updateFeedUrl', $event)"
            />
            <div v-if="updateResult" class="flex flex-col gap-[4px] text-[11px] leading-[1.6]">
              <span v-if="!updateResult.configured" class="text-3">{{ t('settings.about.checkNotConfigured') }}</span>
              <span v-else-if="updateResult.error" class="text-[var(--state-danger)]">
                {{ t('settings.about.checkFailed', { error: updateResult.error }) }}
              </span>
              <span v-else-if="updateResult.hasUpdate" class="text-1">
                {{ t('settings.about.checkAvailable', { latest: updateResult.latest, current: updateResult.current }) }}
                <button
                  v-if="updateResult.url"
                  class="ml-[6px] cursor-pointer underline"
                  type="button"
                  @click="updateResult?.url && api.app.openExternal(updateResult.url)"
                >
                  {{ t('settings.about.openDownload') }}
                </button>
              </span>
              <span v-else class="text-3">
                {{ t('settings.about.checkLatest', { current: updateResult.current }) }}
              </span>
              <span v-if="updateResult.notes" class="text-3">{{ updateResult.notes }}</span>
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
              {{
                t('settings.about.waterline', {
                  limit: settings.settings.memoryLimitMb
                    ? formatMemory(settings.settings.memoryLimitMb)
                    : t('settings.about.unlimited')
                })
              }}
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
