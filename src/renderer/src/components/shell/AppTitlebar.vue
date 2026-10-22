<script setup lang="ts">
/**
 * 自绘标题栏（40px）。Aura 没有桌面标题栏的原型，这里按 Aura 的语言补齐：
 *  - 只用 hairline 分隔，不用阴影
 *  - 工作空间切换器 = 「白底 + hairline + 8px 圆角」的次级控件（不是胶囊）
 *  - 窗口控制 hover 一律用 #f1f5f9；关闭键的「最强」反馈用 Ink，不引入红色
 */
import { computed } from 'vue'
import { useRoute } from 'vue-router'
import { useSettingsStore } from '@/stores/settings'
import { useUiStore } from '@/stores/ui'
import { api } from '@/lib/api'
import UiIconButton from '@/ui/UiIconButton.vue'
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
  settings: 'views/SettingsView.vue'
}

const routePath = computed(() => `#${route.fullPath}`)
const viewFile = computed(() => VIEW_FILES[String(route.name ?? '')] ?? '')
const routeDetail = computed(() =>
  viewFile.value ? `${routePath.value} → src/renderer/src/${viewFile.value}` : routePath.value
)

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
  <header class="titlebar drag-region" :class="{ mac: isMac }">
    <div class="left">
      <button class="workspace" title="切换工作空间目录" type="button" @click="pickWorkspace">
        <UiIcon name="folder" />
        <span class="ws-name">{{ settings.workspaceName }}</span>
        <span class="ws-path">{{ shortPath(settings.settings?.workspaceDir ?? '', 34) }}</span>
        <UiIcon name="sort-alt" class="caret" />
      </button>

      <UiIconButton
        icon="folder-open"
        size="sm"
        variant="ghost"
        title="在文件管理器中打开工作空间"
        @click="openWorkspace"
      />
    </div>

    <div class="center">
      <button
        v-if="viewFile"
        class="route"
        type="button"
        :title="`${routeDetail}\n点击复制`"
        @click="copyRoute"
      >
        <UiIcon name="code" class="route-icon" />
        <span class="route-path">{{ routePath }}</span>
        <span class="route-file">{{ viewFile }}</span>
      </button>
    </div>

    <div v-if="!isMac" class="controls">
      <button class="win-btn" title="最小化" type="button" @click="api.window.minimize()">
        <UiIcon name="minus" />
      </button>
      <button
        class="win-btn"
        :title="ui.maximized ? '向下还原' : '最大化'"
        type="button"
        @click="api.window.toggleMaximize()"
      >
        <UiIcon :name="ui.maximized ? 'clone' : 'window-maximize'" />
      </button>
      <button class="win-btn close" title="关闭" type="button" @click="api.window.close()">
        <UiIcon name="times" />
      </button>
    </div>
  </header>
</template>

<style scoped>
.titlebar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex: none;
  height: var(--h-titlebar);
  padding-left: 12px;
  /* 与图标轨、状态栏同属「外壳」层，因此同样是 Shell Gray */
  background: var(--surface-rail);
}

.titlebar.mac {
  padding-left: 76px;
}

.left {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

/* 次级控件：白底 + hairline + 12px 圆角（Aura 的 White Outline 语言） */
.workspace {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  max-width: 380px;
  height: 28px;
  padding: 0 10px;
  border: 1px solid var(--border-default);
  border-radius: var(--r-btn);
  background: var(--surface-panel);
  color: var(--text-body);
  font-family: inherit;
  font-size: 12px;
  cursor: pointer;
  transition: background var(--t-fast) var(--ease), border-color var(--t-fast) var(--ease);
}

.workspace:hover {
  background: var(--surface-hover);
  border-color: var(--border-strong);
}

.workspace:focus-visible {
  outline: 1px solid var(--ring-border);
  box-shadow: 0 0 0 3px var(--ring-color);
}

.ws-name {
  font-weight: 600;
  color: var(--text-primary);
  white-space: nowrap;
}

.ws-path {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-tertiary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.caret {
  flex: none;
  font-size: 11px;
  color: var(--text-tertiary);
}

.center {
  display: flex;
  align-items: center;
  justify-content: center;
  flex: 1;
  min-width: 0;
  height: 100%;
  padding: 0 12px;
}

/* 路由芯片：标题栏里的「我在哪」指示器，只做显示与复制，不参与导航 */
.route {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  min-width: 0;
  height: 22px;
  padding: 0 8px;
  border: 1px solid transparent;
  border-radius: var(--r-chip);
  background: transparent;
  color: var(--text-tertiary);
  font-family: var(--font-mono);
  font-size: 11px;
  cursor: pointer;
  transition: background var(--t-fast) var(--ease), color var(--t-fast) var(--ease),
    border-color var(--t-fast) var(--ease);
}

.route:hover {
  background: var(--surface-panel);
  border-color: var(--border-default);
  color: var(--text-body);
}

.route:focus-visible {
  outline: 1px solid var(--ring-border);
  box-shadow: 0 0 0 3px var(--ring-color);
}

.route-icon {
  flex: none;
}

.route-path,
.route-file {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 路由是主信息，文件名退到更弱的层级；窗口窄时文件名先被裁掉 */
.route-path {
  flex: 0 1 auto;
  color: inherit;
}

.route-file {
  flex: 0 2 auto;
  min-width: 0;
  color: var(--text-tertiary);
}

.route-file::before {
  content: '→';
  margin-right: 6px;
  color: var(--text-tertiary);
}

.controls {
  display: flex;
  align-items: stretch;
  flex: none;
}

.win-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 44px;
  height: var(--h-titlebar);
  border: none;
  background: transparent;
  color: var(--text-secondary);
  font-size: 13px;
  cursor: pointer;
  transition: background var(--t-fast) var(--ease), color var(--t-fast) var(--ease);
}

.win-btn:hover {
  background: var(--surface-chip);
  color: var(--text-primary);
}

/* 关闭：用 Ink 表达「最强反馈」，不破坏 chrome 无彩色的规则 */
.win-btn.close:hover {
  background: var(--surface-inverse);
  color: var(--text-inverse);
}
</style>
