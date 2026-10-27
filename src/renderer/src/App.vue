<script setup lang="ts">
import { useRoute } from 'vue-router'
import AppTitlebar from '@/components/shell/AppTitlebar.vue'
import AppRail from '@/components/shell/AppRail.vue'
import StatusBar from '@/components/shell/StatusBar.vue'
import ToastHost from '@/components/shell/ToastHost.vue'
import UiIcon from '@/ui/UiIcon.vue'
import { api } from '@/lib/api'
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
const isMac = computed(() => settings.appInfo?.platform === 'darwin')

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
    <!-- 工作区表面：纸白 + 16px 圆角，浮在 Shell Gray 之上；全屏路由去掉圆角与留白 -->
    <div
      class="flex flex-1 min-w-0 min-h-0 flex-col overflow-hidden"
      :class="
        fullscreen
          ? ''
          : 'm-[0_12px_12px_0] border border-hairline rounded-[var(--r-feature)] bg-[var(--surface-app)]'
      "
    >
      <RouterView v-slot="{ Component }">
        <Transition name="fade" mode="out-in">
          <component :is="Component" />
        </Transition>
      </RouterView>
    </div>
  </main>

  <StatusBar v-if="!fullscreen" />
  <ToastHost />

  <!-- 全屏页保留最小窗口控制（无边框窗口，否则没有关闭/最小化入口）。
       尺寸 / 间距与标题栏共用同一份类，避免两处各写一套导致「看着没对齐」。 -->
  <div
    v-if="fullscreen && !isMac"
    class="fixed right-4 top-5 z-[80] flex items-stretch [-webkit-app-region:no-drag] gap-6"
  >
    <button class="win-btn" title="最小化" type="button" @click="api.window.minimize()">
      <UiIcon name="minus" />
    </button>
    <button class="win-btn" :title="ui.maximized ? '向下还原' : '最大化'" type="button"
      @click="api.window.toggleMaximize()">
      <UiIcon :name="ui.maximized ? 'clone' : 'window-maximize'" />
    </button>
    <button class="win-btn" title="关闭" type="button" @click="api.window.close()">
      <UiIcon name="times" />
    </button>
  </div>
</template>

