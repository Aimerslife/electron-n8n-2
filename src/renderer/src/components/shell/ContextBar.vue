<script setup lang="ts">
/**
 * 页面头部（Aura Page Header）。
 * 三段式：眉毛（上下文标签 + 状态芯片）→ 标题 28px/700 → 副标题 14px/400，
 * 右侧集群与标题基线垂直居中。整个头部只用留白分隔，不加描边 —— 描边留给面板。
 *
 * compact：编辑器类页面用的「密集工具条」形态（48px、标题 14px/600、hairline 收口），
 * 这类页面每一像素都该留给画布，不适合放 28px 大标题。
 */
import UiButton from '@/ui/UiButton.vue'
import UiIcon from '@/ui/UiIcon.vue'

withDefaults(
  defineProps<{
    title?: string
    breadcrumb?: { label: string; to?: string }[]
    /** 眉毛行里的上下文标签（如「概览」「工作空间」） */
    eyebrow?: string
    subtitle?: string
    back?: boolean
    compact?: boolean
  }>(),
  {}
)

const emit = defineEmits<{ back: [] }>()
</script>

<template>
  <header class="page-head" :class="{ compact }">
    <div class="lead">
      <UiButton
        v-if="back"
        variant="ghost"
        size="sm"
        icon="arrow-left"
        title="返回"
        @click="emit('back')"
      />

      <div class="stack">
        <div v-if="!compact && (eyebrow || breadcrumb?.length || $slots.status)" class="eyebrow">
          <span v-if="eyebrow" class="eyebrow-text">{{ eyebrow }}</span>
          <nav v-if="breadcrumb?.length" class="crumbs">
            <template v-for="(crumb, index) in breadcrumb" :key="crumb.label + index">
              <RouterLink v-if="crumb.to" class="crumb link" :to="crumb.to">{{ crumb.label }}</RouterLink>
              <span v-else class="crumb">{{ crumb.label }}</span>
              <UiIcon v-if="index < breadcrumb.length - 1" name="chevron-right" class="chev" />
            </template>
          </nav>
          <slot name="status" />
        </div>

        <div v-if="title || $slots['title-actions']" class="title-block">
          <h1 v-if="title" class="title">{{ title }}</h1>
          <div v-if="$slots['title-actions']" class="title-actions">
            <slot name="title-actions" />
          </div>
        </div>
        <p v-if="!compact && subtitle" class="subtitle">{{ subtitle }}</p>
      </div>

      <slot name="lead" />
    </div>

    <div class="tail">
      <slot />
      <div v-if="$slots.actions" class="actions"><slot name="actions" /></div>
    </div>
  </header>
</template>

<style scoped>
.page-head {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 24px;
  flex: none;
  padding: 20px var(--pad-page) 16px;
}

.lead {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}

.stack {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

/* 眉毛行：13px / 500 / #64748b，可带状态芯片 */
.eyebrow {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
  min-width: 0;
}

.eyebrow-text {
  font-size: 12px;
  font-weight: 500;
  color: var(--text-secondary);
  white-space: nowrap;
}

/* 标题：28px / 700 / Ink —— 一个屏幕只有一个 */
.title-block {
  display: flex;
  align-items: center;
  gap: 2px;
  min-width: 0;
}

.title {
  min-width: 0;
  font-size: 26px;
  font-weight: 700;
  line-height: 1.2;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* 标题旁的轻量操作（如重命名铅笔）：默认隐形，悬浮标题区或键盘聚焦时浮现 */
.title-actions {
  display: flex;
  align-items: center;
  opacity: 0;
  transition: opacity var(--t-fast) var(--ease);
}

.title-block:hover .title-actions,
.title-block:focus-within .title-actions {
  opacity: 1;
}

/* 铅笔保持轻量：默认灰阶三级，hover 才回到 Ink */
.title-actions :deep(.p-button) {
  color: var(--text-tertiary);
}

.title-actions :deep(.p-button:hover) {
  color: var(--text-primary);
}

.subtitle {
  margin: 8px 0 0;
  font-size: 13px;
  font-weight: 400;
  line-height: 1.5;
  color: var(--text-secondary);
}

.tail {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
  padding-bottom: 2px;
}

.actions {
  display: flex;
  align-items: center;
  gap: 8px;
  padding-left: 12px;
  margin-left: 4px;
  border-left: 1px solid var(--border-default);
}

.crumbs {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}

.crumb {
  font-size: 12px;
  color: var(--text-secondary);
  white-space: nowrap;
}

.crumb.link {
  cursor: pointer;
  transition: color var(--t-fast) var(--ease);
}

.crumb.link:hover {
  color: var(--text-primary);
}

.chev {
  font-size: 11px;
  color: var(--text-tertiary);
}

/* ---- 密集工具条形态（编辑器页面） ---- */
.page-head.compact {
  align-items: center;
  height: var(--h-toolbar);
  padding: 0 14px;
  border-bottom: 1px solid var(--border-default);
}

.compact .title {
  font-size: 13px;
  font-weight: 600;
  line-height: 1.4;
}

.compact .stack {
  flex-direction: row;
  align-items: center;
  gap: 8px;
}
</style>
