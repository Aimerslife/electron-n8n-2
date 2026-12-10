<script setup lang="ts">
/**
 * 颜色选择器：一行 =「跟随主题重置（无边图标）→ 当前选中色块 → 颜色盘图标 → hex 直填」。
 * 点颜色盘图标弹浮层：上取色盘（饱和度/明度方块 + 色相滑条）、下常用色板，同处一个面板。
 * value 为空 = 跟随主题（色块显示斜线占位，重置图标点亮）。
 *
 * 取色盘用 PrimeVue ColorPicker 的 inline 形态塞进自研 Popover：
 * ColorPicker 的 overlay 面板不暴露插槽，常用色板无法放进去；inline 形态把取色盘
 * 变成普通静态节点，和色板同处一个浮层，视觉上就是「色板长在颜色盘里」。
 */
import { computed, ref } from 'vue'
import ColorPicker from 'primevue/colorpicker'
import Popover from 'primevue/popover'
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

/** 触发色块 / 取色盘共用的显示色（空值给默认色，避免面板落在纯红） */
const shown = computed(() => (valid.value && props.modelValue ? props.modelValue : '#6366f1'))

/** 空值（跟随主题）时的当前色块底纹：斜线占位，不伪装成任何具体颜色 */
const THEME_SWATCH = {
  background:
    'linear-gradient(135deg, transparent 44%, var(--border-strong) 44%, var(--border-strong) 56%, transparent 56%), var(--surface-chip, var(--surface-sunken))'
}

/** PrimeVue ColorPicker 的 v-model（hex 不带 #） */
const pickerValue = computed({
  get: () => (valid.value && props.modelValue ? props.modelValue.replace('#', '') : '6366f1'),
  set: (v: string) => {
    emit('update:modelValue', v ? `#${String(v).toLowerCase()}` : '')
  }
})

const panel = ref<InstanceType<typeof Popover> | null>(null)

function togglePanel(event: MouseEvent): void {
  panel.value?.toggle(event)
}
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
  <!-- 行式布局：重置（无边图标）→ 当前色块 → 颜色盘图标 → hex 直填紧贴 -->
  <div class="flex flex-wrap items-center gap-1.5">
    <!-- 跟随主题重置项：无边图标，仅悬停底色 -->
    <button
      v-if="themeFallback"
      type="button"
      class="flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-[var(--surface-chip)]"
      :class="isTheme ? 'text-[var(--text-primary)]' : 'text-[var(--text-tertiary)]'"
      :title="$t('board.themeDefault')"
      @click="clear"
    >
      <UiIcon name="refresh" class="h-3.5 w-3.5" />
    </button>

    <!-- 当前选中色：只做显示，位于颜色盘图标左侧 -->
    <span
      class="h-5 w-5 shrink-0 rounded-[4px] border border-[var(--border-default)]"
      :style="isTheme ? THEME_SWATCH : { background: shown }"
      :title="modelValue || $t('board.themeDefault')"
      data-testid="ui-color-current"
    />

    <!-- 颜色盘触发：调色盘图标 -->
    <button
      type="button"
      data-testid="ui-color-panel-trigger"
      class="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)]"
      :title="$t('board.cfgColorPanel')"
      @click="togglePanel"
    >
      <UiIcon name="palette" class="h-3.5 w-3.5" />
    </button>

    <!-- 颜色盘浮层：上取色盘、下常用色板，两者同处一个面板 -->
    <Popover ref="panel" class="ui-color-popover [&_.p-popover-content]:!p-3">
      <div class="flex w-[193px] flex-col gap-2" data-testid="ui-color-panel">
        <ColorPicker
          v-model="pickerValue"
          format="hex"
          inline
          panel-class="!rounded-none !border-0 !bg-transparent"
        />
        <div class="flex flex-wrap gap-1">
          <button
            v-for="c in swatches"
            :key="c"
            type="button"
            data-testid="ui-color-preset"
            class="h-5 w-5 rounded border transition-transform hover:scale-110"
            :class="modelValue?.toLowerCase() === c.toLowerCase() ? 'border-[var(--surface-inverse)] ring-1 ring-[var(--surface-inverse)]' : 'border-[var(--border-default)] hover:border-[var(--border-strong)]'"
            :style="{ background: c }"
            @click="pick(c)"
          />
        </div>
      </div>
    </Popover>

    <!-- 自定义 hex：紧贴色块组左对齐（不再用 ml-auto 推到行尾） -->
    <input
      class="h-6 w-20 rounded border px-1 text-[11px] tabular-nums"
      :class="valid ? 'border-[var(--border-default)]' : 'border-[var(--state-danger)]'"
      :value="modelValue"
      placeholder="#hex"
      @input="onInput"
    />
  </div>
</template>
