<script setup lang="ts">
/**
 * 运行结果预览：扫描输出值里的 base64 图片与 HTML 文档，渲染成可直接查看的形态。
 *  - 图片：img 直显，点击在「适配面板 / 原尺寸」之间切换
 *  - HTML：iframe srcdoc + sandbox="" 渲染（禁脚本，纯样式预览），白底避免暗色主题下内容不可见
 * 字段名与体积标注在卡片头；无可预览内容时整块不渲染。
 */
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { scanPreviewables } from '../lib/preview'
import UiBadge from './UiBadge.vue'
import UiIcon from './UiIcon.vue'
import type { IconName } from './icons'

const props = defineProps<{ value: unknown }>()

const { t } = useI18n()

const previews = computed(() => scanPreviewables(props.value))

/** 图片「适配面板 / 原尺寸」切换状态（按索引记） */
const expanded = ref<Record<number, boolean>>({})
const toggle = (index: number): void => {
  expanded.value[index] = !expanded.value[index]
}

const KIND_ICON: Record<'image' | 'html', IconName> = { image: 'image', html: 'code' }
const KIND_LABEL_KEY: Record<'image' | 'html', string> = {
  image: 'resultPreview.kindImage',
  html: 'resultPreview.kindHtml'
}
</script>

<template>
  <div v-if="previews.length" class="flex flex-col gap-[8px]">
    <div class="flex items-center gap-[var(--pad-chip)]">
      <UiIcon name="eye" class="text-[12px] text-3" />
      <span class="text-[11px] font-medium text-2">{{ t('resultPreview.title') }}</span>
      <UiBadge size="sm" tone="neutral">{{ t('resultPreview.itemCount', { count: previews.length }) }}</UiBadge>
    </div>

    <div
      v-for="(item, index) in previews"
      :key="item.label + String(index)"
      class="overflow-hidden border border-hairline rounded-[var(--r-card)] bg-[var(--surface-sunken)]"
    >
      <div class="flex flex-none items-center gap-[var(--pad-chip)] border-b border-hairline px-[8px] py-[5px]">
        <UiIcon :name="KIND_ICON[item.kind]" class="flex-none text-[12px] text-3" />
        <span class="min-w-0 truncate font-[var(--font-mono)] text-[11px] text-2" :title="item.label">{{ item.label }}</span>
        <UiBadge size="sm" tone="neutral">{{ t(KIND_LABEL_KEY[item.kind]) }}</UiBadge>
        <span class="flex-1" />
        <span class="flex-none font-[var(--font-mono)] text-[11px] text-3">{{ (item.bytes / 1024).toFixed(1) }} KB</span>
      </div>

      <img
        v-if="item.kind === 'image'"
        :src="item.content"
        :alt="t('resultPreview.imageAlt')"
        class="block w-full cursor-zoom-in bg-white object-contain"
        :class="expanded[index] ? '' : 'max-h-[240px]'"
        @click="toggle(index)"
      />

      <iframe
        v-else
        :srcdoc="item.content"
        sandbox=""
        :title="t('resultPreview.htmlTitle')"
        class="block h-[280px] w-full border-0 bg-white"
      />
    </div>
  </div>
</template>
