<script setup lang="ts">
import { useRoute } from 'vue-router'
import Toast from 'primevue/toast'
import ConfirmDialog from 'primevue/confirmdialog'
import AppTitlebar from '@/components/shell/AppTitlebar.vue'
import AppRail from '@/components/shell/AppRail.vue'
import StatusBar from '@/components/shell/StatusBar.vue'
import RobotGlow from '@/components/shell/RobotGlow.vue'
import TooltipLayer from '@/components/shell/TooltipLayer.vue'
import WindowControls from '@/components/shell/WindowControls.vue'
import { useSettingsStore } from '@/stores/settings'
import { useUiStore } from '@/stores/ui'
import { useRunStore } from '@/stores/run'
import { useBrowserStore } from '@/stores/browser'

const route = useRoute()
const settings = useSettingsStore()
const ui = useUiStore()
const run = useRunStore()
const browser = useBrowserStore()

/** 全屏页面：隐藏标题栏 / 侧栏 / 状态栏，内容直接铺满窗口 */
const fullscreen = computed(() => route.meta.fullscreen === true)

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
  <AppTitlebar v-if="!fullscreen" />

  <main class="flex flex-1 min-h-0" :class="!fullscreen && 'bg-rail'">
    <AppRail v-if="!fullscreen" />
    <!-- 工作区表面：通铺纸白（Cursor 式边到边），结构分隔交给轨道右 hairline 与标题栏/状态栏 -->
    <div class="flex flex-1 min-w-0 min-h-0 flex-col overflow-hidden bg-[var(--surface-app)]">
      <RouterView v-slot="{ Component }">
        <Transition name="fade" mode="out-in">
          <component :is="Component" />
        </Transition>
      </RouterView>
    </div>
  </main>

  <StatusBar v-if="!fullscreen" />
  <RobotGlow />
  <!-- PrimeVue 官方浮层：Toast 由 ui.toast 转发（stores/ui.ts 薄适配）；
       ConfirmDialog 由各页 useConfirm() 驱动。两者都必须在根层挂载一次。 -->
  <Toast position="bottom-right"
    :pt="{ root: { style: { right: '16px', bottom: 'calc(var(--h-statusbar) + 16px)' } } }" />
  <ConfirmDialog />
  <!-- title 气泡统一由自制层显示：Chromium 原生气泡不可换肤，长文本还会撑成大片灰白 -->
  <TooltipLayer />
  <WindowControls v-if="fullscreen" class="fixed right-2 top-2 z-[80]" />
</template>
