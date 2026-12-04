<script setup lang="ts">
/**
 * 面板 —— Aura 的「原子」。
 * 白底 + 1px hairline + 12px 圆角，头部固定（标题 14px/600 左、操作右侧）、身体滚动。
 * 兄弟面板之间用 16px gutter 分隔，**永远不加阴影**：结构由描边承担。
 * seamless：给「贴边停靠」的分栏用（分栏之间本来就有分隔线，再加描边会双线）。
 */
withDefaults(
  defineProps<{
    title?: string
    count?: number | string
    dense?: boolean
    flush?: boolean
    scroll?: boolean
    /** 贴边停靠：去掉描边与圆角，只留分隔线 */
    seamless?: boolean
    tone?: 'panel' | 'sunken'
  }>(),
  { tone: 'panel' }
)
</script>

<template>
  <section
    class="flex min-h-0 min-w-0 flex-col border border-hairline rounded-[var(--r-card)]"
    :class="[
      tone === 'sunken' ? 'bg-[var(--surface-sunken)]' : 'surface-panel',
      seamless && 'border-0 rounded-none'
    ]"
  >
    <header
      v-if="title || $slots.actions || $slots.header"
      class="flex flex-none items-center justify-between gap-[8px] border-b border-hairline"
      :class="dense ? 'h-[38px] px-[var(--pad-panel-md)]' : 'h-[44px] px-[var(--pad-panel)]'"
    >
      <slot name="header">
        <div class="flex min-w-0 items-center gap-[8px]">
          <h3 class="panel-title">{{ title }}</h3>
          <span v-if="count !== undefined" class="text-[11px] font-600 text-2 tabular">{{ count }}</span>
        </div>
      </slot>
      <div v-if="$slots.actions" class="flex flex-none items-center gap-[4px]"><slot name="actions" /></div>
    </header>
    <div
      class="flex-1 min-h-0"
      :class="[flush ? 'p-0' : dense ? 'p-[var(--pad-panel-md)]' : 'p-[var(--pad-panel)]', scroll && 'overflow-auto']"
    >
      <slot />
    </div>
    <footer v-if="$slots.footer" class="flex-none border-t border-hairline px-[var(--pad-panel)] py-[var(--pad-panel-md)]">
      <slot name="footer" />
    </footer>
  </section>
</template>
