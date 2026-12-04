<script setup lang="ts">
/**
 * 颜色选择器：预设色板快捷选 + 自定义 hex 输入 + 「跟随主题」重置。
 * 看板外观/图表系列色共用；value 为空 = 跟随主题（显示主题色圆点+斜纹标记）。
 */
import { computed } from 'vue'
import UiIcon from './UiIcon.vue'

const props = withDefaults(
  defineProps<{
    modelValue?: string
    /** 是否提供「跟随主题」重置项（外观色用；系列色可关） */
    themeFallback?: boolean
    /** 自定义预设（缺省用应用色板） */
    presets?: string[]
  }>(),
  { modelValue: '', themeFallback: true }
)

const emit = defineEmits<{ 'update:modelValue': [value: string] }>()

const PRESETS = [
  '#6366f1', '#0ea5e9', '#14b8a6', '#22c55e', '#eab308',
  '#f59e0b', '#f97316', '#ef4444', '#ec4899', '#a855f7',
  '#334155', '#64748b', '#0f172a', '#f8fafc', '#ffffff'
]

const swatches = computed(() => props.presets ?? PRESETS)
const isTheme = computed(() => !props.modelValue)
const valid = computed(() => !props.modelValue || /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(props.modelValue.trim()))

function pick(color: string): void {
  emit('update:modelValue', color)
}
function clear(): void {
  emit('update:modelValue', '')
}
function onInput(e: Event): void {
  emit('update:modelValue', (e.target as HTMLInputElement).value.trim())
}
</script>

<template>
  <!-- flex-wrap：窄容器（侧边栏半宽格等）hex 自动掉到第二行行尾，宽容器仍单行 -->
  <div class="flex flex-wrap items-center gap-x-2 gap-y-1.5">
    <!-- 跟随主题重置项 -->
    <button
      v-if="themeFallback"
      type="button"
      class="flex h-6 w-6 shrink-0 items-center justify-center rounded border transition-colors"
      :class="isTheme ? 'border-[var(--surface-inverse)] ring-1 ring-[var(--surface-inverse)]' : 'border-[var(--border-default)]'"
      :title="$t('board.themeDefault')"
      @click="clear"
    >
      <UiIcon name="refresh" class="h-3 w-3" />
    </button>
    <!-- 预设色板：占满剩余宽度自动换行 -->
    <div class="flex min-w-0 flex-1 basis-36 flex-wrap gap-1">
      <button
        v-for="c in swatches"
        :key="c"
        type="button"
        class="h-5 w-5 rounded border transition-transform hover:scale-110"
        :class="modelValue?.toLowerCase() === c.toLowerCase() ? 'border-[var(--surface-inverse)] ring-1 ring-[var(--surface-inverse)]' : 'border-black/10'"
        :style="{ background: c }"
        @click="pick(c)"
      />
    </div>
    <!-- 自定义 hex：放不下时自然换行（wrap 容器），始终保持 80px 可用宽 -->
    <input
      class="ml-auto h-6 w-20 rounded border px-1 text-[11px] tabular-nums"
      :class="valid ? 'border-[var(--border-default)]' : 'border-[var(--state-danger)]'"
      :value="modelValue"
      placeholder="#hex"
      @input="onInput"
    />
  </div>
</template>
