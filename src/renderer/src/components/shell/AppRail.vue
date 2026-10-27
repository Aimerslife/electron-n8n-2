<template>
  <nav class="flex flex-none flex-col items-center w-[var(--w-rail)] bg-rail pt-[12px] pb-[16px]">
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
        :class="activeKey === item.key && '!bg-[var(--surface-inverse)] !text-[var(--text-inverse)] hover:!bg-[var(--surface-inverse)] hover:!text-[var(--text-inverse)]'"
        :title="item.label"
        :aria-label="item.label"
        type="button"
        @click="go(item)"
      >
        <UiIcon :name="item.icon" size="14" />
      </button>
    </div>

    <div class="mt-auto flex flex-col items-center gap-[8px]">
      <button
        class="flex h-[35px] w-[35px] cursor-pointer items-center justify-center border-0 rounded-[10px] bg-transparent text-[16px] text-body transition-colors duration-[var(--t-fast)] hover:bg-subtle hover:text-1 focus-visible:outline-1 focus-visible:outline-[var(--ring-border)] focus-visible:[box-shadow:0_0_0_3px_var(--ring-color)]"
        :title="isDark ? '切换到明亮主题' : '切换到暗色主题'"
        aria-label="切换主题"
        type="button"
        @click="toggleTheme"
      >
        <UiIcon :name="isDark ? 'sun' : 'moon'" size="14" />
      </button>

      <!-- 版本头像（32px 圆形）：Aura 轨道底部的收尾元素 -->
      <div
        class="mt-[4px] flex h-[32px] w-[32px] cursor-default items-center justify-center rounded-full bg-recessed text-[11px] font-600 tabular text-2"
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
import { isDark, toggleTheme } from '@/design/theme'
import { useSettingsStore } from '@/stores/settings'
import UiIcon from '@/ui/UiIcon.vue'
import type { IconName } from '@/ui/icons'

const route = useRoute()
const router = useRouter()
const settings = useSettingsStore()

interface RailItem {
  key: string
  label: string
  icon: IconName
  to: string
  match: string
}
const items: RailItem[] = [
  { key: 'run', label: '运行', icon: 'home', to: '/', match: '/' },
  { key: 'workspace', label: '空间', icon: 'sparkles', to: '/workspace', match: '/workspace' },
  { key: 'logs', label: '日志', icon: 'clipboard', to: '/logs', match: '/logs' },
  { key: 'datasources', label: '数据源', icon: 'database', to: '/datasources', match: '/datasources' },
  { key: 'settings', label: '设置', icon: 'cog', to: '/settings', match: '/settings' }
]

const activeKey = computed(
  () =>
    items.find((i) => i.match !== '/' && route.path.startsWith(i.match))?.key ??
    (route.path === '/' ? 'run' : '')
)

const version = computed(() => settings.appInfo?.appVersion ?? '0.0.0')

function go(item: RailItem): void {
  void router.push(item.to)
}

/** 品牌方块 = 测试页（Lab）入口 */
function openLab(): void {
  void router.push('/lab')
}
</script>
