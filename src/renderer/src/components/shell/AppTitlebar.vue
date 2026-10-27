<script setup lang="ts">
/**
 * 自绘标题栏（40px）。Aura 没有桌面标题栏的原型，这里按 Aura 的语言补齐：
 *  - 只用 hairline 分隔，不用阴影
 *  - 工作空间切换器 = 「白底 + hairline + 12px 圆角」的次级控件（不是胶囊）
 *  - 窗口控制 hover 一律用 #f1f5f9；关闭键的「最强」反馈用 Ink，不引入红色
 *
 * 三个窗口按钮共用同一串工具类，写成常量而不是复制三遍：
 * UnoCSS 扫描的是文件文本，script 里的完整类名同样会被收集。
 */
import { computed } from 'vue'
import { useRoute } from 'vue-router'
import { useSettingsStore } from '@/stores/settings'
import { useUiStore } from '@/stores/ui'
import { api } from '@/lib/api'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiButton from '@/ui/UiButton.vue'
import UiIcon from '@/ui/UiIcon.vue'
import { shortPath } from '@/lib/format'

const settings = useSettingsStore()
const ui = useUiStore()
const route = useRoute()

const isMac = computed(() => settings.appInfo?.platform === 'darwin')

/**
 * 路由 → 视图文件。标题栏同时给出「当前路由」与「对应源文件」，
 * 排查问题时不用再回 router/index.ts 反查这个页面在哪个 .vue 里。
 */
const VIEW_FILES: Record<string, string> = {
  dashboard: 'views/DashboardView.vue',
  workspace: 'views/WorkspaceView.vue',
  'workflow-editor': 'views/WorkflowEditorView.vue',
  'project-canvas': 'views/ProjectCanvasView.vue',
  logs: 'views/LogsView.vue',
  datasources: 'views/DataSourcesView.vue',
  settings: 'views/SettingsView.vue',
  lab: 'views/LabView.vue'
}

const routePath = computed(() => `#${route.fullPath}`)
const viewFile = computed(() => VIEW_FILES[String(route.name ?? '')] ?? '')
const routeDetail = computed(() =>
  viewFile.value ? `${routePath.value} → src/renderer/src/${viewFile.value}` : routePath.value
)

const WIN_BTN_CLASS =
  'inline-flex h-[var(--h-titlebar)] w-[44px] cursor-pointer items-center justify-center border-0 bg-transparent text-[13px] text-2 transition-colors duration-[var(--t-fast)] hover:bg-subtle hover:text-1'

/** 点击复制完整定位串（路由 + 源文件），粘进编辑器或聊天窗口即可直达 */
async function copyRoute(): Promise<void> {
  await api.clipboard.writeText(routeDetail.value)
  ui.toast('已复制路由与源文件路径', 'neutral')
}

async function pickWorkspace(): Promise<void> {
  const dir = await api.app.pickDirectory({
    title: '选择工作空间目录',
    defaultPath: settings.settings?.workspaceDir
  })
  if (!dir) return
  await settings.update({ workspaceDir: dir })
  ui.toast('工作空间已切换，重启后生效', 'warning')
}

async function openWorkspace(): Promise<void> {
  if (settings.settings?.workspaceDir) await api.app.revealPath(settings.settings.workspaceDir)
}
</script>

<template>
  <header
    class="drag-region flex flex-none items-center justify-between h-[var(--h-titlebar)] bg-rail pl-[12px]"
    :class="isMac && 'pl-[76px]'"
  >
    <div class="flex min-w-0 items-center gap-[6px]">
      <!-- 次级控件：白底 + hairline + 12px 圆角（Aura 的 White Outline 语言） -->
      <UiButton
        variant="secondary"
        size="sm"
        class="!h-[28px] max-w-[380px] !gap-[8px] !px-[10px] !text-[12px]"
        title="切换工作空间目录"
        @click="pickWorkspace"
      >
        <UiIcon name="folder" class="flex-none text-[13px]" />
        <span class="flex-none whitespace-nowrap font-600 text-1">{{ settings.workspaceName }}</span>
        <span class="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap font-[var(--font-mono)] text-[11px] text-3">{{ shortPath(settings.settings?.workspaceDir ?? '', 34) }}</span>
        <UiIcon name="sort-alt" class="flex-none text-[11px] text-3" />
      </UiButton>

      <UiIconButton
        icon="folder-open"
        size="sm"
        variant="ghost"
        title="在文件管理器中打开工作空间"
        @click="openWorkspace"
      />
    </div>

    <div class="flex h-full min-w-0 flex-1 items-center justify-center px-[12px]">
      <!-- 路由芯片：标题栏里的「我在哪」指示器，只做显示与复制，不参与导航 -->
      <UiButton
        v-if="viewFile"
        variant="bare"
        class="inline-flex h-[22px] max-w-full min-w-0 cursor-pointer items-center gap-[6px] whitespace-nowrap rounded-[var(--r-chip)] border border-transparent px-[8px] font-[var(--font-mono)] text-[11px] text-3 transition-colors duration-[var(--t-fast)] hover:border-hairline hover:bg-surface hover:text-body focus-visible:outline-1 focus-visible:outline-[var(--ring-border)] focus-visible:[box-shadow:0_0_0_3px_var(--ring-color)]"
        :title="`${routeDetail}\n点击复制`"
        @click="copyRoute"
      >
        <UiIcon name="code" class="flex-none" />
        <span class="overflow-hidden text-ellipsis whitespace-nowrap flex-[0_1_auto]">{{ routePath }}</span>
        <!-- 文件名退到更弱的层级；窗口窄时它先被裁掉（flex-shrink 2） -->
        <span class="flex-none text-3">→</span>
        <span class="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap flex-[0_2_auto] text-3">{{ viewFile }}</span>
      </UiButton>
    </div>

    <div v-if="!isMac" class="flex flex-none items-stretch">
      <button :class="WIN_BTN_CLASS" title="最小化" type="button" @click="api.window.minimize()">
        <UiIcon name="minus" />
      </button>
      <button
        :class="WIN_BTN_CLASS"
        :title="ui.maximized ? '向下还原' : '最大化'"
        type="button"
        @click="api.window.toggleMaximize()"
      >
        <UiIcon :name="ui.maximized ? 'clone' : 'window-maximize'" />
      </button>
      <!-- 关闭：用 Ink 表达「最强反馈」，不破坏 chrome 无彩色的规则 -->
      <button
        :class="[WIN_BTN_CLASS, 'hover:!bg-[var(--surface-inverse)] hover:!text-[var(--text-inverse)]']"
        title="关闭"
        type="button"
        @click="api.window.close()"
      >
        <UiIcon name="times" />
      </button>
    </div>
  </header>
</template>
