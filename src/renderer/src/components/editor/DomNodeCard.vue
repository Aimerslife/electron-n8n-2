<script setup lang="ts">
/**
 * DOM 结构图节点：一个 HTML 元素 = 一个块。
 *
 * 只呈现「元素身份」（tag / id / class / 文本）与折叠入口；
 * 动作（点击、输入、提取…）留在面板底部的动作条，避免块内堆按钮。
 */
import { Handle, Position, type NodeProps } from '@vue-flow/core'
import { DOM_IN_HANDLE, DOM_OUT_HANDLE, type DomNodeData } from '@/lib/dom-node-data'
import { DOM_ROLE_COLOR, domElementRole } from '@/lib/dom-tree'
import { useI18n } from 'vue-i18n'
import UiIcon from '@/ui/UiIcon.vue'

const props = defineProps<NodeProps<DomNodeData>>()

const { t } = useI18n()

const classes = computed(() => props.data.el.classes.slice(0, 2).join('.'))

/**
 * 元素类型 → 识别色。
 * 结构图动辄上百个块，只靠读标签分不清骨架与叶子；按标签语义（布局 / 列表 / 表格 / 标题 /
 * 文本 / 链接 / 按钮 / 表单 / 代码 / 媒体…）给每类一个稳定颜色：左侧色条 + 标签同色 tint，
 * 扫一眼就能分层。颜色令牌见 tokens.css 的 --dom-el-*（明暗主题各一套）。
 */
const role = computed(() => domElementRole(props.data.el.tag))
const roleColor = computed(() => DOM_ROLE_COLOR[role.value])
</script>

<template>
  <div
    class="dom-node"
    :class="{
      'is-selected': data.selected,
      'is-dim': data.dimmed,
      'is-flash': data.flashing
    }"
    :data-role="role"
    :style="{ '--el-color': roleColor }"
  >
    <Handle :id="DOM_IN_HANDLE" type="target" :position="Position.Top" class="dot" />
    <Handle :id="DOM_OUT_HANDLE" type="source" :position="Position.Bottom" class="dot" />

    <header class="row">
      <button
        v-if="data.hasChildren"
        class="expander"
        type="button"
        :title="data.expanded ? t('editor.domTree.collapseChildren') : t('editor.domTree.expandChildren')"
        @click.stop="data.onToggle(data.el.treePath)"
      >
        <UiIcon :name="data.expanded ? 'chevron-down' : 'chevron-right'" />
      </button>
      <span v-else class="expander placeholder" />

      <span class="tag">&lt;{{ data.el.tag }}&gt;</span>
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
  padding: 5px 8px 5px 10px;
  border: 1px solid var(--border-default);
  border-radius: var(--r-card);
  background: var(--surface-panel);
  box-shadow: var(--shadow-1);
  font-family: var(--font-mono);
  font-size: 11px;
  cursor: pointer;
}

/* 左缘元素识别色条：颜色由内联的 --el-color 决定，边框圆角跟随卡片 */
.dom-node::before {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  width: 3px;
  border-radius: var(--r-card) 0 0 var(--r-card);
  background: var(--el-color);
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

/* 标签名：元素的识别色（同色极淡底，保证在浅色/深色底上都够读） */
.tag {
  flex: none;
  padding: 0 3px;
  border-radius: 3px;
  background: color-mix(in srgb, var(--el-color) 12%, transparent);
  color: var(--el-color);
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
