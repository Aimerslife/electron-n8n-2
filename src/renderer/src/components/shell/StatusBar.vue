<script setup lang="ts">
/**
 * 状态栏（28px）：引擎状态 / 资源水位 / 运行环境。
 * 只放「持续可观测」的信息，不放操作。坐在工作区之外，因此底色跟着外壳走。
 * 所有数字用 tabular figures —— Aura 里凡是可数的东西都要对账。
 */
import { useI18n } from 'vue-i18n'
import { useSettingsStore } from '@/stores/settings'
import { useRunStore } from '@/stores/run'
import UiStatusDot from '@/ui/UiStatusDot.vue'
import UiIcon from '@/ui/UiIcon.vue'
import { formatMemory } from '@/lib/format'

const settings = useSettingsStore()
const run = useRunStore()
const { t } = useI18n()

const engineStatus = computed(() => (run.runningCount > 0 ? 'running' : 'idle'))
const engineText = computed(() => {
  if (run.instances.length === 0) return t('status.idle')
  const paused = run.instances.filter((i) => i.status === 'paused').length
  return [
    t('status.running', { count: run.runningCount }),
    paused ? t('status.paused', { count: paused }) : null,
    t('status.queued', { count: run.queuedCount })
  ]
    .filter(Boolean)
    .join(' · ')
})

const memoryText = computed(() => {
  const used = run.totalMemoryMb
  const limit = settings.settings?.memoryLimitMb ?? 0
  return limit ? `${formatMemory(used)} / ${formatMemory(limit)}` : formatMemory(used)
})
</script>

<template>
  <footer class="flex flex-none items-center justify-between h-[var(--h-statusbar)] border-t border-hairline bg-rail px-[16px] text-[11px] text-2">
    <div class="flex min-w-0 items-center gap-[16px]">
      <span class="inline-flex items-center gap-[var(--pad-chip)] whitespace-nowrap">
        <UiStatusDot :status="engineStatus" :size="7" />
        <span class="font-500 text-body">{{ engineText }}</span>
      </span>
      <span v-if="run.instances.length" class="inline-flex items-center gap-[var(--pad-chip)] whitespace-nowrap">
        <UiIcon name="server" />
        <span class="tabular">{{ memoryText }}</span>
      </span>
      <span v-if="run.browserCount > 0" class="inline-flex items-center gap-[var(--pad-chip)] whitespace-nowrap">
        <UiIcon name="globe" />
        <span class="tabular">{{ t('status.browsers', { count: run.browserCount }) }}</span>
      </span>
    </div>

    <div class="flex min-w-0 items-center gap-[16px]">
      <span
        v-if="settings.settings && !settings.appInfo?.encryptionAvailable"
        class="inline-flex items-center gap-[var(--pad-chip)] whitespace-nowrap text-[var(--state-warning-text)]"
      >
        <UiIcon name="shield" />
        <span>{{ t('status.noKeychain') }}</span>
      </span>
      <span class="inline-flex items-center gap-[var(--pad-chip)] whitespace-nowrap">
        <UiIcon name="microchip" />
        <span class="tabular">Electron {{ settings.appInfo?.electronVersion ?? '—' }}</span>
      </span>
      <span class="inline-flex items-center gap-[var(--pad-chip)] whitespace-nowrap tabular">
        Playwright {{ settings.appInfo?.playwrightVersion ?? '—' }}
      </span>
      <span
        class="inline-flex items-center gap-[var(--pad-chip)] whitespace-nowrap font-500 tabular text-body"
        :title="`FlowPilot v${settings.appInfo?.appVersion ?? '—'}`"
      >
        <UiIcon name="ethereum" />
        <span>v{{ settings.appInfo?.appVersion ?? '—' }}</span>
      </span>
    </div>
  </footer>
</template>
