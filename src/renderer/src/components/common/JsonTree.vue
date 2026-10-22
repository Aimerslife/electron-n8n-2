<script setup lang="ts">
/**
 * 可折叠 JSON 树 —— M5 响应体的 Pretty 视图（M6 输出面板也会复用）。
 *
 * 颜色只用于「数据类型」，取自 Aura 允许的数据可视化五色（amber / green / teal / slate），
 * 不引入任何语义状态色：类型是数据属性，不是状态。
 */
import UiIcon from '@/ui/UiIcon.vue'
import { useI18n } from 'vue-i18n'
import { api } from '@/lib/api'
import {
  JSON_PATH_MIME,
  childJsonPath,
  type JsonPathDragPayload
} from '@/lib/jsonpath-drop'

/** 递归组件：显式声明名字，模板里的 <JsonTree> 才能解析到自身 */
defineOptions({ name: 'JsonTree' })

const { t } = useI18n()

const props = withDefaults(
  defineProps<{
    data: unknown
    /** 节点名（根节点为空） */
    name?: string
    /** 初始展开层数：0 = 只显示根 */
    expandDepth?: number
    depth?: number
    /** 数组元素的索引标记 */
    isLast?: boolean
    /** 当前 name 是数组下标（不是对象字段名）：用更淡的色阶区分两者 */
    isIndex?: boolean
    /** 当前节点在响应体里的 JSONPath，拖拽时写入载荷（默认根 `$`） */
    path?: string
    /**
     * 是否允许把节点拖出去（HTTP 响应 → 输出映射）。
     * 默认关闭：同一棵树还会出现在日志详情、上游数据等只管看的面板里，
     * 那里能拖出 `$.x` 反而会误导用户。
     */
    draggableRows?: boolean
  }>(),
  { expandDepth: 1, depth: 0, isLast: true, isIndex: false, path: '$', draggableRows: false }
)

const open = ref(props.depth < props.expandDepth)

const type = computed<'object' | 'array' | 'string' | 'number' | 'boolean' | 'null'>(() => {
  const value = props.data
  if (value === null || value === undefined) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'object') return 'object'
  return typeof value as 'string' | 'number' | 'boolean'
})

const isBranch = computed(() => type.value === 'object' || type.value === 'array')

const entries = computed<Array<[string, unknown]>>(() => {
  if (type.value === 'array') return (props.data as unknown[]).map((item, index) => [String(index), item])
  if (type.value === 'object') return Object.entries(props.data as Record<string, unknown>)
  return []
})

const count = computed(() => entries.value.length)

/** 子节点连同各自的 JSONPath：拖拽到输出映射时直接用这个路径 */
const rows = computed(() =>
  entries.value.map(([key, value]) => ({
    key,
    value,
    path: childJsonPath(props.path, key, type.value === 'array')
  }))
)

/**
 * 拖拽载荷里带的是「当前节点的 JSONPath」，不是显示文本：
 * 输出映射要的是能被 jsonpath-plus 求值的路径（`$.items[0].name`），而不是值本身。
 */
function onDragStart(event: DragEvent): void {
  if (!props.draggableRows) return
  const dt = event.dataTransfer
  if (!dt) return
  const payload: JsonPathDragPayload = { path: props.path, key: props.name ?? '' }
  dt.setData(JSON_PATH_MIME, JSON.stringify(payload))
  // 兜底：拖到外部文本目标时至少能落下一段可读路径
  dt.setData('text/plain', props.path)
  dt.effectAllowed = 'copy'
}

const preview = computed(() => {
  if (!isBranch.value) return ''
  if (!count.value) return type.value === 'array' ? '[]' : '{}'
  return type.value === 'array' ? `[${count.value}]` : `{${count.value}}`
})

const primitive = computed(() => {
  const value = props.data
  if (type.value === 'null') return 'null'
  if (type.value === 'string') return value as string
  return String(value)
})

/**
 * 长文本值（token / 长文案 / 内嵌 JSON 串）单行放不下，默认只能悬停看截断。
 * 让它可以点开成多行完整阅读，并提供一键复制 —— 这是排障时最常见的动作。
 */
const LONG_TEXT = 100

const isLongText = computed(() => type.value === 'string' && (props.data as string).length > LONG_TEXT)

const textOpen = ref(false)

const caretName = computed(() =>
  (isBranch.value ? open.value : textOpen.value) ? 'chevron-down' : 'chevron-right'
)

const copied = ref(false)
let copyTimer: ReturnType<typeof setTimeout> | undefined

async function copyPrimitive(): Promise<void> {
  try {
    await api.clipboard.writeText(primitive.value)
    copied.value = true
    clearTimeout(copyTimer)
    copyTimer = setTimeout(() => (copied.value = false), 1200)
  } catch {
    /* 复制失败保持安静：按钮只是辅助入口 */
  }
}
</script>

<template>
  <div class="jt-node" :class="{ leaf: !isBranch }">
    <div
      class="jt-row"
      :class="{ branch: isBranch, 'long-text': isLongText }"
      :draggable="draggableRows"
      @click="isBranch ? (open = !open) : isLongText && (textOpen = !textOpen)"
      @dragstart="onDragStart"
    >
      <UiIcon v-if="isBranch || isLongText" class="jt-caret" :name="caretName" />
      <span v-else class="jt-caret placeholder" />

      <span v-if="name !== undefined" class="jt-key" :class="{ index: isIndex }">{{ name }}</span>
      <span v-if="name !== undefined" class="jt-colon">:</span>

      <template v-if="isBranch">
        <span class="jt-preview">{{ preview }}</span>
      </template>
      <template v-else>
        <span
          class="jt-value"
          :class="[`t-${type}`, { 'text-open': textOpen }]"
          :title="isLongText ? (textOpen ? t('jsonTree.collapse') : t('jsonTree.expand')) : primitive"
        >{{ primitive }}</span>
      </template>

      <button
        v-if="isLongText"
        class="jt-copy"
        :title="copied ? t('jsonTree.copied') : t('jsonTree.copy')"
        @click.stop="copyPrimitive"
      >
        <UiIcon :name="copied ? 'check' : 'copy'" />
      </button>
    </div>

    <div v-if="isBranch && open" class="jt-children">
      <JsonTree
        v-for="(row, index) in rows"
        :key="row.key"
        :data="row.value"
        :name="row.key"
        :is-index="type === 'array'"
        :path="row.path"
        :draggable-rows="draggableRows"
        :depth="depth + 1"
        :expand-depth="expandDepth"
        :is-last="index === count - 1"
      />
      <div v-if="!count" class="jt-empty">{{ type === 'array' ? t('jsonTree.emptyArray') : t('jsonTree.emptyObject') }}</div>
    </div>
  </div>
</template>

<style scoped>
.jt-node {
  font-family: var(--font-mono);
  font-size: 11px;
  line-height: 1.7;
}

.jt-row {
  display: flex;
  align-items: baseline;
  gap: 4px;
  min-height: 20px;
  padding-left: 2px;
  border-radius: var(--r-xs);
}

/* 整行可拖：拖到输出映射面板即生成该节点的 JSONPath（分支行的 pointer 在后面覆盖） */
.jt-row[draggable='true'] {
  cursor: grab;
}

.jt-row[draggable='true']:active {
  cursor: grabbing;
}

.jt-row.branch {
  cursor: pointer;
}

.jt-row.branch:hover {
  background: var(--surface-chip);
}

.jt-row.long-text {
  cursor: pointer;
}

.jt-row.long-text:hover {
  background: var(--surface-chip);
}

.jt-caret {
  flex: none;
  width: 14px;
  font-size: 11px;
  color: var(--text-tertiary);
}

.jt-caret.placeholder {
  display: inline-block;
}

.jt-key {
  flex: none;
  color: var(--text-secondary);
}

/**
 * 数组下标：与对象字段名同样占用「name:」位置，但要能一眼区分。
 *  - 色阶降到 tertiary（字段名是 secondary）；
 *  - tabular-nums + 右侧对齐，0–25 与 0–100 都能对齐成一条竖线，便于逐项核对。
 */
.jt-key.index {
  min-width: 2.2ch;
  color: var(--text-tertiary);
  font-variant-numeric: tabular-nums;
  text-align: right;
}

.jt-colon {
  flex: none;
  color: var(--text-tertiary);
  margin-right: 2px;
}

.jt-preview {
  color: var(--text-tertiary);
}

/* 类型色 = Aura 数据可视化五色，与「状态色」严格分开 */
.jt-value {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  user-select: text;
}

/* 长文本展开态：多行完整显示，可选中复制 */
.jt-value.text-open {
  flex: 1 1 auto;
  overflow: visible;
  text-overflow: clip;
  white-space: pre-wrap;
  word-break: break-all;
}

.jt-copy {
  flex: none;
  display: inline-flex;
  align-items: center;
  padding: 1px 3px;
  margin-left: 2px;
  border: none;
  border-radius: var(--r-xs);
  background: transparent;
  color: var(--text-tertiary);
  font-size: 11px;
  cursor: pointer;
  opacity: 0;
  transition: opacity var(--t-fast) var(--ease), background var(--t-fast) var(--ease);
}

.jt-row:hover .jt-copy,
.jt-copy:focus-visible {
  opacity: 1;
}

.jt-copy:hover {
  background: var(--surface-chip);
  color: var(--text-secondary);
}

.jt-value.t-string {
  color: var(--viz-teal);
}

.jt-value.t-number {
  color: var(--viz-amber);
}

.jt-value.t-boolean {
  color: var(--viz-green);
}

.jt-value.t-null {
  color: var(--text-tertiary);
}

/* 子层用 1px 竖线做引导：结构靠 hairline，不靠缩进阴影 */
.jt-children {
  margin-left: 7px;
  padding-left: 9px;
  border-left: 1px solid var(--border-default);
}

.jt-empty {
  color: var(--text-tertiary);
  font-size: 11px;
}
</style>
