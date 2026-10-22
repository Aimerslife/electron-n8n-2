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
  <footer class="statusbar">
    <div class="side">
      <span class="item">
        <UiStatusDot :status="engineStatus" :size="7" />
        <span class="strong">{{ engineText }}</span>
      </span>
      <span v-if="run.instances.length" class="item">
        <UiIcon name="server" />
        <span class="num">{{ memoryText }}</span>
      </span>
      <span v-if="run.browserCount > 0" class="item">
        <UiIcon name="globe" />
        <span class="num">{{ t('status.browsers', { count: run.browserCount }) }}</span>
      </span>
    </div>

    <div class="side">
      <span v-if="settings.settings && !settings.appInfo?.encryptionAvailable" class="item warn">
        <UiIcon name="shield" />
        <span>{{ t('status.noKeychain') }}</span>
      </span>
      <span class="item">
        <UiIcon name="microchip" />
        <span class="num">Electron {{ settings.appInfo?.electronVersion ?? '—' }}</span>
      </span>
      <span class="item num">Playwright {{ settings.appInfo?.playwrightVersion ?? '—' }}</span>
    </div>
  </footer>
</template>

<style scoped>
.statusbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex: none;
  height: var(--h-statusbar);
  padding: 0 16px;
  background: var(--surface-rail);
  border-top: 1px solid var(--border-default);
  font-size: 11px;
  color: var(--text-secondary);
}

.side {
  display: flex;
  align-items: center;
  gap: 16px;
  min-width: 0;
}

.item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  white-space: nowrap;
}

.num {
  font-variant-numeric: tabular-nums;
}

.item.warn {
  color: var(--state-warning-text);
}

.strong {
  color: var(--text-body);
  font-weight: 500;
}
</style>
