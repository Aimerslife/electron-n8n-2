<script setup lang="ts">
/**
 * DOM 结构图节点：一个 HTML 元素 = 一个块。
 *
 * 只呈现「元素身份」（tag / id / class / 文本）与折叠入口；
 * 动作（点击、输入、提取…）留在面板底部的动作条，避免块内堆按钮。
 */
import { Handle, Position, type NodeProps } from '@vue-flow/core'
import { useI18n } from 'vue-i18n'
import { DOM_IN_HANDLE, DOM_OUT_HANDLE, type DomNodeData } from '@/lib/dom-node-data'
import UiIcon from '@/ui/UiIcon.vue'

const props = defineProps<NodeProps<DomNodeData>>()

const classes = computed(() => props.data.el.classes.slice(0, 2).join('.'))

/**
 * 元素类型 → 颜色标注。
 * 结构图动辄上百个块，只靠读标签分不清骨架与叶子；按「骨架 / 布局 / 列表 / 表格 / 标题 /
 * 文本 / 链接 / 按钮 / 表单 / 代码 / 媒体」给每类一个稳定识别色
 * （左侧色条 + 标签同色 tint，色值见 tokens.css 的 --dom-el-*），扫一眼就能分层。
 */
type ElementKind =
  | 'root'
  | 'layout'
  | 'list'
  | 'table'
  | 'heading'
  | 'text'
  | 'link'
  | 'control'
  | 'form'
  | 'code'
  | 'media'
  | 'other'

const KIND_TAGS: Record<Exclude<ElementKind, 'other'>, string[]> = {
  root: ['html', 'head', 'body', 'meta', 'title', 'base', 'link'],
  layout: [
    'div', 'section', 'article', 'main', 'header', 'footer', 'nav', 'aside', 'figure',
    'figcaption', 'details', 'summary', 'dialog', 'template', 'slot'
  ],
  list: ['ul', 'ol', 'li', 'dl', 'dt', 'dd', 'menu'],
  table: ['table', 'caption', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'colgroup', 'col'],
  heading: ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'],
  text: [
    'p', 'span', 'strong', 'em', 'b', 'i', 'small', 'mark', 'abbr', 'cite', 'time',
    'blockquote', 'q', 'br', 'hr', 'sup', 'sub', 's', 'u', 'ins', 'del'
  ],
  link: ['a', 'area'],
  control: ['button'],
  form: [
    'form', 'input', 'select', 'textarea', 'option', 'optgroup', 'label', 'datalist',
    'fieldset', 'legend', 'output', 'progress', 'meter'
  ],
  code: ['pre', 'code', 'kbd', 'samp', 'var', 'script', 'style', 'noscript', 'math'],
  media: [
    'img', 'picture', 'source', 'video', 'audio', 'track', 'iframe', 'embed', 'object',
    'svg', 'path', 'g', 'circle', 'rect', 'line', 'polygon', 'polyline', 'ellipse', 'use',
    'defs', 'canvas', 'map'
  ]
}

const KIND_ORDER = Object.keys(KIND_TAGS) as Array<Exclude<ElementKind, 'other'>>

function kindOf(tag: string): ElementKind {
  const name = tag.toLowerCase()
  return KIND_ORDER.find((kind) => KIND_TAGS[kind].includes(name)) ?? 'other'
}

const kind = computed(() => kindOf(props.data.el.tag))
const { t } = useI18n()
</script>

<template>
  <div
    class="dom-node"
    :class="[
      `k-${kind}`,
      {
        'is-selected': data.selected,
        'is-dim': data.dimmed,
        'is-flash': data.flashing
      }
    ]"
  >
    <Handle :id="DOM_IN_HANDLE" type="target" :position="Position.Top" class="dot" />
    <Handle :id="DOM_OUT_HANDLE" type="source" :position="Position.Bottom" class="dot" />

    <header class="row">
      <button
        v-if="data.hasChildren"
        class="expander"
        type="button"
        :title="data.expanded ? t('editor.dom.collapseChildren') : t('editor.dom.expandChildren')"
        @click.stop="data.onToggle(data.el.treePath)"
      >
        <UiIcon :name="data.expanded ? 'chevron-down' : 'chevron-right'" />
      </button>
      <span v-else class="expander placeholder" />

      <span class="tag" :title="t(`editor.dom.kinds.${kind}`)">&lt;{{ data.el.tag }}&gt;</span>
      <span v-if="data.el.id" class="id">#{{ data.el.id }}</span>
      <span class="spacer" />
      <span v-if="!data.expanded && data.hiddenChildren" class="more mono">
        +{{ data.hiddenChildren }}
      </span>
    </header>

    <div class="body">
      <span v-if="classes" class="classes mono">.{{ classes }}</span>
      <span v-if="data.el.text" class="text">{{ data.el.text }}</span>
    </div>
  </div>
</template>

<style scoped>
.dom-node {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 3px;
  box-sizing: border-box;
  width: 184px;
  height: 56px;
  padding: 5px 8px;
  border: 1px solid var(--border-default);
  /* 左侧色条 = 元素类型；标签上的同色 tint 是它的「文字版」 */
  border-left: 3px solid var(--kind-color, var(--border-default));
  border-radius: var(--r-card);
  background: var(--surface-panel);
  box-shadow: var(--shadow-1);
  font-family: var(--font-mono);
  font-size: 11px;
  cursor: pointer;
}

.dom-node:hover {
  border-color: var(--border-strong);
}

.dom-node.is-dim {
  opacity: 0.35;
}

.dom-node.is-selected {
  outline: 2px solid var(--ring-contrast);
  outline-offset: -2px;
}

/* 定位闪烁：只染外环，不覆盖选中描边，也不动节点底色 */
.dom-node.is-flash {
  border-color: var(--fill-neutral);
  animation: dom-flash 1.1s ease-out 2;
}

@keyframes dom-flash {
  0% {
    box-shadow: 0 0 0 0 color-mix(in srgb, var(--fill-neutral) 45%, transparent);
  }
  100% {
    box-shadow: 0 0 0 8px color-mix(in srgb, var(--fill-neutral) 0%, transparent);
  }
}

@media (prefers-reduced-motion: reduce) {
  .dom-node.is-flash {
    animation: none;
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--fill-neutral) 26%, transparent);
  }
}

/* 连线锚点：竖向树里固定在上下边中点，不可拖拽接线，只作为边的落点 */
.dot {
  width: 5px;
  height: 5px;
  border: none;
  background: var(--border-strong);
  opacity: 0.7;
}

.row {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: none;
  min-width: 0;
}

.expander {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 13px;
  height: 13px;
  padding: 0;
  border: none;
  border-radius: 2px;
  background: transparent;
  color: var(--text-tertiary);
  font-size: 10px;
  cursor: pointer;
}

.expander:hover {
  background: var(--surface-chip);
  color: var(--text-primary);
}

.expander.placeholder {
  visibility: hidden;
}

/* 元素类型色：只染左侧色条与标签，节点底色仍是面底色（颜色只表达数据）*/
.k-root {
  --kind-color: var(--dom-el-root);
}

.k-layout {
  --kind-color: var(--dom-el-layout);
}

.k-list {
  --kind-color: var(--dom-el-list);
}

.k-table {
  --kind-color: var(--dom-el-table);
}

.k-heading {
  --kind-color: var(--dom-el-heading);
}

.k-text {
  --kind-color: var(--dom-el-text);
}

.k-link {
  --kind-color: var(--dom-el-link);
}

.k-control {
  --kind-color: var(--dom-el-control);
}

.k-form {
  --kind-color: var(--dom-el-form);
}

.k-code {
  --kind-color: var(--dom-el-code);
}

.k-media {
  --kind-color: var(--dom-el-media);
}

.k-other {
  --kind-color: var(--dom-el-other);
}

.tag {
  flex: none;
  padding: 0 4px;
  border-radius: 3px;
  background: color-mix(in srgb, var(--kind-color, var(--text-primary)) 14%, transparent);
  color: var(--kind-color, var(--text-primary));
  font-weight: 600;
}

.id {
  flex: none;
  max-width: 84px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-secondary);
}

.spacer {
  flex: 1;
}

.more {
  flex: none;
  padding: 0 3px;
  border-radius: 3px;
  background: var(--surface-chip);
  color: var(--text-tertiary);
  font-size: 10px;
}

.body {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
}

.classes {
  flex: none;
  max-width: 100px;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--text-tertiary);
  font-size: 10px;
}

.text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--text-secondary);
  font-family: var(--font-sans);
  font-size: 10.5px;
}
</style>
