<script setup lang="ts">
/**
 * 网页嵌入卡（iframe）：内网看板/文档页嵌入；沙盒属性收敛权限。
 * widget.refreshSec > 0 时按秒定时重载 src（部分内嵌页会过期）。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { BoardWidget } from '@shared/types'

const props = defineProps<{ widget: BoardWidget }>()
const url = computed(() => (props.widget.url ?? '').trim())

/* 定时刷新：改 src 触发重载（key 变更重建 iframe 比 contentWindow.reload 稳） */
const reloadTick = ref(0)
let timer: number | null = null
function restartTimer(): void {
  if (timer) {
    window.clearInterval(timer)
    timer = null
  }
  const sec = props.widget.refreshSec ?? 0
  if (sec > 0) timer = window.setInterval(() => reloadTick.value += 1, sec * 1000)
}
watch(() => props.widget.refreshSec, restartTimer)
onMounted(restartTimer)
onBeforeUnmount(() => {
  if (timer) window.clearInterval(timer)
})
</script>

<template>
  <div class="h-full w-full overflow-hidden">
    <iframe
      v-if="url"
      :key="reloadTick"
      :src="url"
      class="h-full w-full border-0"
      sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
      referrerpolicy="no-referrer"
    />
    <div v-else class="flex h-full items-center justify-center px-3 text-center text-xs" style="color: var(--text-tertiary, var(--text-secondary))">
      {{ $t('board.iframeNoUrl') }}
    </div>
  </div>
</template>
