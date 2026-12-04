<script setup lang="ts">
/**
 * 通用对话框。改用 PrimeVue Dialog：焦点陷阱、ESC 关闭、滚动锁定、遮罩层级管理
 * 都是自研版本需要自己写而且容易漏的部分。
 * Aura 规范：16px 圆角 + var(--shadow-float)（Aura 允许阴影的第二种场景：浮层）、
 * 标题 18px / 600、内容与底部 20px 内边距。
 *
 * PrimeVue 的圆角/阴影/内边距全由 design/primevue.ts 的预设承担；
 * 这里只为「内容区正文色」补一条深层覆盖（Uno 的 [&_...] 变体，语义与 :deep 等价）。
 */
import Dialog from 'primevue/dialog'

withDefaults(
  defineProps<{
    open: boolean
    title: string
    description?: string
    width?: number
    closeOnScrim?: boolean
  }>(),
  { width: 460, closeOnScrim: true }
)

const emit = defineEmits<{ close: [] }>()
</script>

<template>
  <Dialog
    class="ui-dialog [&_.p-dialog-content]:text-[var(--text-body)]"
    :visible="open"
    :modal="true"
    :draggable="false"
    :dismissable-mask="closeOnScrim"
    :header="title"
    :style="{ width: `${width}px` }"
    @update:visible="(value: boolean) => !value && emit('close')"
  >
    <p v-if="description" class="m-0 mb-[var(--pad-panel-md)] text-[12px] leading-[1.5] text-2">{{ description }}</p>
    <slot />

    <template v-if="$slots.footer" #footer>
      <slot name="footer" />
    </template>
  </Dialog>
</template>
