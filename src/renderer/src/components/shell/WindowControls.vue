<script setup lang="ts">
/**
 * 窗口控制（最小化 / 最大化·还原 / 关闭）。
 *
 * 普通页面的标题栏与全屏页面（Lab）共用同一份实现：
 * 之前全屏页是自己画的一套 22px 手绘字形，尺寸、hover、关闭反馈都和标题栏不一致。
 * 现在只有这一处定义，两边的按钮宽度、高度、文字色、hover 全部同源。
 *
 * macOS 交给系统红绿灯，组件自身直接不渲染。
 */
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useSettingsStore } from '@/stores/settings'
import { useUiStore } from '@/stores/ui'
import { api } from '@/lib/api'
import UiIcon from '@/ui/UiIcon.vue'

const settings = useSettingsStore()
const ui = useUiStore()
const { t } = useI18n()

const isMac = computed(() => settings.appInfo?.platform === 'darwin')

/** 与标题栏的窗口按钮完全一致：44×标题栏高、次级文字色、hover 用 subtle */
const BTN_CLASS =
  'inline-flex h-[var(--h-titlebar)] w-[44px] cursor-pointer items-center justify-center border-0 bg-transparent text-[13px] text-2 transition-colors duration-[var(--t-fast)] hover:bg-subtle hover:text-1'
</script>

<template>
  <div v-if="!isMac" class="flex flex-none items-stretch">
    <button :class="BTN_CLASS" :title="t('titlebar.minimize')" type="button" @click="api.window.minimize()">
      <UiIcon name="minus" />
    </button>
    <button
      :class="BTN_CLASS"
      :title="ui.maximized ? t('titlebar.restore') : t('titlebar.maximize')"
      type="button"
      @click="api.window.toggleMaximize()"
    >
      <UiIcon :name="ui.maximized ? 'clone' : 'window-maximize'" />
    </button>
    <!-- 关闭：用 Ink 表达「最强反馈」，不引入红色 -->
    <button
      :class="[BTN_CLASS, 'hover:!bg-[var(--surface-inverse)] hover:!text-[var(--text-inverse)]']"
      :title="t('titlebar.close')"
      type="button"
      @click="api.window.close()"
    >
      <UiIcon name="times" />
    </button>
  </div>
</template>
