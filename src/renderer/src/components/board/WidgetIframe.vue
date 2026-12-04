<script setup lang="ts">
/**
 * 网页嵌入卡（iframe）：内网看板/文档页嵌入；沙盒属性收敛权限。
 */
import { computed } from 'vue'
import type { BoardWidget } from '@shared/types'

const props = defineProps<{ widget: BoardWidget }>()
const url = computed(() => (props.widget.url ?? '').trim())
</script>

<template>
  <div class="h-full w-full overflow-hidden">
    <iframe
      v-if="url"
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
