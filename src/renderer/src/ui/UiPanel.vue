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
  <section class="ui-panel" :class="[`tone-${tone}`, { flush, seamless }]">
    <header v-if="title || $slots.actions || $slots.header" class="head" :class="{ dense }">
      <slot name="header">
        <div class="titles">
          <h3 class="panel-title">{{ title }}</h3>
          <span v-if="count !== undefined" class="count">{{ count }}</span>
        </div>
      </slot>
      <div v-if="$slots.actions" class="actions"><slot name="actions" /></div>
    </header>
    <div class="body" :class="{ dense, scroll }">
      <slot />
    </div>
    <footer v-if="$slots.footer" class="foot"><slot name="footer" /></footer>
  </section>
</template>

<style scoped>
.ui-panel {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  background: var(--surface-panel);
  border: 1px solid var(--border-default);
  border-radius: var(--r-card);
}

.ui-panel.seamless {
  border: 0;
  border-radius: 0;
}

.tone-sunken {
  background: var(--surface-sunken);
}

.head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex: none;
  height: 44px;
  padding: 0 var(--pad-panel);
  border-bottom: 1px solid var(--border-default);
}

.head.dense {
  height: 38px;
  padding: 0 12px;
}

.titles {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.count {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
}

.actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: none;
}

.body {
  flex: 1;
  min-height: 0;
  padding: var(--pad-panel);
}

.body.dense {
  padding: 12px;
}

.body.flush,
.flush > .body {
  padding: 0;
}

.body.scroll {
  overflow: auto;
}

.foot {
  flex: none;
  padding: 12px var(--pad-panel);
  border-top: 1px solid var(--border-default);
}
</style>
