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
import CommandPalette from '@/components/shell/CommandPalette.vue'
import { ev, onEvent } from '@/lib/api'
import { useSettingsStore } from '@/stores/settings'
import { useUiStore } from '@/stores/ui'
import { useRunStore } from '@/stores/run'
import { useBrowserStore } from '@/stores/browser'
import { useRobotStore } from '@/stores/robot'

const route = useRoute()
const router = useRouter()
const settings = useSettingsStore()
const ui = useUiStore()
const run = useRunStore()
const browser = useBrowserStore()
const robot = useRobotStore()

/** 全屏页面：隐藏标题栏 / 侧栏 / 状态栏，内容直接铺满窗口 */
const fullscreen = computed(() => route.meta.fullscreen === true)
/** 独立 AI 聊天窗口（hash 带 ?detached=1）：精简布局，无侧栏与工作区标题栏 */
const detached = computed(() => route.query.detached === '1')

let disposers: Array<() => void> = []

onMounted(async () => {
  await settings.load()
  await Promise.all([ui.syncWindowState(), ui.syncChatWindow(), run.refresh()])
  // 浏览器事件是全局流，统一在 Shell 层订阅，避免切换视图时丢帧
  disposers = [
    settings.bindEvents(),
    ui.bindEvents(),
    run.bindEvents(),
    browser.bindEvents(),
    // 独立窗口的跨页动作（如「去设置」）：主窗口跳路由并前置；独立窗口自己忽略
    onEvent(ev.appNavigate, ({ route: target }) => {
      if (detached.value) return
      void router.push(target)
    })
  ]
})

onBeforeUnmount(() => {
  disposers.forEach((off) => off())
  disposers = []
})
</script>

<template>
  <!-- 独立聊天窗口：精简标题栏 = 纯拖拽区 + 窗口控制（无工作区切换器与标签条） -->
  <header
    v-if="detached"
    class="hairline-b drag-region flex flex-none items-center justify-end h-[var(--h-titlebar)] bg-rail"
  >
    <WindowControls />
  </header>
  <AppTitlebar v-else-if="!fullscreen" />

  <main class="flex flex-1 min-h-0" :class="!fullscreen && 'bg-rail'">
    <AppRail v-if="!fullscreen && !detached" />
    <!-- 工作区表面：通铺纸白（Cursor 式边到边），结构分隔交给轨道右 hairline 与标题栏/状态栏 -->
    <div class="flex flex-1 min-w-0 min-h-0 flex-col overflow-hidden bg-[var(--surface-app)]">
      <!-- 全局背景层：淡橙网格 + 双径向光晕（锚定容器，不随滚动错位；pointer-events:none）。
           属于机器人灯光场景：opacity 绑定全局灯光强度（stores/robot），Lab 页灯点亮时
           与橙色背光同节奏渐亮浮现，熄灭后完全隐藏 —— 灯不亮则无网格。 -->
      <div class="ig-grid" aria-hidden="true" :style="{ opacity: robot.light }"></div>
      <!-- 内容包装层：z-index:1 恒在 .ig-grid 之上，所有视图都在它的内部渲染 -->
      <div class="ig-wrap flex flex-1 min-w-0 min-h-0 flex-col">
        <RouterView v-slot="{ Component }">
          <!-- 刻意不用 <Transition> 包裹：Transition + KeepAlive + 动态 key 的组合在 Vue 3.5
               下有两种死法 —— mode="out-in" 每次切换报 insertBefore/parentNode 并在真实数据
               下打断渲染白屏（面包屑返回上级的复现路径实测踩坑）；交叉模式则残留旧页面 DOM。
               页面切换改为瞬时替换，稳定性优先。 -->
          <!-- 标签页保活：key = fullPath，每个标签的界面内容各自留存（配 stores/tabs.ts）；
               max 兜底 LRU 上限，超出的旧标签实例按最久未用淘汰 -->
          <KeepAlive :max="12">
            <component :is="Component" :key="route.fullPath" />
          </KeepAlive>
        </RouterView>
      </div>
    </div>
  </main>

  <StatusBar v-if="!fullscreen && !detached" />
  <RobotGlow />
  <!-- PrimeVue 官方浮层：Toast 由 ui.toast 转发（stores/ui.ts 薄适配）；
       ConfirmDialog 由各页 useConfirm() 驱动。两者都必须在根层挂载一次。 -->
  <Toast position="bottom-right"
    :pt="{ root: { style: { right: '16px', bottom: 'calc(var(--h-statusbar) + 16px)' } } }" />
  <ConfirmDialog />
  <!-- title 气泡统一由自制层显示：Chromium 原生气泡不可换肤，长文本还会撑成大片灰白 -->
  <TooltipLayer />
  <!-- 命令面板：组件常驻（全局快捷键监听不能随显隐装卸），浮层 DOM 由 v-if 控制 -->
  <CommandPalette />
  <WindowControls v-if="fullscreen" class="fixed right-2 top-2 z-[80]" />
</template>
