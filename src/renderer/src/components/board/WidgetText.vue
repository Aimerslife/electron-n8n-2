<script setup lang="ts">
/**
 * 文本卡：Markdown/纯文本说明（叙事卡，无数据绑定）。
 * 轻量渲染：标题/加粗/行内代码/链接/换行 —— 不引解析器，看板说明卡够用。
 */
import { computed } from 'vue'
import type { BoardWidget } from '@shared/types'

const props = defineProps<{ widget: BoardWidget }>()

/** 文本排版（style.textAlign/textVAlign/textSize/textLineHeight）：未配走默认 12px / 1.6 / 左对齐 */
const bodyStyle = computed(() => {
  const s = props.widget.style
  const style: Record<string, string> = {}
  if (s.textAlign) style.textAlign = s.textAlign
  if (s.textSize && s.textSize > 0) style.fontSize = `${s.textSize}px`
  if (s.textLineHeight && s.textLineHeight > 0) style.lineHeight = String(s.textLineHeight)
  return style
})

/** 垂直对齐 → flex（内容不满一卡时文字贴顶/居中/贴底） */
const ALIGN_MAP: Record<string, string> = {
  top: 'justify-start',
  middle: 'justify-center',
  bottom: 'justify-end'
}
const vAlignClass = computed(() => ALIGN_MAP[props.widget.style.textVAlign ?? 'top'] ?? 'justify-start')


/** 逐行转 HTML（仅支持安全子集；HTML 先转义再还原白名单标签） */
const html = computed(() => {
  const raw = props.widget.text ?? ''
  const esc = raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
  return esc
    .replace(/^### (.+)$/gm, '<div class="md-h3">$1</div>')
    .replace(/^## (.+)$/gm, '<div class="md-h2">$1</div>')
    .replace(/^# (.+)$/gm, '<div class="md-h1">$1</div>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
    .replace(/\n/g, '<br>')
})
</script>

<template>
  <div class="flex h-full w-full flex-col" :class="vAlignClass">
    <div class="min-h-0 overflow-y-auto px-3 py-2 text-[12px] leading-relaxed" :style="bodyStyle" style="color: var(--text-primary)" v-html="html" />
  </div>
</template>

<style scoped>
.md-h1 { font-size: 16px; font-weight: 700; margin: 2px 0 4px; }
.md-h2 { font-size: 14px; font-weight: 600; margin: 2px 0 3px; }
.md-h3 { font-size: 12.5px; font-weight: 600; margin: 2px 0 2px; }
code {
  font-family: var(--font-mono, monospace);
  font-size: 11px;
  background: var(--surface-chip);
  border-radius: 4px;
  padding: 0 4px;
}
a { color: var(--ring-border); }
</style>
