<template>
  <nav class="rail">
    <div class="mark" title="FlowPilot">
      <UiIcon name="ethereum" size="23" />
    </div>

    <div class="group">
      <!-- 原生 <button>：.tile 已经把外观全部接管，PrimeVue Button 只会再叠一层
           带 padding 与 999px 圆角的 .p-button，反而把方形导航块变成圆形 -->
      <button
        v-for="item in items"
        :key="item.key"
        class="tile"
        :class="{ active: activeKey === item.key }"
        :title="item.label"
        :aria-label="item.label"
        type="button"
        @click="go(item)"
      >
        <UiIcon :name="item.icon" size="14" />
      </button>
    </div>

    <div class="group bottom">
      <button
        class="tile"
        :title="isDark ? '切换到明亮主题' : '切换到暗色主题'"
        aria-label="切换主题"
        type="button"
        @click="toggleTheme"
      >
        <UiIcon :name="isDark ? 'sun' : 'moon'" size="14" />
      </button>

      <div class="avatar" :title="`FlowPilot v${version}`">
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
</script>

<style scoped>
.rail {
  display: flex;
  flex-direction: column;
  align-items: center;
  flex: none;
  width: var(--w-rail);
  padding: 12px 0 16px;
  background: var(--surface-rail);
}

/* 产品标记：白色方块 + hairline（Aura 唯一使用描边方块放品牌的位置） */
.mark {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  margin-bottom: 20px;
  border: 1px solid var(--border-default);
  border-radius: var(--r-card);
  background: var(--surface-panel);
  color: var(--text-primary);
  font-size: 18px;
}

.group {
  display: flex;
  flex-direction: column;
  align-items: center;
  /* Aura：导航项之间 20px —— 但 40px 方块本身已有视觉体量，8px 已足够分组 */
  gap: 8px;
}

.bottom {
  margin-top: auto;
  gap: 8px;
}

.tile {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 35px;
  height: 35px;
  border: none;
  border-radius: 10px;
  background: transparent;
  color: var(--text-body);
  font-size: 16px;
  cursor: pointer;
  transition: background var(--t-fast) var(--ease), color var(--t-fast) var(--ease);
}

.tile:focus-visible {
  outline: 1px solid var(--ring-border);
  box-shadow: 0 0 0 3px var(--ring-color);
}

.tile:hover {
  background: var(--surface-chip);
  color: var(--text-primary);
}

/* 激活 = Ink 实心方块：没有指示条、没有下划线、没有彩色 */
.tile.active,
.tile.active:hover {
  background: var(--surface-inverse);
  color: var(--text-inverse);
}

/* 版本头像（32px 圆形）：Aura 轨道底部的收尾元素 */
.avatar {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  margin-top: 4px;
  border-radius: var(--r-pill);
  background: var(--surface-inset);
  color: var(--text-secondary);
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  cursor: default;
}
</style>
