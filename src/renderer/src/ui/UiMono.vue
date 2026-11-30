<script setup lang="ts">
/**
 * 等宽数据片段（选择器 / 路径 / URL / 表达式），可选一键复制。
 * 复制必须走主进程 clipboard 通道 —— Electron 44 已移除渲染进程剪贴板。
 *
 * 悬停显示复制按钮用 Uno 的 group：根节点声明 group，按钮写 group-hover。
 */
import { useI18n } from 'vue-i18n'
import { api } from '@/lib/api'
import UiIconButton from './UiIconButton.vue'

const { t } = useI18n()

withDefaults(
  defineProps<{
    text?: string
    copyable?: boolean
    truncate?: boolean
    size?: number
  }>(),
  { copyable: false, truncate: true, size: 13 }
)

const copied = ref(false)

async function copy(text: string): Promise<void> {
  await api.clipboard.writeText(text)
  copied.value = true
  setTimeout(() => (copied.value = false), 1200)
}
</script>

<template>
  <span class="group inline-flex min-w-0 max-w-full items-center gap-[4px]" :style="{ fontSize: `${size}px` }">
    <code
      class="min-w-0 font-[var(--font-mono)] text-2"
      :class="truncate && 'overflow-hidden text-ellipsis whitespace-nowrap'"
    >{{ text ?? '' }}<slot /></code>
    <UiIconButton
      v-if="copyable"
      :icon="copied ? 'check' : 'copy'"
      size="xs"
      variant="ghost"
      :title="t('common.copy')"
      class="opacity-0 transition-opacity duration-[var(--t-fast)] group-hover:opacity-100 focus-visible:opacity-100"
      @click="copy(text ?? '')"
    />
  </span>
</template>
