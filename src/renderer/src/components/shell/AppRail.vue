<template>
  <nav class="hairline-r flex flex-none flex-col items-center w-[var(--w-rail)] bg-rail pt-[12px] pb-[16px]">
    <!-- 产品标记：白色方块 + hairline；同时是测试页入口（原 microchip 图标项已移除） -->
    <button
      class="mb-[20px] flex h-[40px] w-[40px] cursor-pointer items-center justify-center border border-hairline rounded-[var(--r-card)] bg-surface p-0 text-[18px] text-1 transition-colors duration-[var(--t-fast)] hover:bg-subtle focus-visible:outline-1 focus-visible:outline-[var(--ring-border)] focus-visible:[box-shadow:0_0_0_3px_var(--ring-color)]"
      title="FlowPilot"
      aria-label="打开测试页"
      type="button"
      @click="openLab"
    >
      <UiIcon name="ethereum" size="23" />
    </button>

    <div class="flex flex-col items-center gap-[8px]">
      <!-- 原生 <button>：导航块的外观全部由工具类接管，PrimeVue Button 只会再叠一层
           带 padding 与 999px 圆角的 .p-button，反而把方形导航块变成圆形 -->
      <button
        v-for="item in items"
        :key="item.key"
        class="flex h-[35px] w-[35px] cursor-pointer items-center justify-center border-0 rounded-[10px] bg-transparent text-[16px] text-body transition-colors duration-[var(--t-fast)] hover:bg-subtle hover:text-1 focus-visible:outline-1 focus-visible:outline-[var(--ring-border)] focus-visible:[box-shadow:0_0_0_3px_var(--ring-color)]"
        :class="activeKey === item.key && '!bg-[var(--surface-selected)] !text-[var(--text-primary)] hover:!bg-[var(--surface-selected)] hover:!text-[var(--text-primary)]'"
        :title="item.label"
        :aria-label="item.label"
        type="button"
        @click="go(item)"
      >
        <UiIcon :name="item.icon" size="14" />
      </button>

      <!-- AI 聊天：独立页面入口（聊天独立到窗口后隐藏，独立窗口关闭时广播恢复） -->
      <button
        v-if="!ui.chatDetached"
        class="flex h-[35px] w-[35px] cursor-pointer items-center justify-center border-0 rounded-[10px] bg-transparent text-[16px] text-body transition-colors duration-[var(--t-fast)] hover:bg-subtle hover:text-1 focus-visible:outline-1 focus-visible:outline-[var(--ring-border)] focus-visible:[box-shadow:0_0_0_3px_var(--ring-color)]"
        :class="route.path.startsWith('/chat') && '!bg-[var(--surface-selected)] !text-[var(--text-primary)] hover:!bg-[var(--surface-selected)] hover:!text-[var(--text-primary)]'"
        title="AI 聊天"
        aria-label="AI 聊天"
        type="button"
        @click="goChat"
      >
        <UiIcon name="comment" size="14" />
      </button>
    </div>

    <div class="mt-auto flex flex-col items-center gap-[8px]">
      <!-- 主题三态循环：明亮 → 暗色 → chip gray → 明亮（图标 = 下一个主题） -->
      <button
        class="flex h-[35px] w-[35px] cursor-pointer items-center justify-center border-0 rounded-[10px] bg-transparent text-[16px] text-body transition-colors duration-[var(--t-fast)] hover:bg-subtle hover:text-1 focus-visible:outline-1 focus-visible:outline-[var(--ring-border)] focus-visible:[box-shadow:0_0_0_3px_var(--ring-color)]"
        :title="themeMeta.label"
        aria-label="切换主题"
        type="button"
        @click="cycleTheme"
      >
        <UiIcon :name="themeMeta.icon" size="14" />
      </button>

      <!-- 版本头像（32px 圆形）：Aura 轨道底部的收尾元素 -->
      <div
        class="mt-[4px] flex h-[32px] w-[32px] cursor-default items-center justify-center text-[11px] font-600 tabular text-2"
        :title="`FlowPilot v${version}`"
      >
        {{ version.split('.').slice(0, 2).join('.') }}
      </div>
    </div>
  </nav>
</template>
<script setup lang="ts">
/**
 * 图标轨道（Aura Icon Rail / Framer 皮肤下同构）。
 * 图标一律走 ui/icons.ts 的注册表：这里只声明「用哪个图标」，不 import 任何图标组件 ——
 * 否则加一个导航项就要多一行 import，且「全应用用了哪些图标」再也无从查看。
 */
import { computed } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { cycleTheme, nextTheme } from '@/design/theme'
import { useSettingsStore } from '@/stores/settings'
import { useUiStore } from '@/stores/ui'
import UiIcon from '@/ui/UiIcon.vue'
import type { IconName } from '@/ui/icons'

const route = useRoute()
const router = useRouter()
const settings = useSettingsStore()
const ui = useUiStore()

interface RailItem {
  key: string
  label: string
  icon: IconName
  to: string
  match: string
}
const items: RailItem[] = [
  { key: 'run', label: '运行', icon: 'home', to: '/dashboard', match: '/dashboard' },
  { key: 'workspace', label: '空间', icon: 'sparkles', to: '/workspace', match: '/workspace' },
  { key: 'logs', label: '日志', icon: 'clipboard', to: '/logs', match: '/logs' },
  { key: 'datasources', label: '数据源', icon: 'database', to: '/datasources', match: '/datasources' },
  { key: 'settings', label: '设置', icon: 'cog', to: '/settings', match: '/settings' }
]

const activeKey = computed(() => items.find((i) => route.path.startsWith(i.match))?.key ?? '')

const version = computed(() => settings.appInfo?.appVersion ?? '0.0.0')

/**
 * 三态循环「下一个主题」的图标与提示：按钮表达的是「点下去会切到哪」，
 * 所以文案/图标都跟着 nextTheme 走；三态之外（system / ocean 等彩色主题）回落到明亮。
 */
const THEME_META: Record<string, { label: string; icon: IconName }> = {
  light: { label: '切换到明亮主题', icon: 'sun' },
  dark: { label: '切换到暗色主题', icon: 'moon' },
  chipGray: { label: '切换到暖色调主题', icon: 'palette' }
}

const themeMeta = computed(() => THEME_META[nextTheme.value] ?? THEME_META.light)

function go(item: RailItem): void {
  void router.push(item.to)
}

/** 品牌方块 = 测试页（Lab）入口 */
function openLab(): void {
  void router.push('/lab')
}

/** AI 聊天独立页 */
function goChat(): void {
  void router.push('/chat')
}
</script>
