<script setup lang="ts">
import AppTitlebar from '@/components/shell/AppTitlebar.vue'
import AppRail from '@/components/shell/AppRail.vue'
import StatusBar from '@/components/shell/StatusBar.vue'
import ToastHost from '@/components/shell/ToastHost.vue'
import { useSettingsStore } from '@/stores/settings'
import { useUiStore } from '@/stores/ui'
import { useRunStore } from '@/stores/run'
import { useBrowserStore } from '@/stores/browser'

const settings = useSettingsStore()
const ui = useUiStore()
const run = useRunStore()
const browser = useBrowserStore()

let disposers: Array<() => void> = []

onMounted(async () => {
  await settings.load()
  await Promise.all([ui.syncWindowState(), run.refresh()])
  // 浏览器事件是全局流，统一在 Shell 层订阅，避免切换视图时丢帧
  disposers = [settings.bindEvents(), ui.bindEvents(), run.bindEvents(), browser.bindEvents()]
})

onBeforeUnmount(() => {
  disposers.forEach((off) => off())
  disposers = []
})
</script>

<template>
  <AppTitlebar />

  <main class="shell">
    <AppRail />
    <!-- 工作区表面：纸白 + 16px 圆角，浮在 Shell Gray 之上；只有它是「内容」，其余都是外壳 -->
    <div class="workspace">
      <RouterView v-slot="{ Component }">
        <Transition name="fade" mode="out-in">
          <component :is="Component" />
        </Transition>
      </RouterView>
    </div>
  </main>

  <StatusBar />
  <ToastHost />
</template>

<style scoped>
.shell {
  display: flex;
  flex: 1;
  min-height: 0;
  /* 外壳统一 Shell Gray：标题栏 / 图标轨 / 状态栏是同一层，工作区浮在其上 */
  background: var(--surface-rail);
}

.workspace {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  min-height: 0;
  margin: 0 12px 12px 0;
  overflow: hidden;
  background: var(--surface-app);
  border: 1px solid var(--border-default);
  border-radius: var(--r-feature);
}
</style>
