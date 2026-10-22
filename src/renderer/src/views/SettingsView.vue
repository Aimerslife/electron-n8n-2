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
import type { IconName } from '@/ui/icons'
import ConfirmDialog from '@/components/common/ConfirmDialog.vue'
import { useSettingsStore } from '@/stores/settings'
import { useUiStore } from '@/stores/ui'
import { useLogStore } from '@/stores/log'
import { api } from '@/lib/api'
import { setThemeMode, themeMode } from '@/design/theme'
import { formatMemory } from '@/lib/format'
import type { WorkspaceStats } from '@shared/types'

const settings = useSettingsStore()
const ui = useUiStore()
const log = useLogStore()

type Category = 'appearance' | 'storage' | 'resource' | 'playwright' | 'logs' | 'about'

const CATEGORIES: Array<{ key: Category; label: string; icon: IconName }> = [
  { key: 'appearance', label: '外观', icon: 'palette' },
  { key: 'storage', label: '存储位置', icon: 'objects-column' },
  { key: 'resource', label: '资源限额', icon: 'gauge' },
  { key: 'playwright', label: 'Playwright', icon: 'lock' },
  { key: 'logs', label: '日志', icon: 'align-left' },
  { key: 'about', label: '关于', icon: 'info' }
]

const active = ref<Category>('appearance')
const resetOpen = ref(false)
const busy = ref(false)
const stats = ref<WorkspaceStats | null>(null)

const memoryPolicyOptions = [
  { value: 'warn', label: '仅告警' },
  { value: 'stop', label: '自动停止' }
]

const memoryLimitOptions = computed(() => [
  { value: '0', label: '不限制' },
  { value: '512', label: '512 MB' },
  { value: '1024', label: '1 GB' },
  { value: '2048', label: '2 GB' },
  { value: '4096', label: '4 GB' },
  { value: '8192', label: '8 GB' }
])

const themeItems = [
  { value: 'light', label: '明亮', icon: 'sun' as IconName },
  { value: 'dark', label: '暗黑', icon: 'moon' as IconName },
  { value: 'system', label: '跟随系统', icon: 'desktop' as IconName }
]

onMounted(async () => {
  if (!settings.ready) await settings.load()
  stats.value = await api.app.stats().catch(() => null)
})

async function patch(key: string, value: unknown): Promise<void> {
  try {
    await settings.update({ [key]: value } as never)
  } catch (error) {
    ui.toast('保存失败', 'danger', error instanceof Error ? error.message : String(error))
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
    title: '选择目录',
    defaultPath: settings.settings?.[key]
  })
  if (!dir) return
  await patch(key, dir)
  if (RESTART_REQUIRED.has(key)) {
    ui.toast('目录已保存，重启应用后生效', 'warning')
  } else {
    ui.toast('目录已更新，下次运行立即生效', 'success')
  }
}

async function exportConfig(): Promise<void> {
  const file = await api.setting.exportFile()
  if (file) ui.toast('配置已导出', 'success', file)
}

async function importConfig(): Promise<void> {
  const next = await api.setting.importFile()
  if (!next) return
  ui.toast('配置已导入', 'success')
}

async function confirmReset(): Promise<void> {
  await settings.reset()
  setThemeMode(settings.settings?.theme ?? 'dark')
  resetOpen.value = false
  ui.toast('已恢复默认设置', 'neutral')
}

async function runPrune(): Promise<void> {
  busy.value = true
  try {
    const removed = await log.prune()
    ui.toast(`已清理 ${removed} 条过期记录`, 'success')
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
</script>

<template>
  <div class="page">
    <ContextBar title="设置">
      <template #actions>
        <UiButton variant="secondary" size="sm" icon="download" @click="exportConfig">
          导出配置
        </UiButton>
        <UiButton variant="secondary" size="sm" icon="upload" @click="importConfig">
          导入配置
        </UiButton>
      </template>
    </ContextBar>

    <div v-if="settings.settings" class="content">
      <nav class="cats">
        <button
          v-for="item in CATEGORIES"
          :key="item.key"
          class="cat"
          :class="{ active: active === item.key }"
          @click="active = item.key"
        >
          <span :class="item.icon" />
          {{ item.label }}
        </button>
      </nav>

      <div class="form scroll-area">
        <!-- 外观 -->
        <section v-if="active === 'appearance'" class="group">
          <h2 class="group-title">界面风格</h2>
          <UiField label="主题" hint="黑白对偶 + 反色强调；语义状态色仅用于运行状态">
            <UiSegmented
              :model-value="themeMode"
              :items="themeItems"
              @update:model-value="patch('theme', $event)"
            />
          </UiField>
          <div class="theme-preview">
            <div class="swatch black">
              <span class="swatch-label">Uber Black</span>
              <code>#000000</code>
            </div>
            <div class="swatch white">
              <span class="swatch-label">Pure White</span>
              <code>#ffffff</code>
            </div>
            <div class="swatch chip">
              <span class="swatch-label">Chip Gray</span>
              <code>#efefef</code>
            </div>
          </div>
        </section>

        <!-- 存储位置 -->
        <section v-if="active === 'storage'" class="group">
          <h2 class="group-title">存储位置</h2>
          <UiField label="工作空间根目录" hint="数据库 flowpilot.db 与运行产物所在目录，变更需重启应用">
            <div class="row-input">
              <UiInput :model-value="settings.settings.workspaceDir" block readonly />
              <UiButton variant="secondary" icon="folder-open" @click="chooseDir('workspaceDir')">
                选择
              </UiButton>
            </div>
          </UiField>
          <UiField label="下载目录" hint="页面工作流「下载文件」节点的落盘位置">
            <div class="row-input">
              <UiInput :model-value="settings.settings.downloadDir" block readonly />
              <UiButton variant="secondary" icon="folder-open" @click="chooseDir('downloadDir')">
                选择
              </UiButton>
            </div>
          </UiField>
          <UiField label="浏览器目录" hint="playwright-core 的 Chromium 二进制存放位置；变更需重启应用">
            <div class="row-input">
              <UiInput :model-value="settings.settings.browserDir" block readonly />
              <UiButton variant="secondary" icon="folder-open" @click="chooseDir('browserDir')">
                选择
              </UiButton>
            </div>
          </UiField>
          <UiField label="数据库" hint="只读路径，便于排障与备份">
            <UiMono :text="info?.dbPath ?? ''" copyable />
          </UiField>
        </section>

        <!-- 资源限额 -->
        <section v-if="active === 'resource'" class="group">
          <h2 class="group-title">资源限额</h2>
          <UiField label="最大并发工作流数" hint="手动触发与定时触发共同遵守的运行实例上限">
            <UiInput
              type="number"
              block
              :model-value="settings.settings.maxConcurrentRuns"
              @update:model-value="patch('maxConcurrentRuns', Number($event))"
            />
          </UiField>
          <UiField
            label="全局内存水位"
            hint="按整个应用的进程树占用判断（界面 + 所有运行的浏览器），超过后按下方策略处理"
          >
            <UiSelect
              block
              :model-value="String(settings.settings.memoryLimitMb)"
              :options="memoryLimitOptions"
              @update:model-value="patch('memoryLimitMb', Number($event))"
            />
          </UiField>
          <UiField label="超限策略" hint="仅告警只记日志；自动停止会终止正在运行的实例">
            <UiSelect
              block
              :model-value="settings.settings.memoryPolicy"
              :options="memoryPolicyOptions"
              @update:model-value="patch('memoryPolicy', $event)"
            />
          </UiField>
        </section>

        <!-- Playwright -->
        <section v-if="active === 'playwright'" class="group">
          <h2 class="group-title">Playwright</h2>
          <div class="toggle-row">
            <div class="toggle-text">
              <span class="toggle-label">默认无头模式</span>
              <span class="toggle-hint">编辑器内嵌浏览器始终为 headless；此项影响正式运行的默认值</span>
            </div>
            <UiToggle
              :model-value="settings.settings.headless"
              @update:model-value="patch('headless', $event)"
            />
          </div>
          <UiField label="默认超时（毫秒）" hint="节点未单独设置超时时使用该值">
            <UiInput
              type="number"
              block
              :model-value="settings.settings.defaultTimeoutMs"
              @update:model-value="patch('defaultTimeoutMs', Number($event))"
            />
          </UiField>

          <div class="card">
            <div class="card-row">
              <span class="card-label">当前使用的内核</span>
              <UiBadge :tone="browserTone" size="sm">{{ info?.browserLabel ?? '—' }}</UiBadge>
            </div>
            <div class="card-row">
              <span class="card-label">可执行文件</span>
              <UiMono :text="info?.browserPath ?? '（未解析到）'" copyable />
            </div>
            <div class="card-row">
              <span class="card-label">playwright-core</span>
              <UiBadge tone="muted" size="sm">{{ info?.playwrightVersion ?? '—' }}</UiBadge>
            </div>
            <div class="card-row">
              <span class="card-label">自带 Chromium</span>
              <UiBadge :tone="info?.chromiumInstalled ? 'success' : 'muted'" size="sm">
                {{ info?.chromiumInstalled ? `revision ${info?.chromiumRevision}` : '未安装' }}
              </UiBadge>
            </div>
            <p class="card-note">
              查找顺序：浏览器目录 → playwright 自带 Chromium → 系统 Edge / Chrome（回退，功能等价）。
              应用不会自动下载浏览器内核；需要自带版本时，在本项目目录执行
              <code>npx playwright install chromium</code>。
            </p>
          </div>
        </section>

        <!-- 日志 -->
        <section v-if="active === 'logs'" class="group">
          <h2 class="group-title">日志保留策略</h2>
          <UiField label="保留天数" hint="0 表示不按天数清理">
            <UiInput
              type="number"
              block
              :model-value="settings.settings.logRetentionDays"
              @update:model-value="patch('logRetentionDays', Number($event))"
            />
          </UiField>
          <UiField label="保留条数" hint="run_record 与 run_node_event 是增长最快的两张表">
            <UiInput
              type="number"
              block
              :model-value="settings.settings.logRetentionCount"
              @update:model-value="patch('logRetentionCount', Number($event))"
            />
          </UiField>
          <div class="row-input">
            <UiButton variant="secondary" icon="eraser" :loading="busy" @click="runPrune">
              立即按策略清理
            </UiButton>
            <UiButton variant="danger" icon="undo" @click="resetOpen = true">
              恢复默认设置
            </UiButton>
          </div>
        </section>

        <!-- 关于 -->
        <section v-if="active === 'about'" class="group">
          <h2 class="group-title">版本信息</h2>
          <div class="facts">
            <div><dt>应用版本</dt><dd>{{ info?.appVersion ?? '—' }}</dd></div>
            <div><dt>Electron</dt><dd>{{ info?.electronVersion ?? '—' }}</dd></div>
            <div><dt>Chromium</dt><dd>{{ info?.chromeVersion ?? '—' }}</dd></div>
            <div><dt>Node</dt><dd>{{ info?.nodeVersion ?? '—' }}</dd></div>
            <div><dt>平台</dt><dd>{{ info?.platform }} / {{ info?.arch }}</dd></div>
            <div>
              <dt>凭证加密</dt>
              <dd>
                <UiBadge :tone="info?.encryptionAvailable ? 'success' : 'warning'" size="sm">
                  {{ info?.encryptionAvailable ? '系统钥匙串可用' : '不可用（降级模式）' }}
                </UiBadge>
              </dd>
            </div>
          </div>

          <div class="card">
            <div class="card-row">
              <span class="card-label">当前内存占用（整个应用）</span>
              <span class="mono">{{ formatMemory(stats?.appMemoryMb ?? 0) }}</span>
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
            <p class="card-note">
              运行合计 {{ formatMemory(stats?.totalMemoryMb ?? 0) }} ·
              水位上限：{{ settings.settings.memoryLimitMb ? formatMemory(settings.settings.memoryLimitMb) : '未限制' }}
            </p>
          </div>
        </section>
      </div>
    </div>

    <ConfirmDialog
      :open="resetOpen"
      danger
      title="恢复默认设置？"
      description="语言、主题、存储路径与限额都会回到出厂值，数据库与运行记录不受影响。"
      confirm-text="恢复默认"
      @cancel="resetOpen = false"
      @confirm="confirmReset"
    />
  </div>
</template>

<style scoped>
.page {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
}

.content {
  display: flex;
  flex: 1;
  min-height: 0;
}

.cats {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: none;
  width: 190px;
  padding: 12px 8px;
  border-right: 1px solid var(--border-default);
  background: var(--surface-panel);
}

.cat {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 36px;
  padding: 0 10px;
  border: none;
  /* Aura：侧栏导航行 8px，选中态只由 #f1f5f9 底色表达 */
  border-radius: var(--r-field);
  background: transparent;
  color: var(--text-secondary);
  font-family: inherit;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
  transition: background var(--t-fast) var(--ease), color var(--t-fast) var(--ease);
}

.cat:hover {
  background: var(--surface-chip);
  color: var(--text-primary);
}

/* Aura 侧栏导航：激活行只由 #f1f5f9 底色表达（不是 Ink 实心块），
   图标转 Ink、标签转 600 —— 行底色是唯一的激活指示器。 */
.cat.active {
  background: var(--surface-chip);
  color: var(--text-primary);
  font-weight: 600;
}

.form {
  flex: 1;
  min-width: 0;
  padding: 20px 24px 40px;
  background: var(--surface-sunken);
}

.group {
  display: flex;
  flex-direction: column;
  gap: 18px;
  max-width: 640px;
}

.group-title {
  font-size: 16px;
  font-weight: 600;
  margin-bottom: 2px;
}

.row-input {
  display: flex;
  align-items: center;
  gap: 8px;
}

.toggle-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 12px 14px;
  border: 1px solid var(--border-default);
  border-radius: var(--r-card);
  background: var(--surface-panel);
}

.toggle-text {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.toggle-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--text-primary);
}

.toggle-hint {
  font-size: 11px;
  color: var(--text-tertiary);
}

.card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: var(--pad-panel);
  border: 1px solid var(--border-default);
  border-radius: var(--r-card);
  background: var(--surface-panel);
}

.card-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-width: 0;
}

.card-label {
  font-size: 11px;
  color: var(--text-secondary);
}

.card-note {
  margin: 0;
  font-size: 11px;
  line-height: 1.6;
  color: var(--text-tertiary);
}

.facts {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 12px 16px;
}

.facts dt {
  /* Aura 禁止全大写与字距：标签只用「字号 + 颜色」降级 */
  font-size: 11px;
  font-weight: 500;
  color: var(--text-tertiary);
}

.facts dd {
  margin: 4px 0 0;
  font-size: 12px;
  color: var(--text-primary);
}

.theme-preview {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 10px;
}

.swatch {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px;
  border-radius: var(--r-card);
  border: 1px solid var(--border-default);
}

.swatch.black {
  background: #000000;
  color: #ffffff;
}
.swatch.white {
  background: #ffffff;
  color: #000000;
}
.swatch.chip {
  background: #efefef;
  color: #000000;
}

.swatch-label {
  font-size: 11px;
  font-weight: 600;
}

.swatch code {
  font-family: var(--font-mono);
  font-size: 11px;
  opacity: 0.7;
}
</style>
