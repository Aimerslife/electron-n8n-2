<script setup lang="ts">
/**
 * 页面头部（Aura Page Header）。
 * 三段式：眉毛（上下文标签 + 状态芯片）→ 标题 26px/700 → 副标题 13px/400，
 * 右侧集群与标题基线垂直居中。整个头部只用留白分隔，不加描边 —— 描边留给面板。
 *
 * compact：编辑器类页面用的「密集工具条」形态（48px、标题 13px/600、hairline 收口），
 * 这类页面每一像素都该留给画布，不适合放 26px 大标题。
 *
 * 标题旁的轻量操作（重命名铅笔）默认隐形，靠 group-hover / group-focus-within 浮现。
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
  <header
    class="flex flex-none justify-between gap-[24px]"
    :class="compact
      ? 'h-[var(--h-toolbar)] items-center border-b border-hairline px-[14px]'
      : 'items-end px-[var(--pad-page)] pt-[20px] pb-[16px]'"
  >
    <div class="flex min-w-0 items-center gap-[12px]">
      <UiButton
        v-if="back"
        variant="ghost"
        size="sm"
        icon="arrow-left"
        title="返回"
        @click="emit('back')"
      />

      <div class="flex min-w-0" :class="compact ? 'flex-row items-center gap-[8px]' : 'flex-col'">
        <div
          v-if="!compact && (eyebrow || breadcrumb?.length || $slots.status)"
          class="mb-[6px] flex min-w-0 items-center gap-[8px]"
        >
          <span v-if="eyebrow" class="whitespace-nowrap text-[12px] font-500 text-2">{{ eyebrow }}</span>
          <nav v-if="breadcrumb?.length" class="flex min-w-0 items-center gap-[5px]">
            <template v-for="(crumb, index) in breadcrumb" :key="crumb.label + index">
              <RouterLink
                v-if="crumb.to"
                class="cursor-pointer whitespace-nowrap text-[12px] text-2 transition-colors duration-[var(--t-fast)] hover:text-1"
                :to="crumb.to"
              >{{ crumb.label }}</RouterLink>
              <span v-else class="whitespace-nowrap text-[12px] text-2">{{ crumb.label }}</span>
              <UiIcon v-if="index < breadcrumb.length - 1" name="chevron-right" class="text-[11px] text-3" />
            </template>
          </nav>
          <slot name="status" />
        </div>

        <div v-if="title || $slots['title-actions']" class="group flex min-w-0 items-center gap-[2px]">
          <h1
            class="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-1"
            :class="compact ? 'text-[13px] font-600 leading-[1.4]' : 'text-[26px] font-700 leading-[1.2]'"
          >{{ title }}</h1>
          <!-- 铅笔保持轻量：默认灰阶三级，hover 才回到 Ink -->
          <div
            v-if="$slots['title-actions']"
            class="flex items-center opacity-0 transition-opacity duration-[var(--t-fast)] group-hover:opacity-100 group-focus-within:opacity-100 [&_.p-button]:text-3 [&_.p-button:hover]:text-1"
          >
            <slot name="title-actions" />
          </div>
        </div>
        <p v-if="!compact && subtitle" class="mt-[8px] text-[13px] leading-[1.5] text-2">{{ subtitle }}</p>
      </div>

      <slot name="lead" />
    </div>

    <div class="flex flex-none items-center gap-[8px] pb-[2px]">
      <slot />
      <div v-if="$slots.actions" class="ml-[4px] flex items-center gap-[8px] border-l border-hairline pl-[12px]">
        <slot name="actions" />
      </div>
    </div>
  </header>
</template>
