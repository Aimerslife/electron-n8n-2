<script setup lang="ts">
/**
 * DOM 结构图节点：一个 HTML 元素 = 一个块。
 *
 * 只呈现「元素身份」（tag / id / class / 文本）与折叠入口；
 * 动作（点击、输入、提取…）留在面板底部的动作条，避免块内堆按钮。
 *
 * 元素类型色通过内联的 --kind-color 变量传给左侧色条与标签：
 * 12 个类型各写一条 CSS 类在 UnoCSS 里没有意义（拼接类名还会扫不到），
 * 变量由 tokens.css 的 --dom-el-* 提供，一处 kind 映射即可。
 */
import { Handle, Position, type NodeProps } from '@vue-flow/core'
import { useI18n } from 'vue-i18n'
import { DOM_IN_HANDLE, DOM_OUT_HANDLE, type DomNodeData } from '@/lib/dom-node-data'
import UiIconButton from '@/ui/UiIconButton.vue'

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
/** 类型色变量：tokens.css 的 --dom-el-* 与 kind 一一对应 */
const kindColor = computed(() => `var(--dom-el-${kind.value})`)
const { t } = useI18n()
</script>

<template>
  <div
    class="box-border flex h-[56px] w-[184px] cursor-pointer flex-col gap-[3px] border border-hairline border-l-[3px] rounded-[var(--r-card)] bg-surface px-[8px] py-[5px] font-[var(--font-mono)] text-[11px] shadow-[var(--shadow-1)] hover:border-[var(--border-strong)] [border-left-color:var(--kind-color,var(--border-default))]"
    :class="[data.dimmed && 'opacity-[0.35]', data.selected && 'outline-2 outline-[var(--ring-contrast)] [outline-offset:-2px]', data.flashing && 'dom-flash !border-[var(--fill-neutral)]']"
    :style="{ '--kind-color': kindColor }"
  >
    <Handle
      :id="DOM_IN_HANDLE"
      type="target"
      :position="Position.Top"
      class="!h-[5px] !w-[5px] !border-0 !bg-[var(--border-strong)] opacity-70"
    />
    <Handle
      :id="DOM_OUT_HANDLE"
      type="source"
      :position="Position.Bottom"
      class="!h-[5px] !w-[5px] !border-0 !bg-[var(--border-strong)] opacity-70"
    />

    <header class="flex min-w-0 flex-none items-center gap-[4px]">
      <UiIconButton
        v-if="data.hasChildren"
        size="xs"
        variant="ghost"
        :icon="data.expanded ? 'chevron-down' : 'chevron-right'"
        :icon-size="10"
        class="!rounded-[2px]"
        :title="data.expanded ? t('editor.dom.collapseChildren') : t('editor.dom.expandChildren')"
        @click.stop="data.onToggle(data.el.treePath)"
      />
      <span v-else class="invisible inline-flex h-[13px] w-[13px] flex-none" />

      <span
        class="flex-none rounded-[3px] px-[4px] font-600 [background:color-mix(in_srgb,var(--kind-color,var(--text-primary))_14%,transparent)] [color:var(--kind-color,var(--text-primary))]"
        :title="t(`editor.dom.kinds.${kind}`)"
      >&lt;{{ data.el.tag }}&gt;</span>
      <span v-if="data.el.id" class="max-w-[84px] flex-none overflow-hidden text-ellipsis whitespace-nowrap text-2">#{{ data.el.id }}</span>
      <span class="flex-1" />
      <span
        v-if="!data.expanded && data.hiddenChildren"
        class="flex-none rounded-[3px] bg-subtle px-[3px] text-[10px] text-3"
      >+{{ data.hiddenChildren }}</span>
    </header>

    <div class="flex min-w-0 items-center gap-[5px] overflow-hidden whitespace-nowrap">
      <span v-if="classes" class="max-w-[100px] flex-none overflow-hidden text-ellipsis text-[10px] text-3">.{{ classes }}</span>
      <span v-if="data.el.text" class="min-w-0 flex-1 overflow-hidden text-ellipsis font-[var(--font-sans)] text-[10.5px] text-2">{{ data.el.text }}</span>
    </div>
  </div>
</template>
