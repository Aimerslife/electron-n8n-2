<script setup lang="ts">
import { useRoute } from 'vue-router'
import Toast from 'primevue/toast'
import AppTitlebar from '@/components/shell/AppTitlebar.vue'
import AppRail from '@/components/shell/AppRail.vue'
import StatusBar from '@/components/shell/StatusBar.vue'
import RobotGlow from '@/components/shell/RobotGlow.vue'
import TooltipLayer from '@/components/shell/TooltipLayer.vue'
import WindowControls from '@/components/shell/WindowControls.vue'
import CommandPalette from '@/components/shell/CommandPalette.vue'
import UiButton from '@/ui/UiButton.vue'
import UiDialog from '@/ui/UiDialog.vue'
import UiIcon from '@/ui/UiIcon.vue'
import { api, ev, onEvent } from '@/lib/api'
import type { CloseConfirmPayload } from '@shared/api'
import { useSettingsStore } from '@/stores/settings'
import { useUiStore } from '@/stores/ui'
import { useRunStore } from '@/stores/run'
import { useBrowserStore } from '@/stores/browser'
import { useRobotStore } from '@/stores/robot'
import { useI18n } from 'vue-i18n'

const route = useRoute()
const router = useRouter()
const settings = useSettingsStore()
const ui = useUiStore()
const run = useRunStore()
const browser = useBrowserStore()
const robot = useRobotStore()
const { t } = useI18n()

/** 全屏页面：隐藏标题栏 / 侧栏 / 状态栏，内容直接铺满窗口 */
const fullscreen = computed(() => route.meta.fullscreen === true)
/** 独立 AI 聊天窗口（hash 带 ?detached=1）：精简布局，无侧栏与工作区标题栏 */
const detached = computed(() => route.query.detached === '1')

/** macOS 红绿灯让位：标题栏左侧留出系统按钮区（与 AppTitlebar 同规则） */
const isMac = computed(() => settings.appInfo?.platform === 'darwin')

/** 独立窗口名：标题栏 chip 显示当前窗口的职责 */
const detachedWindowTitle = computed(() =>
  route.path.startsWith('/browser') ? t('titlebar.detachedBrowser') : t('aiWorkflow.title')
)
/** 窗口名 chip 的图标：与主窗口「图标+文字」chip 语言一致 */
const detachedWindowIcon = computed(() => (route.path.startsWith('/browser') ? 'globe' : 'comment'))

/** 关闭确认：文案由主进程按系统语言生成，这里只负责按项目风格呈现 */
const closeConfirm = ref<CloseConfirmPayload | null>(null)
// 必须在 setup 阶段就订阅：关闭是随时可能发生的全局动作，
// 不能排在 onMounted 里那一串 await（设置/运行实例加载）之后，否则早到的请求会被漏掉。
const offCloseConfirm = onEvent(ev.closeConfirm, (payload) => {
  closeConfirm.value = payload
})

async function respondCloseConfirm(confirm: boolean): Promise<void> {
  try {
    await api.app.confirmClose(confirm)
    closeConfirm.value = null
  } catch (error) {
    // 回传失败不能悄悄吞掉：否则主进程还在等回答，后续点关闭会被一直忽略
    ui.toast(
      `关闭确认回传失败：${error instanceof Error ? error.message : String(error)}`,
      'danger'
    )
  }
}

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
  offCloseConfirm()
  disposers.forEach((off) => off())
  disposers = []
})
</script>

<template>
  <!-- 独立窗口（聊天 / 浏览器）：精简标题栏与主窗口同语言 = 产品方块 + 窗口名 chip（白底
       + hairline，Aura White Outline）+ 窗口控制；中段保持 drag-region 可拖动窗口 -->
  <header
    v-if="detached"
    class="hairline-b drag-region flex flex-none items-center justify-between gap-[8px] h-[var(--h-titlebar)] bg-rail pl-[var(--pad-panel-md)]"
    :class="isMac && 'pl-[76px]'"
  >
    <div class="flex min-w-0 flex-none items-center gap-[var(--pad-chip)]">
      <div class="flex h-[28px] w-[28px] flex-none items-center justify-center border border-hairline rounded-[var(--r-field)] bg-surface text-[14px] text-1">
        <UiIcon name="ethereum" size="16" />
      </div>
      <span
        class="inline-flex h-[28px] items-center gap-[6px] whitespace-nowrap rounded-[var(--r-field)] border border-hairline bg-surface px-[var(--pad-panel-sm)] text-[12px] font-600 text-1"
      >
        <UiIcon :name="detachedWindowIcon" size="12" class="flex-none text-2" />
        {{ detachedWindowTitle }}
      </span>
    </div>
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

  <!-- 独立窗口状态栏：与主窗口同一份实现，补齐「标题栏→内容→状态栏」三明治外壳 -->
  <StatusBar v-if="!fullscreen" />
  <RobotGlow />
  <!-- PrimeVue 官方浮层：Toast 由 ui.toast 转发（stores/ui.ts 薄适配）。
       确认弹窗已统一到自建 ConfirmDialog（2026-12-03 摘除 PrimeVue ConfirmDialog） -->
  <Toast position="bottom-right"
    :pt="{ root: { style: { right: '16px', bottom: 'calc(var(--h-statusbar) + 16px)' } } }" />
  <!-- 关闭确认：主进程只在有运行中/排期实例时推送，用项目对话框替代系统原生弹窗 -->
  <UiDialog
    :open="!!closeConfirm"
    :title="closeConfirm?.title ?? ''"
    :width="480"
    :close-on-scrim="false"
    @close="respondCloseConfirm(false)"
  >
    <div v-if="closeConfirm" class="flex items-start gap-[12px]">
      <span class="mt-[2px] flex-none text-[var(--state-warning)]">
        <UiIcon name="exclamation-triangle" :size="18" />
      </span>
      <div class="min-w-0 flex-1">
        <p class="m-0 text-[13px] font-600 leading-[1.6] text-1">{{ closeConfirm.message }}</p>
        <div class="mt-[10px] rounded-[var(--r-field)] bg-subtle px-[10px] py-[8px] text-[12px] leading-[1.7] text-2">
          <p v-for="line in closeConfirm.details" :key="line" class="m-0">{{ line }}</p>
          <p class="m-0 mt-[6px]">{{ closeConfirm.footnote }}</p>
        </div>
      </div>
    </div>
    <template #footer>
      <div v-if="closeConfirm" class="flex justify-end gap-[8px]">
        <UiButton variant="secondary" @click="respondCloseConfirm(false)">
          {{ closeConfirm.cancelText }}
        </UiButton>
        <UiButton variant="danger" @click="respondCloseConfirm(true)">
          {{ closeConfirm.confirmText }}
        </UiButton>
      </div>
    </template>
  </UiDialog>
  <!-- title 气泡统一由自制层显示：Chromium 原生气泡不可换肤，长文本还会撑成大片灰白 -->
  <TooltipLayer />
  <!-- 命令面板：组件常驻（全局快捷键监听不能随显隐装卸），浮层 DOM 由 v-if 控制 -->
  <CommandPalette />
  <WindowControls v-if="fullscreen" class="fixed right-2 top-2 z-[var(--z-fullscreen)]" />
</template>
