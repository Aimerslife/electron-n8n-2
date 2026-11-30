<script setup lang="ts">
/**
 * 输入框（内部使用 PrimeVue InputText / Textarea）。
 * Aura 规范：白底 + 1px hairline + 5px 圆角 + 36px 高（sm 32px），padding 0 10px。
 *  - 悬停：描边转 #cbd5e1
 *  - 聚焦：描边转 #94a3b8 **并且**叠一层 3px 柔和外环（不是反色内嵌环）
 *  - 占位符 #94a3b8；值文本走 --fs-control（12px）
 * 前缀 / 后缀图标与清除按钮都是「容器内的兄弟节点」，输入本体的边框交给容器统一表达；
 * 官方件自带的 chrome（边框/底色/阴影）用 pt 剥掉，只保留其表单语义（disabled/readonly）。
 *
 * 高度用 computed 选一个类，而不是把 h-* 全堆在 :class 里：
 * 多行/撑满/单行三种高度互相排斥，堆叠只能靠 CSS 顺序碰运气。
 */
import { computed } from 'vue'
import InputText from 'primevue/inputtext'
import Textarea from 'primevue/textarea'
import UiIcon from './UiIcon.vue'
import UiIconButton from './UiIconButton.vue'
import { useI18n } from 'vue-i18n'
import type { IconName } from './icons'

const { t } = useI18n()

const props = withDefaults(
  defineProps<{
    modelValue?: string | number
    placeholder?: string
    type?: string
    multiline?: boolean
    rows?: number
    mono?: boolean
    size?: 'sm' | 'md'
    prefixIcon?: IconName
    suffixIcon?: IconName
    clearable?: boolean
    disabled?: boolean
    readonly?: boolean
    block?: boolean
    /** 多行时撑满父容器剩余高度（父级须是 flex 列），rows 退化为最小高度 */
    fill?: boolean
  }>(),
  { type: 'text', size: 'md', rows: 4 }
)

const emit = defineEmits<{
  'update:modelValue': [value: string]
  enter: []
  blur: []
  focus: []
}>()

const model = computed({
  get: () => (props.modelValue === undefined || props.modelValue === null ? '' : String(props.modelValue)),
  set: (v: string) => emit('update:modelValue', v)
})

function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'Enter' && !props.multiline) emit('enter')
}

/** 三种高度互斥：撑满 > 多行（由 rows 决定）> 单行（sm / md） */
const heightClass = computed(() => {
  if (props.fill) return 'h-full min-h-0'
  if (props.multiline) return 'h-auto min-h-[var(--h-input)]'
  return props.size === 'sm' ? 'h-[var(--h-input-sm)]' : 'h-[var(--h-input)]'
})

const controlClass = computed(() => [
  'flex-1 min-w-0 border-0 bg-transparent text-body outline-none placeholder:text-3',
  props.multiline
    ? 'py-[7px] leading-[1.55] resize-y text-[var(--fs-control-sm)]'
    : 'h-full text-[var(--fs-control)]',
  props.multiline && (props.fill ? 'h-full' : 'h-auto'),
  props.mono && 'font-[var(--font-mono)] text-[var(--fs-control-sm)]'
])

/** 剥掉官方件自带的 chrome：边框/底色/阴影/内边距由容器统一表达 */
const chromePt = {
  root: {
    style: {
      background: 'transparent',
      border: 'none',
      boxShadow: 'none',
      outline: 'none',
      padding: '0',
      width: '100%',
      height: '100%',
      color: 'inherit'
    }
  }
}
</script>

<template>
  <div
    class="text-[12px] inline-flex items-center gap-[6px] min-w-0 border border-hairline rounded-[var(--r-input)] bg-surface py-[5px] px-[7px] transition-[border-color,box-shadow] duration-[var(--t-fast)] focus-within:border-[var(--ring-border)] focus-within:[box-shadow:0_0_0_3px_var(--ring-color)]"
    :class="[
      heightClass,
      block && 'flex w-full',
      disabled && 'opacity-50',
      !disabled && 'hover:border-[var(--border-strong)]',
      multiline && 'items-stretch'
    ]"
  >
    <UiIcon v-if="prefixIcon" :name="prefixIcon" class="flex-none text-[var(--icon-sm)] text-3" />
    <Textarea
      v-if="multiline"
      v-model="model"
      :class="controlClass"
      :rows="rows"
      :placeholder="placeholder"
      :disabled="disabled"
      :readonly="readonly"
      :pt="chromePt"
      @blur="emit('blur')"
      @focus="emit('focus')"
    />
    <InputText
      v-else
      v-model="model"
      :class="controlClass"
      :type="type"
      :placeholder="placeholder"
      :disabled="disabled"
      :readonly="readonly"
      :pt="chromePt"
      spellcheck="false"
      @keydown="onKeydown"
      @blur="emit('blur')"
      @focus="emit('focus')"
    />
    <UiIconButton
      v-if="clearable && model"
      icon="times"
      size="xs"
      variant="ghost"
      :title="t('common.clear')"
      :icon-size="12"
      class="flex-none"
      @click="model = ''"
    />
    <UiIcon v-if="suffixIcon" :name="suffixIcon" class="flex-none text-[var(--icon-sm)] text-3" />
  </div>
</template>
