<script setup lang="ts">
/**
 * 命令面板（Ctrl / Cmd + K）。
 *
 * 设计语言沿用 shell：hairline 结构、极轻阴影、颜色全走 token（暗色自动适配）。
 * 不引第三方 fuzzy 库：命令总量 <50 条，「小写 includes」的过滤体验已经足够；
 * 键盘模型对齐 VS Code：↑↓ 选择、Enter 执行、Esc 关闭，输入即过滤并重置选中。
 *
 * 主题命令走 settings.update（持久化 + 广播），与设置页语义一致；
 * 轨道上的循环按钮只改前端预览，两者并存不冲突。
 * 组件常驻挂载（快捷键监听不能随浮层显隐而装卸），v-if 只控制浮层 DOM。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { api } from '@/lib/api'
import { themeMode } from '@/design/theme'
import { useSettingsStore } from '@/stores/settings'
import { useUiStore } from '@/stores/ui'
import UiIcon from '@/ui/UiIcon.vue'
import UiKbd from '@/ui/UiKbd.vue'
import type { IconName } from '@/ui/icons'
import type { WorkflowType } from '@shared/types'

type Group = 'navigate' | 'actions' | 'theme'

interface Command {
  id: string
  group: Group
  title: string
  /** 过滤用的补充关键词（含英文别名），只参与匹配不展示 */
  keywords: string
  icon: IconName
  run: () => void | Promise<void>
}

const router = useRouter()
const { t } = useI18n()
const settings = useSettingsStore()
const ui = useUiStore()

const open = ref(false)
const query = ref('')
const active = ref(0)
const listEl = ref<HTMLElement | null>(null)

const isMac = computed(() => settings.appInfo?.platform === 'darwin')

/* ---- 开关 ---- */

function openPalette(): void {
  open.value = true
  query.value = ''
  active.value = 0
}

function close(): void {
  open.value = false
}

function toggle(): void {
  if (open.value) close()
  else openPalette()
}

watch(open, async (visible) => {
  if (!visible) return
  await nextTick()
  document.getElementById('palette-input')?.focus()
})

/* ---- 动作实现 ---- */

function navTo(path: string): void {
  void router.push(path)
}

/** 直接创建并进入编辑器；命名走默认名，重命名交给编辑器内的既有流程 */
async function createWorkflow(type: WorkflowType): Promise<void> {
  try {
    const wf = await api.workflow.create({ name: t('commandPalette.newName'), type })
    await router.push(`/workflow/${wf.id}`)
    ui.toast(t('commandPalette.toastCreated'), 'success')
  } catch (e) {
    ui.toast(t('commandPalette.toastFailed'), 'danger', e instanceof Error ? e.message : String(e))
  }
}

function switchTheme(mode: 'light' | 'dark' | 'chipGray'): void {
  void settings.update({ theme: mode })
}

/** 三态循环的下一个主题（与轨道按钮同序，但走持久化通道） */
function nextTheme(): void {
  const current = themeMode.value
  switchTheme(current === 'light' ? 'dark' : current === 'dark' ? 'chipGray' : 'light')
}

/* ---- 命令注册 ---- */

const commands = computed<Command[]>(() => [
  { id: 'nav.dashboard', group: 'navigate', title: t('nav.run'), keywords: 'dashboard run 运行 面板', icon: 'home', run: () => navTo('/dashboard') },
  { id: 'nav.workspace', group: 'navigate', title: t('nav.workspace'), keywords: 'workspace 空间 工作流列表', icon: 'sparkles', run: () => navTo('/workspace') },
  { id: 'nav.logs', group: 'navigate', title: t('nav.logs'), keywords: 'logs 日志 历史', icon: 'clipboard', run: () => navTo('/logs') },
  { id: 'nav.datasources', group: 'navigate', title: t('nav.datasources'), keywords: 'datasource 数据源 database', icon: 'database', run: () => navTo('/datasources') },
  { id: 'nav.board', group: 'navigate', title: t('nav.board'), keywords: 'board dashboard 看板 数据 展示', icon: 'chart-line', run: () => navTo('/board') },
  { id: 'nav.report', group: 'navigate', title: t('nav.report'), keywords: 'report narrative analysis 报告 叙事 分析 推送', icon: 'file-pdf', run: () => navTo('/reportdoc') },
  { id: 'nav.settings', group: 'navigate', title: t('nav.settings'), keywords: 'settings 设置 偏好', icon: 'cog', run: () => navTo('/settings') },
  { id: 'nav.lab', group: 'navigate', title: t('commandPalette.lab'), keywords: 'lab test 测试页 实验', icon: 'ethereum', run: () => navTo('/lab') },

  { id: 'new.page', group: 'actions', title: t('commandPalette.newPage'), keywords: 'new page workflow 新建 流程', icon: 'grid-2', run: () => createWorkflow('page') },
  { id: 'new.http', group: 'actions', title: t('commandPalette.newHttp'), keywords: 'new http workflow 新建 请求', icon: 'share-alt', run: () => createWorkflow('http') },
  { id: 'new.script', group: 'actions', title: t('commandPalette.newScript'), keywords: 'new script workflow 新建 脚本', icon: 'file-edit', run: () => createWorkflow('script') },

  { id: 'theme.light', group: 'theme', title: t('nav.toLight'), keywords: 'theme light 明亮 亮色', icon: 'sun', run: () => switchTheme('light') },
  { id: 'theme.dark', group: 'theme', title: t('nav.toDark'), keywords: 'theme dark 暗色 深色', icon: 'moon', run: () => switchTheme('dark') },
  { id: 'theme.next', group: 'theme', title: t('commandPalette.nextTheme'), keywords: 'theme next 切换主题 循环', icon: 'palette', run: () => nextTheme() }
])

const GROUP_LABEL = computed<Record<Group, string>>(() => ({
  navigate: t('commandPalette.groups.navigate'),
  actions: t('commandPalette.groups.actions'),
  theme: t('commandPalette.groups.theme')
}))

/* ---- 过滤、分组与键盘导航 ---- */

const flat = computed<Command[]>(() => {
  const q = query.value.trim().toLowerCase()
  if (!q) return commands.value
  return commands.value.filter((c) => `${c.title} ${c.keywords}`.toLowerCase().includes(q))
})

watch(query, () => {
  active.value = 0
})

function showGroupHeader(index: number): boolean {
  return index === 0 || flat.value[index - 1].group !== flat.value[index].group
}

/** 选中项滚动跟随（block:nearest 避免整列跳动） */
watch(active, async () => {
  await nextTick()
  listEl.value?.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' })
})

function onInputKeydown(e: KeyboardEvent): void {
  const len = flat.value.length
  if (!len) {
    if (e.key === 'Escape') close()
    return
  }
  if (e.key === 'ArrowDown') {
    e.preventDefault()
    active.value = (active.value + 1) % len
  } else if (e.key === 'ArrowUp') {
    e.preventDefault()
    active.value = (active.value - 1 + len) % len
  } else if (e.key === 'Enter') {
    e.preventDefault()
    void runCommand(flat.value[Math.min(active.value, len - 1)])
  } else if (e.key === 'Escape') {
    close()
  }
}

async function runCommand(cmd: Command): Promise<void> {
  close()
  await cmd.run()
}

/* ---- 全局快捷键 ---- */

function onGlobalKey(e: KeyboardEvent): void {
  if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
    e.preventDefault()
    toggle()
  }
}

onMounted(() => window.addEventListener('keydown', onGlobalKey, true))
onBeforeUnmount(() => window.removeEventListener('keydown', onGlobalKey, true))
</script>

<template>
  <div v-if="open" class="fixed inset-0 z-[var(--z-modal)] flex items-start justify-center pt-[14vh]">
    <!-- 遮罩：点击空白关闭 -->
    <div class="absolute inset-0 bg-[var(--surface-scrim)]" @click="close" />

    <div
      class="relative w-[560px] max-w-[calc(100vw-32px)] overflow-hidden rounded-[var(--r-card)] border border-hairline bg-[var(--surface-panel)] shadow-[var(--shadow-float)]"
    >
      <div class="flex h-[44px] items-center gap-[var(--pad-panel-sm)] border-b border-hairline px-[var(--pad-row)]">
        <UiIcon name="search-plus" size="14" class="text-3" />
        <input
          id="palette-input"
          v-model="query"
          class="h-full flex-1 border-0 bg-transparent p-0 text-[13px] text-1 outline-none placeholder:text-3"
          :placeholder="t('commandPalette.placeholder')"
          spellcheck="false"
          @keydown="onInputKeydown"
        />
        <UiKbd>Esc</UiKbd>
      </div>

      <div ref="listEl" class="max-h-[360px] overflow-y-auto py-[var(--pad-chip)]">
        <template v-if="flat.length">
          <template v-for="(cmd, i) in flat" :key="cmd.id">
            <div
              v-if="showGroupHeader(i)"
              class="px-[var(--pad-row)] pb-[4px] pt-[8px] text-[11px] font-600 uppercase tracking-wide text-3"
            >
              {{ GROUP_LABEL[cmd.group] }}
            </div>
            <button
              type="button"
              class="flex h-[36px] w-full cursor-pointer items-center gap-[var(--pad-panel-sm)] border-0 px-[var(--pad-row)] text-left text-[13px] text-1 transition-colors duration-[var(--t-fast)]"
              :class="i === active ? 'bg-[var(--surface-selected)]' : 'bg-transparent'"
              :data-active="i === active"
              @click="runCommand(cmd)"
              @mouseenter="active = i"
            >
              <UiIcon :name="cmd.icon" size="13" class="text-2" />
              <span class="flex-1 truncate">{{ cmd.title }}</span>
            </button>
          </template>
        </template>
        <div v-else class="px-[var(--pad-row)] py-[28px] text-center text-[12px] text-3">
          {{ t('commandPalette.empty') }}
        </div>
      </div>

      <div class="flex h-[32px] items-center gap-[4px] border-t border-hairline px-[var(--pad-row)] text-[11px] text-3">
        <UiKbd>{{ isMac ? '⌘' : 'Ctrl' }}</UiKbd>
        <UiKbd>K</UiKbd>
        <span class="ml-[4px] mr-[var(--pad-panel-sm)]">{{ t('commandPalette.footerOpen') }}</span>
        <span class="ml-auto flex items-center gap-[4px]">
          <UiKbd>↑</UiKbd>
          <UiKbd>↓</UiKbd>
          {{ t('commandPalette.footerSelect') }}
          <UiKbd class="ml-[var(--pad-chip)]">↵</UiKbd>
          {{ t('commandPalette.footerRun') }}
        </span>
      </div>
    </div>
  </div>
</template>
