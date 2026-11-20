<script setup lang="ts">
/**
 * HTML 结构树（元素块状 + 可折叠）。
 * 解析在主进程抓回的 outerHTML 上完成；本组件只负责折叠状态、筛选与「点选元素 → 添加动作」。
 *
 * 选中态的层级（行底色 → 标签 → id → class → 文本）逐级减弱，用条件类表达；
 * 缩进深度是运行时数据，继续走内联 padding-left。
 */
import type { PickedElement } from '@shared/browser'
import {
  DOM_ROLE_COLOR,
  defaultExpandedKeys,
  domElementRole,
  flattenVisible,
  parseDomTree,
  type TreeElement
} from '@/lib/dom-tree'
import UiInput from '@/ui/UiInput.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiEmpty from '@/ui/UiEmpty.vue'
import UiStatusDot from '@/ui/UiStatusDot.vue'
import UiButton from '@/ui/UiButton.vue'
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

/** 元素识别色：与结构图（DomNodeCard）同一套口径，列表里也能按颜色分层 */
function roleColor(node: TreeElement): string {
  return DOM_ROLE_COLOR[domElementRole(node.tag)]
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
  <div class="flex h-full min-h-0 flex-col">
    <header class="flex flex-none items-center gap-[6px] p-[8px]">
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

    <div
      class="flex h-[24px] flex-none items-center gap-[10px] overflow-hidden border-b border-hairline px-[10px] text-[11px] text-3"
    >
      <span class="mono flex-none whitespace-nowrap">{{ t('editor.dom.elementCount', { count: parsed.nodeCount }) }}</span>
      <span v-if="truncated" class="flex-none whitespace-nowrap text-[var(--state-warning)]">
        {{ t('editor.dom.truncated') }}
      </span>
      <span v-if="filter" class="mono min-w-0 truncate">{{ t('editor.dom.hitCount', { count: rows.length }) }}</span>
    </div>

    <div v-if="rows.length" class="flex-1 min-h-0 pt-[4px] pb-[8px] scroll-area">
      <div
        v-for="node in rows"
        :key="node.key"
        class="flex h-[25px] items-center gap-[5px] overflow-hidden whitespace-nowrap pr-[8px] font-[var(--font-mono)] text-[11px] cursor-pointer"
        :class="node.key === selectedKey ? 'bg-[var(--surface-selected)] text-1' : 'text-2 hover:bg-subtle'"
        :style="{ paddingLeft: `${6 + node.depth * 12}px`, boxShadow: `inset 2px 0 0 ${roleColor(node)}` }"
        @click="select(node)"
      >
        <UiIconButton
          size="xs"
          variant="ghost"
          :icon="expanded.has(node.key) || filter ? 'chevron-down' : 'chevron-right'"
          :icon-size="12"
          class="opacity-[0.65]"
          :class="!node.children.length && 'invisible'"
          @click.stop="toggle(node)"
        />

        <!-- 标签名按元素类型上色（布局 / 表格 / 表单 / 媒体…），行首同色细条与结构图保持一致；
             id / class / 文本仍是中性色阶：它们是「属性」，不该和元素类型抢注意力 -->
        <span class="flex-none font-600" :style="{ color: roleColor(node) }">{{ node.tag }}</span>
        <span v-if="node.id" class="mono flex-none" :class="node.key === selectedKey ? 'text-1' : 'text-2'">#{{ node.id }}</span>
        <span
          v-if="node.classes.length"
          class="max-w-[180px] flex-none overflow-hidden text-ellipsis"
          :class="node.key === selectedKey ? 'text-2' : 'text-3'"
        >.{{ node.classes.slice(0, 2).join('.') }}</span>
        <span
          v-if="shortText(node)"
          class="min-w-0 flex-1 overflow-hidden text-ellipsis font-[var(--font-sans)]"
          :class="node.key === selectedKey ? 'text-body' : 'text-3'"
        >{{ shortText(node) }}</span>
        <span v-if="node.childCount > node.children.length" class="mono text-[11px] text-3">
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
    <footer v-if="selected" class="flex-none border-t border-hairline bg-surface p-[8px]">
      <div class="mb-[6px] flex items-center gap-[6px] text-[11px] text-2">
        <UiStatusDot status="idle" :size="6" />
        <span class="mono min-w-0 overflow-hidden text-ellipsis whitespace-nowrap" :title="selected.cssPath">{{ describe(selected) }}</span>
      </div>
      <div class="flex flex-wrap gap-[4px]">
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
      <RouterLink
        class="mt-[6px] block overflow-hidden text-ellipsis whitespace-nowrap font-[var(--font-mono)] text-[11px] text-3"
        :title="selected.cssPath"
        to="#"
      >
        {{ selected.cssPath }}
      </RouterLink>
    </footer>
  </div>
</template>
