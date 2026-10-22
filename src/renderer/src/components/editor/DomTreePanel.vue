<script setup lang="ts">
/**
 * HTML 结构树（元素块状 + 可折叠）。
 * 解析在主进程抓回的 outerHTML 上完成；本组件只负责折叠状态、筛选与「点选元素 → 添加动作」。
 */
import type { PickedElement } from '@shared/browser'
import {
  defaultExpandedKeys,
  flattenVisible,
  parseDomTree,
  type TreeElement
} from '@/lib/dom-tree'
import UiInput from '@/ui/UiInput.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiEmpty from '@/ui/UiEmpty.vue'
import UiStatusDot from '@/ui/UiStatusDot.vue'
import UiButton from '@/ui/UiButton.vue'
import UiIcon from '@/ui/UiIcon.vue'
import { useI18n } from 'vue-i18n'

const { t } = useI18n()

const props = defineProps<{ html: string; truncated: boolean; loading: boolean }>()
const emit = defineEmits<{
  /** 结构树点选元素 → 由父组件生成节点 */
  pick: [payload: { cssPath: string; describe: string; kind: 'click' | 'fill' | 'extract' | 'hover' | 'wait' }]
  /** 悬停联动：在页面中高亮 */
  hover: [cssPath: string | null]
  refresh: []
}>()

const filter = ref('')
const expanded = ref<Set<string>>(new Set())
const selectedKey = ref<string | null>(null)

const parsed = computed(() => parseDomTree(props.html))
const rows = computed(() => flattenVisible(parsed.value.root, expanded.value, filter.value))
const selected = computed(() => rows.value.find((r) => r.key === selectedKey.value) ?? null)

watch(
  () => props.html,
  (next) => {
    if (!next) {
      expanded.value = new Set()
      return
    }
    const result = parseDomTree(next)
    expanded.value = new Set(defaultExpandedKeys(result.root, 2))
    selectedKey.value = null
  },
  { immediate: true }
)

function toggle(node: TreeElement): void {
  const next = new Set(expanded.value)
  if (next.has(node.key)) next.delete(node.key)
  else next.add(node.key)
  expanded.value = next
}

function select(node: TreeElement): void {
  selectedKey.value = node.key
  emit('hover', node.cssPath)
}

function describe(node: TreeElement): string {
  const id = node.id ? `#${node.id}` : ''
  const classes = node.classes.length ? `.${node.classes.slice(0, 3).join('.')}` : ''
  return `<${node.tag}${id}${classes}>`
}

function shortText(node: TreeElement): string {
  const text = node.text.trim()
  if (!text) return ''
  return text.length > 46 ? `${text.slice(0, 46)}…` : text
}

/** 结构树里的「元素 → 动作」入口，等价于在画面中拾取后点动作条 */
function act(kind: 'click' | 'fill' | 'extract' | 'hover' | 'wait'): void {
  if (!selected.value) return
  emit('pick', { cssPath: selected.value.cssPath, describe: describe(selected.value), kind })
}

defineExpose({ selectedPath: () => selected.value?.cssPath ?? null })
</script>

<template>
  <div class="dom-tree">
    <header class="head">
      <UiInput
        v-model="filter"
        size="sm"
        prefix-icon="search"
        :placeholder="t('editor.dom.filterPlaceholder')"
        clearable
        block
      />
      <UiIconButton
        icon="refresh"
        size="sm"
        :title="t('editor.dom.refreshTitle')"
        :disabled="loading"
        @click="emit('refresh')"
      />
    </header>

    <div class="meta hairline-b">
      <span class="mono">{{ t('editor.dom.elementCount', { count: parsed.nodeCount }) }}</span>
      <span v-if="truncated" class="state-warning">{{ t('editor.dom.truncated') }}</span>
      <span v-if="filter" class="mono">{{ t('editor.dom.hitCount', { count: rows.length }) }}</span>
    </div>

    <div v-if="rows.length" class="list scroll-area">
      <div
        v-for="node in rows"
        :key="node.key"
        class="row"
        :class="{ active: node.key === selectedKey }"
        :style="{ paddingLeft: `${6 + node.depth * 12}px` }"
        @click="select(node)"
      >
        <button
          class="expander"
          :class="{ invisible: !node.children.length }"
          @click.stop="toggle(node)"
        >
          <UiIcon :name="expanded.has(node.key) || filter ? 'chevron-down' : 'chevron-right'" />
        </button>

        <span class="tag">{{ node.tag }}</span>
        <span v-if="node.id" class="id mono">#{{ node.id }}</span>
        <span v-if="node.classes.length" class="classes mono">.{{ node.classes.slice(0, 2).join('.') }}</span>
        <span v-if="shortText(node)" class="text">{{ shortText(node) }}</span>
        <span v-if="node.childCount > node.children.length" class="mono dim">
          +{{ node.childCount - node.children.length }}
        </span>
      </div>
    </div>

    <UiEmpty
      v-else
      compact
      icon="list-tree"
      :title="t('editor.dom.emptyTitle')"
      :description="t('editor.dom.emptyDesc')"
    >
      <UiButton variant="secondary" size="sm" :loading="loading" @click="emit('refresh')">
        {{ t('editor.dom.refresh') }}
      </UiButton>
    </UiEmpty>

    <!-- 元素动作条：点选元素块 → 直接添加动作 -->
    <footer v-if="selected" class="action-bar hairline-t">
      <div class="picked-line">
        <UiStatusDot status="idle" :size="6" />
        <span class="mono ellipsis" :title="selected.cssPath">{{ describe(selected) }}</span>
      </div>
      <div class="acts">
        <UiButton size="sm" variant="primary" icon="bullseye" @click="act('click')">
          {{ t('editor.browser.actions.click') }}
        </UiButton>
        <UiButton size="sm" variant="secondary" icon="pencil" @click="act('fill')">
          {{ t('editor.browser.actions.fill') }}
        </UiButton>
        <UiButton size="sm" variant="secondary" icon="comment" @click="act('extract')">
          {{ t('editor.browser.actions.extract') }}
        </UiButton>
        <UiButton size="sm" variant="secondary" icon="eye-dropper" @click="act('hover')">
          {{ t('editor.browser.actions.hover') }}
        </UiButton>
        <UiButton size="sm" variant="secondary" icon="stopwatch" @click="act('wait')">
          {{ t('editor.browser.actions.wait') }}
        </UiButton>
      </div>
      <RouterLink class="path mono ellipsis" :title="selected.cssPath" to="#">
        {{ selected.cssPath }}
      </RouterLink>
    </footer>
  </div>
</template>

<style scoped>
.dom-tree {
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
}

.head {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: none;
  padding: 8px;
}

.meta {
  display: flex;
  align-items: center;
  gap: 10px;
  flex: none;
  height: 24px;
  padding: 0 10px;
  font-size: 11px;
  color: var(--text-tertiary);
}

.list {
  flex: 1;
  min-height: 0;
  padding: 4px 0 8px;
}

.row {
  display: flex;
  align-items: center;
  gap: 5px;
  height: 25px;
  padding-right: 8px;
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-secondary);
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
}

.row:hover {
  background: var(--surface-chip);
}

/* 列表 / 树的行选中态：Aura 统一用 #f1f5f9 着色，文字转 Ink，不用反色块 */
.row.active {
  background: var(--surface-selected);
  color: var(--text-primary);
}

.expander {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 15px;
  height: 15px;
  border: none;
  background: transparent;
  color: inherit;
  font-size: 12px;
  cursor: pointer;
  opacity: 0.65;
}

.expander.invisible {
  visibility: hidden;
}

/* 标签名 / id / class 都是「分类」而非「状态」：Aura 规定分类永不按颜色编码，
   语义交给文字本身（配合等宽字形），因此这里只用文字色阶区分。 */
.tag {
  flex: none;
  color: var(--text-body);
}

.row.active .tag {
  color: var(--text-primary);
}

.id {
  flex: none;
  color: var(--text-secondary);
}

.row.active .id {
  color: var(--text-primary);
}

.classes {
  flex: none;
  color: var(--text-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 180px;
}

.row.active .classes {
  color: var(--text-secondary);
}

.text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  font-family: var(--font-sans);
  color: var(--text-tertiary);
}

.row.active .text {
  color: var(--text-body);
}

.dim {
  color: var(--text-tertiary);
  font-size: 11px;
}

.action-bar {
  flex: none;
  padding: 8px;
  background: var(--surface-panel);
}

.picked-line {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 6px;
  font-size: 11px;
  color: var(--text-secondary);
}

.acts {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.path {
  display: block;
  margin-top: 6px;
  font-size: 11px;
  color: var(--text-tertiary);
}

.ellipsis {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
