<template>
  <nav class="hairline-r flex flex-none flex-col items-center w-[var(--w-rail)] bg-rail pt-[var(--pad-panel-md)] pb-[16px]">
    <!-- 产品标记：白色方块 + hairline；同时是测试页入口（原 microchip 图标项已移除） -->
    <button
      class="mb-[20px] flex h-[40px] w-[40px] cursor-pointer items-center justify-center border border-hairline rounded-[var(--r-card)] bg-surface p-0 text-[18px] text-1 transition-colors duration-[var(--t-fast)] hover:bg-subtle focus-ring"
      title="FlowPilot"
      :aria-label="t('nav.openLab')"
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
        class="flex h-[35px] w-[35px] cursor-pointer items-center justify-center border-0 rounded-[var(--r-inner)] bg-transparent text-[16px] text-body transition-colors duration-[var(--t-fast)] hover:bg-subtle hover:text-1 focus-ring"
        :class="activeKey === item.key && '!bg-[var(--surface-selected)] !text-[var(--text-primary)] hover:!bg-[var(--surface-selected)] hover:!text-[var(--text-primary)]'"
        :title="t(item.labelKey)"
        :aria-label="t(item.labelKey)"
        type="button"
        @click="go(item)"
      >
        <UiIcon :name="item.icon" size="14" />
      </button>

      <!-- AI 聊天：独立页面入口（聊天独立到窗口后隐藏，独立窗口关闭时广播恢复） -->
      <button
        v-if="!ui.chatDetached"
        class="flex h-[35px] w-[35px] cursor-pointer items-center justify-center border-0 rounded-[var(--r-inner)] bg-transparent text-[16px] text-body transition-colors duration-[var(--t-fast)] hover:bg-subtle hover:text-1 focus-ring"
        :class="route.path.startsWith('/chat') && '!bg-[var(--surface-selected)] !text-[var(--text-primary)] hover:!bg-[var(--surface-selected)] hover:!text-[var(--text-primary)]'"
        :title="t('nav.chat')"
        :aria-label="t('nav.chat')"
        type="button"
        @click="goChat"
      >
        <UiIcon name="comment" size="14" />
      </button>
    </div>

    <div class="mt-auto flex flex-col items-center gap-[8px]">
      <!-- 设置：贴在轨道底部、位于开关灯上方 -->
      <button
        class="flex h-[35px] w-[35px] cursor-pointer items-center justify-center border-0 rounded-[var(--r-inner)] bg-transparent text-[16px] text-body transition-colors duration-[var(--t-fast)] hover:bg-subtle hover:text-1 focus-ring"
        :class="settingsActive && '!bg-[var(--surface-selected)] !text-[var(--text-primary)] hover:!bg-[var(--surface-selected)] hover:!text-[var(--text-primary)]'"
        :title="t('nav.settings')"
        :aria-label="t('nav.settings')"
        type="button"
        @click="openSettings"
      >
        <UiIcon name="cog" size="14" />
      </button>

      <!-- 开关灯：机器人灯光全局开关（开 = 全应用橙色背光点亮） -->
      <button
        class="flex h-[35px] w-[35px] cursor-pointer items-center justify-center border-0 rounded-[var(--r-inner)] bg-transparent text-[16px] text-body transition-colors duration-[var(--t-fast)] hover:bg-subtle hover:text-1 focus-ring"
        :class="robot.powerOn && 'rail-light-on'"
        :title="t('nav.toggleLight')"
        :aria-label="t('nav.toggleLight')"
        :aria-pressed="robot.powerOn"
        type="button"
        @click="toggleLight"
      >
        <UiIcon name="lightbulb" size="14" />
      </button>

      <!-- 主题三态循环：明亮 → 暗色 → chip gray → 明亮（图标 = 下一个主题） -->
      <button
        class="flex h-[35px] w-[35px] cursor-pointer items-center justify-center border-0 rounded-[var(--r-inner)] bg-transparent text-[16px] text-body transition-colors duration-[var(--t-fast)] hover:bg-subtle hover:text-1 focus-ring"
        :title="t(themeMeta.labelKey)"
        :aria-label="t('nav.switchTheme')"
        type="button"
        @click="cycleTheme"
      >
        <UiIcon :name="themeMeta.icon" size="14" />
      </button>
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
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'
import { cycleTheme, nextTheme } from '@/design/theme'
import { useRobotStore } from '@/stores/robot'
import { useUiStore } from '@/stores/ui'
import UiIcon from '@/ui/UiIcon.vue'
import type { IconName } from '@/ui/icons'

const route = useRoute()
const router = useRouter()
const ui = useUiStore()
const robot = useRobotStore()

const { t } = useI18n()

interface RailItem {
  key: string
  labelKey: string
  icon: IconName
  to: string
  match: string
}
const items: RailItem[] = [
  { key: 'run', labelKey: 'nav.run', icon: 'home', to: '/dashboard', match: '/dashboard' },
  { key: 'workspace', labelKey: 'nav.workspace', icon: 'sparkles', to: '/workspace', match: '/workspace' },
  { key: 'logs', labelKey: 'nav.logs', icon: 'clipboard', to: '/logs', match: '/logs' },
  { key: 'datasources', labelKey: 'nav.datasources', icon: 'database', to: '/datasources', match: '/datasources' },
  { key: 'board', labelKey: 'nav.board', icon: 'chart-line', to: '/board', match: '/board' },
  { key: 'reportdoc', labelKey: 'nav.report', icon: 'file-pdf', to: '/reportdoc', match: '/reportdoc' }
]

const activeKey = computed(() => items.find((i) => route.path.startsWith(i.match))?.key ?? '')

/** 设置项已从主轨道移到底部（位于开关灯上方），这里单独算激活态 */
const settingsActive = computed(() => route.path.startsWith('/settings'))

/**
 * 三态循环「下一个主题」的图标与提示：按钮表达的是「点下去会切到哪」，
 * 所以文案/图标都跟着 nextTheme 走；三态之外（system / ocean 等彩色主题）回落到明亮。
 */
const THEME_META: Record<string, { labelKey: string; icon: IconName }> = {
  light: { labelKey: 'nav.toLight', icon: 'sun' },
  dark: { labelKey: 'nav.toDark', icon: 'moon' },
  chipGray: { labelKey: 'nav.toWarm', icon: 'palette' }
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

/** 设置页（轨道底部入口） */
function openSettings(): void {
  void router.push('/settings')
}

/** 开关灯：翻转机器人电源全局事实源（Lab 页动画 / store 兜底渐变各自接管体验） */
function toggleLight(): void {
  robot.setPower(!robot.powerOn)
}
</script>

<style scoped>
/* 开关灯点亮态：灯泡图标呈橙色发光，与全应用的机器人背光同色系 */
.rail-light-on {
  color: var(--fp-light-accent, #ff9c3c);
  filter: drop-shadow(0 0 5px rgba(255, 156, 60, 0.55));
}
</style>
