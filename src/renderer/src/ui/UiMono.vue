<script setup lang="ts">
/**
 * 等宽数据片段（选择器 / 路径 / URL / 表达式），可选一键复制。
 * 复制必须走主进程 clipboard 通道 —— Electron 44 已移除渲染进程剪贴板。
 */
import { api } from '@/lib/api'
import UiIcon from './UiIcon.vue'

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
  <span class="ui-mono" :style="{ fontSize: `${size}px` }">
    <code class="code" :class="{ truncate }">{{ text ?? '' }}<slot /></code>
    <button v-if="copyable" class="copy" title="复制" @click="copy(text ?? '')">
      <UiIcon :name="copied ? 'check' : 'copy'" />
    </button>
  </span>
</template>

<style scoped>
.ui-mono {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  max-width: 100%;
}

.code {
  font-family: var(--font-mono);
  color: var(--text-secondary);
  min-width: 0;
}

.truncate {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.copy {
  flex: none;
  display: inline-flex;
  align-items: center;
  border: none;
  border-radius: var(--r-chip);
  background: transparent;
  padding: 2px 4px;
  color: var(--text-tertiary);
  font-size: 12px;
  cursor: pointer;
  opacity: 0;
  transition: opacity var(--t-fast) var(--ease), color var(--t-fast) var(--ease);
}

.ui-mono:hover .copy {
  opacity: 1;
}

.copy:hover {
  color: var(--text-primary);
  background: var(--surface-chip);
}
</style>
