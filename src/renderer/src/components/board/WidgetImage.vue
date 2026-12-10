<script setup lang="ts">
/**
 * 图片卡：URL 或 data: 地址，适配方式 contain/cover/fill（叙事卡）。
 */
import { computed, ref } from 'vue'
import type { BoardWidget } from '@shared/types'

const props = defineProps<{ widget: BoardWidget }>()

const fit = computed(() => props.widget.imageFit ?? 'contain')
const src = computed(() => (props.widget.src ?? '').trim())
/** 圆角（缺省 8px）与 hairline 边框开关 */
const imgStyle = computed(() => ({
  objectFit: fit.value,
  borderRadius: `${props.widget.imageRadius ?? 8}px`,
  ...(props.widget.imageBorder ? { border: '1px solid var(--border-default)' } : {})
}))
const broken = ref(false)
</script>

<template>
  <div class="h-full w-full overflow-hidden">
    <img
      v-if="src && !broken"
      :src="src"
      class="h-full w-full select-none"
      :style="imgStyle"
      alt=""
      draggable="false"
      @error="broken = true"
    />
    <div v-else class="flex h-full items-center justify-center px-3 text-center text-xs" style="color: var(--text-tertiary, var(--text-secondary))">
      {{ src ? $t('board.imageBroken') : $t('board.imageNoSrc') }}
    </div>
  </div>
</template>
