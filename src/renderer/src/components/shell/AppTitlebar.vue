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
import { computed, nextTick, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useSettingsStore } from '@/stores/settings'
import { useUiStore } from '@/stores/ui'
import { useTabsStore, type TabItem } from '@/stores/tabs'
import { api } from '@/lib/api'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiButton from '@/ui/UiButton.vue'
import UiIcon from '@/ui/UiIcon.vue'
import WindowControls from './WindowControls.vue'
import { shortPath } from '@/lib/format'

const settings = useSettingsStore()
const ui = useUiStore()
const route = useRoute()
const router = useRouter()
const tabs = useTabsStore()

/* 标签页：路由变化落到激活标签（侧栏导航 = 在当前标签里跳转），点标签 = 路由跳转 */
watch(
  () => route.fullPath,
  () => tabs.syncRoute(route),
  { immediate: true }
)

function selectTab(tab: TabItem): void {
  tabs.select(tab.id)
  if (route.fullPath !== tab.path) void router.push(tab.path)
}

/** 「+」：新建标签默认打开运行面板；重复路径只会激活已有标签 */
function newTab(): void {
  tabs.open('/dashboard')
  if (route.fullPath !== '/dashboard') void router.push('/dashboard')
}

function closeTab(tab: TabItem): void {
  const wasActive = tabs.activeId === tab.id
  tabs.close(tab.id)
  if (wasActive && tabs.active && route.fullPath !== tabs.active.path) {
    void router.push(tabs.active.path)
  }
}

/* ---- 标签重命名：双击标题进入行内编辑，Enter/失焦提交、Esc 取消 ---- */
const editingId = ref('')
const editDraft = ref('')
const editInputEl = ref<HTMLInputElement | null>(null)

function setEditRef(el: unknown): void {
  editInputEl.value = (el as HTMLInputElement | null) ?? null
}

async function startEdit(tab: TabItem): Promise<void> {
  editingId.value = tab.id
  editDraft.value = tab.title
  await nextTick()
  editInputEl.value?.focus()
  editInputEl.value?.select()
}

function commitEdit(): void {
  if (editingId.value) tabs.rename(editingId.value, editDraft.value)
  editingId.value = ''
}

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
    class="hairline-b drag-region flex flex-none items-center justify-between gap-[8px] overflow-hidden h-[var(--h-titlebar)] bg-rail pl-[12px]"
    :class="isMac && 'pl-[76px]'"
  >
    <div class="flex min-w-0 flex-none items-center gap-[6px]">
      <!--
        工作空间切换器：白底 + hairline + 10px 圆角（Aura 的 White Outline 语言）。
        这里刻意用原生 <button>：PrimeVue Button 会把子节点包进 `.p-button-label`，
        名称与路径在那个 span 里没有 flex 上下文，gap 不生效、路径也无法省略号截断，
        表现就是「FlowPilotC:\Users\…」粘在一起。
      -->
      <button
        type="button"
        class="no-drag inline-flex h-[28px] max-w-[420px] min-w-0 cursor-pointer items-center gap-[8px] rounded-[var(--r-field)] border border-hairline bg-surface px-[10px] text-[12px] transition-colors duration-[var(--t-fast)] hover:bg-subtle"
        title="切换工作空间目录"
        @click="pickWorkspace"
      >
        <UiIcon name="folder" class="flex-none text-[13px] text-2" />
        <span class="flex-none whitespace-nowrap font-600 text-1">{{ settings.workspaceName }}</span>
        <span
          class="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap font-[var(--font-mono)] text-[11px] text-3"
        >{{ shortPath(settings.settings?.workspaceDir ?? '', 34) }}</span>
        <UiIcon name="sort-alt" class="flex-none text-[11px] text-3" />
      </button>

      <UiIconButton
        icon="folder-open"
        size="sm"
        variant="ghost"
        title="在文件管理器中打开工作空间"
        @click="openWorkspace"
      />
    </div>

    <!-- 标签页条：容器保持 drag-region（标签之间的空隙可拖动窗口），只有标签本身可点 -->
    <div class="flex h-full min-w-0 flex-1 items-center gap-[6px] px-[8px]">
      <!-- 自然宽度（不 flex-1）：+ 与路由芯片紧跟最后一个标签，剩余空间留给窗口拖动 -->
      <div class="flex min-w-0 flex-none items-center gap-[4px] overflow-hidden">
        <div
          v-for="tab in tabs.tabs"
          :key="tab.id"
          class="no-drag group inline-flex h-[26px] max-w-[160px] min-w-0 cursor-pointer items-center gap-[6px] rounded-[var(--r-field)] border px-[9px] text-[11px] font-600 transition-colors duration-[var(--t-fast)]"
          :class="
            tab.id === tabs.activeId
              ? 'border-hairline bg-surface text-1'
              : 'border-transparent text-2 hover:bg-subtle hover:text-1'
          "
          :title="tab.path"
          @click="selectTab(tab)"
          @click.middle="closeTab(tab)"
        >
          <!-- 双击标题重命名：编辑态渲染输入框（v-for 内的 ref 用函数式赋值，避免收集成数组） -->
          <input
            v-if="editingId === tab.id"
            :ref="setEditRef"
            v-model="editDraft"
            class="no-drag h-[18px] w-[90px] min-w-0 rounded-[4px] border border-hairline bg-surface px-[4px] text-[11px] font-600 text-1 outline-none"
            @click.stop
            @blur="commitEdit"
            @keydown.enter.prevent="commitEdit"
            @keydown.esc="editingId = ''"
          />
          <span
            v-else
            class="min-w-0 flex-1 cursor-text overflow-hidden text-ellipsis whitespace-nowrap"
            title="双击重命名"
            @dblclick.stop="startEdit(tab)"
          >{{ tab.title }}</span>
          <span
            class="no-drag flex h-[16px] w-[16px] flex-none items-center justify-center rounded-[4px] text-3 opacity-0 transition-colors duration-[var(--t-fast)] group-hover:opacity-100 hover:bg-[var(--surface-selected)] hover:text-1"
            :class="tab.id === tabs.activeId && 'opacity-100'"
            title="关闭标签页（中键同效）"
            @click.stop="closeTab(tab)"
          >
            <UiIcon name="times" size="10" />
          </span>
        </div>
      </div>
      <UiIconButton icon="plus" size="sm" variant="ghost" title="新建标签页" @click="newTab" />

      <!-- 路由芯片：紧跟标签条（不再贴窗口右缘），只做显示与复制，不参与导航 -->
      <UiButton
        v-if="viewFile"
        variant="bare"
        class="no-drag ml-[2px] inline-flex h-[22px] max-w-[280px] min-w-0 flex-none cursor-pointer items-center gap-[6px] whitespace-nowrap rounded-[var(--r-chip)] border border-transparent px-[8px] font-[var(--font-mono)] text-[11px] text-3 transition-colors duration-[var(--t-fast)] hover:border-hairline hover:bg-surface hover:text-body focus-visible:outline-1 focus-visible:outline-[var(--ring-border)] focus-visible:[box-shadow:0_0_0_3px_var(--ring-color)]"
        :title="`${routeDetail}\n点击复制`"
        @click="copyRoute"
      >
        <UiIcon name="code" class="flex-none" />
        <span class="overflow-hidden text-ellipsis whitespace-nowrap flex-[0_1_auto]">{{ routePath }}</span>
        <span class="flex-none text-3">→</span>
        <span class="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap flex-[0_2_auto] text-3">{{ viewFile }}</span>
      </UiButton>
    </div>

    <!-- 与全屏页共用同一套窗口控制 -->
    <WindowControls />
  </header>
</template>
