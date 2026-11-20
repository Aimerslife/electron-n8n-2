<script setup lang="ts">
/**
 * 可折叠 JSON 树 —— M5 响应体的 Pretty 视图（M6 输出面板也会复用）。
 *
 * 颜色只用于「数据类型」，取自 Aura 允许的数据可视化五色（amber / green / teal / slate），
 * 不引入任何语义状态色：类型是数据属性，不是状态。
 *
 * 样式全部走 UnoCSS；类型色与「可拖拽光标」这类动态值写成静态类名表/计算产物，
 * 避免 `t-${type}` 这种 UnoCSS 扫描不到的拼接。
 */
import UiIcon from '@/ui/UiIcon.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import { useI18n } from 'vue-i18n'
import { api } from '@/lib/api'
import { unwrapJsonForDisplay } from '@/lib/preview'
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

/**
 * 展示用数据：内容本身是 JSON 文本的字符串（脚本 stringify 结果、接口 body、
 * 日志治理的深层截断预览串）解析成对象按分支渲染，转义（\"、\/）消失。
 * 只影响显示；复制按钮拿的仍是完整原始值（primitive 不走这里）。
 */
const displayData = computed<unknown>(() => {
  const value = props.data
  if (typeof value === 'string') {
    const parsed = unwrapJsonForDisplay(value)
    if (typeof parsed === 'object' && parsed !== null) return parsed
  }
  return value
})

const type = computed<'object' | 'array' | 'string' | 'number' | 'boolean' | 'null'>(() => {
  const value = displayData.value
  if (value === null || value === undefined) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'object') return 'object'
  return typeof value as 'string' | 'number' | 'boolean'
})

const isBranch = computed(() => type.value === 'object' || type.value === 'array')

/** 类型色 = Aura 数据可视化五色，与「状态色」严格分开 */
const TYPE_CLASS: Record<string, string> = {
  string: 'text-[var(--viz-teal)]',
  number: 'text-[var(--viz-amber)]',
  boolean: 'text-[var(--viz-green)]',
  null: 'text-3'
}

const entries = computed<Array<[string, unknown]>>(() => {
  const value = displayData.value
  if (type.value === 'array') return (value as unknown[]).map((item, index) => [String(index), item])
  if (type.value === 'object') return Object.entries(value as Record<string, unknown>)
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
 * 长文本值（token / 长文案 / 内嵌 JSON 串）放不下：默认最多显示三行，超出省略号；
 * 点开成多行完整阅读，复制按钮拿的始终是完整原始值 —— 显示截断不影响复制内容。
 */
const LONG_TEXT = 100

const isLongText = computed(() => type.value === 'string' && (props.data as string).length > LONG_TEXT)

/** 光标：分支与长文本是「点击展开」，其余叶子是「可拖拽」 */
const rowCursor = computed(() => {
  if (isBranch.value || isLongText.value) return 'cursor-pointer'
  return props.draggableRows ? 'cursor-grab active:cursor-grabbing' : ''
})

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
  <div class="font-[var(--font-mono)] text-[11px] leading-[1.7]">
    <div
      class="group flex min-h-[20px] items-baseline gap-[4px] rounded-[var(--r-xs)] pl-[2px]"
      :class="[(isBranch || isLongText) && 'hover:bg-subtle', rowCursor]"
      :draggable="draggableRows"
      @click="isBranch ? (open = !open) : isLongText && (textOpen = !textOpen)"
      @dragstart="onDragStart"
    >
      <UiIcon v-if="isBranch || isLongText" class="w-[14px] flex-none text-[11px] text-3" :name="caretName" />
      <span v-else class="inline-block w-[14px] flex-none" />

      <span
        v-if="name !== undefined"
        class="flex-none"
        :class="isIndex ? 'min-w-[2.2ch] text-right tabular text-3' : 'text-2'"
      >{{ name }}</span>
      <span v-if="name !== undefined" class="mr-[2px] flex-none text-3">:</span>

      <template v-if="isBranch">
        <span class="text-3">{{ preview }}</span>
      </template>
      <template v-else>
        <span
          class="min-w-0 overflow-hidden select-text"
          :class="[
            TYPE_CLASS[type],
            textOpen
              ? 'flex-[1_1_auto] overflow-visible text-clip whitespace-pre-wrap break-all'
              : isLongText
                ? 'line-clamp-3 break-all'
                : 'text-ellipsis whitespace-nowrap'
          ]"
          :title="isLongText ? (textOpen ? t('jsonTree.collapse') : t('jsonTree.expand')) : primitive"
        >{{ primitive }}</span>
      </template>

      <UiIconButton
        v-if="isLongText"
        :icon="copied ? 'check' : 'copy'"
        size="xs"
        variant="ghost"
        :icon-size="11"
        class="ml-[2px] opacity-0 transition-opacity duration-[var(--t-fast)] group-hover:opacity-100 focus-visible:opacity-100"
        :title="copied ? t('jsonTree.copied') : t('jsonTree.copy')"
        @click.stop="copyPrimitive"
      />
    </div>

    <div v-if="isBranch && open" class="ml-[7px] border-l border-hairline pl-[9px]">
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
      <div v-if="!count" class="text-[11px] text-3">{{ type === 'array' ? t('jsonTree.emptyArray') : t('jsonTree.emptyObject') }}</div>
    </div>
  </div>
</template>
