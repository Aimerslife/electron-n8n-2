<script setup lang="ts">
/**
 * HTML 结构图（Vue Flow 块状节点）。
 *
 * 与内嵌浏览器双向联动：
 *  - 点块 → 选中节点，并把对应元素在页面里高亮（深层节点自动滚进视口）；
 *  - 点页面 → 主进程回传 treePath，这里按「最近祖先」定位、展开祖先链、居中闪烁。
 *
 * 渲染规模约束：只渲染「已展开」的子树，超出上限截断，避免大页面把画布拖死。
 */
import type { Ref } from 'vue'
import { MarkerType, Position, VueFlow, useVueFlow, type Edge, type Node } from '@vue-flow/core'
import {
  ancestorPathsOf,
  collectVisibleNodes,
  defaultExpandedPaths,
  indexDomTree,
  parseDomTree,
  resolveNearestNode,
  searchDomTree,
  type ParseResult,
  type TreeElement
} from '@/lib/dom-tree'
import { DOM_NODE_HEIGHT, DOM_NODE_WIDTH, layoutDomNodes } from '@/lib/dom-flow-layout'
import { DOM_IN_HANDLE, DOM_OUT_HANDLE, type DomNodeData } from '@/lib/dom-node-data'
import { useDomInspectorStore } from '@/stores/dom-inspector'
import DomNodeCard from './DomNodeCard.vue'
import DomTreeEdge from './DomTreeEdge.vue'
import UiInput from '@/ui/UiInput.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiButton from '@/ui/UiButton.vue'
import UiEmpty from '@/ui/UiEmpty.vue'
import { useI18n } from 'vue-i18n'

const { t } = useI18n()

const props = defineProps<{
  html: string
  truncated: boolean
  loading: boolean
  /** 页面已导航：当前结构是旧快照 */
  stale?: boolean
  /** 快照所属文档：空 = 主文档，非空 = iframe 选择器链 */
  framePath?: string[]
}>()

const emit = defineEmits<{
  pick: [
    payload: {
      cssPath: string
      describe: string
      kind: 'click' | 'fill' | 'extract' | 'hover' | 'wait'
    }
  ]
  /** 悬停/选中联动：在页面中高亮；第二参数表示是否需要滚动，第三参数是精确树路径 */
  hover: [cssPath: string | null, scroll?: boolean, treePath?: string | null]
  refresh: []
  /** 从 iframe 结构切回主文档 */
  main: []
}>()

const MAX_VISIBLE = 600
/** 定位命中被截断时放宽渲染上限：只为了让目标节点（及它的祖先）能出现在画布上 */
const MAX_VISIBLE_LOCATED = 2000
/** 自动展开的节点预算：在预算内尽量多展开几层，避免一打开只看到 <html> */
const AUTO_EXPAND_BUDGET = 160

const inspector = useDomInspectorStore()
const nodeTypes = { dom: markRaw(DomNodeCard) }
const edgeTypes = { domTree: markRaw(DomTreeEdge) }
const { zoomIn, zoomOut, fitView, setCenter, setViewport, getViewport, findNode, dimensions } =
  useVueFlow()

const tree = shallowRef<ParseResult>({ root: null, nodeCount: 0, truncated: false })
const index = computed(() => indexDomTree(tree.value.root))

// Vue Flow 的 Node 泛型极深，用 `ref([]) as Ref<T>` 规避 UnwrapRef 的类型爆炸
const flowNodes = ref([]) as Ref<Node[]>
const flowEdges = ref([]) as Ref<Edge[]>
const keyByPath = new Map<string, string>()
const notFound = ref(false)
/** 每次重新解析自增：保证「同一页面刷新」也会重建节点（key 会重复） */
const parseSeq = ref(0)
let fitTimer: number | undefined
/** 本次解析后是否已经定位过：是则不让「初始视口对齐」覆盖定位结果 */
let locatedSinceParse = false
/** 当前快照所属 iframe 链（空 = 主文档），只用于展示 */
const frameLabel = computed(() => (props.framePath ?? []).join(' >> '))

/**
 * 结构块 → 页面高亮。
 * iframe 快照里的 treePath/cssPath 都是 frame 内部路径，交给 PageEditorView 时连同 framePath
 * 一起下传，由主进程在同一个 frame 里解析 —— 早期这里直接跳过，导致 iframe 页面点结构块没反应。
 */
function highlightPage(
  cssPath: string | null,
  treePath: string | null,
  scroll?: boolean
): void {
  if (!cssPath && !treePath) return
  emit('hover', cssPath, scroll === true, treePath)
}

const filter = computed({
  get: () => inspector.filter,
  set: (value: string) => {
    inspector.filter = value
  }
})

/* ---------------- 可见子树 ---------------- */
const searchResult = computed(() => searchDomTree(tree.value.root, inspector.filter))

/** 父路径：`/html[1]/body[1]/div[2]`；根返回 null */
function parentKeyPath(treePath: string): string | null {
  const segments = treePath.split('/').filter(Boolean)
  if (segments.length <= 1) return null
  return `/${segments.slice(0, -1).join('/')}`
}

function collectByPathSet(root: TreeElement | null, paths: Set<string>): TreeElement[] {
  const out: TreeElement[] = []
  const visit = (node: TreeElement): void => {
    if (!paths.has(node.treePath)) return
    out.push(node)
    node.children.forEach(visit)
  }
  if (root) visit(root)
  return out
}

const allVisible = computed(() => {
  const matched = searchResult.value
  if (matched) return collectByPathSet(tree.value.root, matched.visible)
  return collectVisibleNodes(tree.value.root, inspector.expanded)
})

/**
 * 被定位节点在完整可见列表里的下标。
 * 展开祖先会连带出兄弟分支（典型：展开 tbody 一下冒出几百行），
 * 按 600 截断后目标很可能正好落在截断线之外 —— 那会让「联动」表现为完全没反应。
 */
const locatedIndex = computed(() => {
  const target = inspector.selected
  if (!target) return -1
  return allVisible.value.findIndex((node) => node.treePath === target)
})

/** DFS 前序保证祖先一定排在子孙之前：放宽到目标下标即可保证祖先链完整 */
const visibleLimit = computed(() => {
  if (locatedIndex.value < MAX_VISIBLE) return MAX_VISIBLE
  return Math.min(locatedIndex.value + 1, MAX_VISIBLE_LOCATED)
})

const visibleNodes = computed(() => allVisible.value.slice(0, visibleLimit.value))
const clipped = computed(() => allVisible.value.length > visibleLimit.value)

/* ---------------- 图节点 / 边 ---------------- */
function toggleNode(treePath: string): void {
  inspector.toggle(treePath)
}

/**
 * 首次载入页面结构时的展开集合（treePath 维度）。
 * 至少展开 3 层，并在节点预算内尽量再展开到 4~5 层，避免用户只能看到 <html> 再逐层点击。
 */
function autoExpandPaths(): string[] {
  const root = tree.value.root
  if (!root) return []
  let best = defaultExpandedPaths(root, 3)
  for (let depth = 4; depth <= 5; depth += 1) {
    const paths = defaultExpandedPaths(root, depth)
    if (collectVisibleNodes(root, new Set(paths)).length > AUTO_EXPAND_BUDGET) break
    best = paths
  }
  return best
}

function rebuild(): void {
  const nodes = visibleNodes.value
  keyByPath.clear()
  for (const node of nodes) keyByPath.set(node.treePath, node.key)

  const layout = layoutDomNodes(
    nodes.map((node) => {
      const parentPath = parentKeyPath(node.treePath)
      return {
        key: node.key,
        parentKey: parentPath ? keyByPath.get(parentPath) ?? null : null
      }
    }),
    { mode: inspector.layoutMode }
  )

  flowNodes.value = nodes.map((node) => {
    const expanded = inspector.expanded.has(node.treePath)
    const data: DomNodeData = {
      el: node,
      expanded,
      hasChildren: node.children.length > 0,
      hiddenChildren: Math.max(0, node.childCount - node.children.length),
      selected: inspector.selected === node.treePath,
      dimmed: false,
      flashing: inspector.flash === node.treePath,
      onToggle: toggleNode
    }
    return {
      id: node.key,
      type: 'dom',
      position: layout.get(node.key) ?? { x: 0, y: 0 },
      // 竖向树：连线从父节点底部出发、落到子节点顶部。
      // 显式写在节点上，避免 Vue Flow 在 handle 尺寸尚未测量时退回默认的左右方向，
      // 那样会画出一条从两侧绕行的怪曲线。
      sourcePosition: Position.Bottom,
      targetPosition: Position.Top,
      data
    }
  })

  const edges: Edge[] = []
  for (const node of nodes) {
    const parentPath = parentKeyPath(node.treePath)
    const parentKey = parentPath ? keyByPath.get(parentPath) : undefined
    if (!parentKey) continue
    edges.push({
      id: `e-${parentKey}-${node.key}`,
      source: parentKey,
      target: node.key,
      sourceHandle: DOM_OUT_HANDLE,
      targetHandle: DOM_IN_HANDLE,
      type: 'domTree',
      markerEnd: {
        type: MarkerType.ArrowClosed,
        color: 'var(--border-strong)',
        width: 14,
        height: 14
      },
      style: { strokeWidth: 1.2, stroke: 'var(--border-strong)' }
    })
  }
  flowEdges.value = edges
}

const visibleKey = computed(
  () =>
    `${parseSeq.value}::` +
    visibleNodes.value
      .map((node) => `${node.key}:${inspector.expanded.has(node.treePath) ? 1 : 0}`)
      .join('|')
)

/** 选中/闪烁只打补丁，避免重建节点打断视口动画 */
function patchFlags(): void {
  for (const node of flowNodes.value) {
    const data = node.data as DomNodeData
    const selected = inspector.selected === data.el.treePath
    const flashing = inspector.flash === data.el.treePath
    if (data.selected !== selected) data.selected = selected
    if (data.flashing !== flashing) data.flashing = flashing
  }
}

watch(() => inspector.selected, patchFlags)
watch(() => inspector.flash, patchFlags)

/* ---------------- 定位（页面 → 结构块） ---------------- */
function centerOn(key: string, zoom?: number): void {
  const node = findNode(key)
  if (!node) return
  const width = node.dimensions?.width || DOM_NODE_WIDTH
  const height = node.dimensions?.height || DOM_NODE_HEIGHT
  setCenter(node.position.x + width / 2, node.position.y + height / 2, {
    zoom: zoom ?? Math.max(getViewport().zoom, 0.8),
    duration: 320
  })
}

/** 竖向树初视图：根节点水平居中、贴近顶部，避免把整棵树缩到看不清 */
function placeRootAtTop(): void {
  const root = tree.value.root
  if (!root) return
  const node = findNode(root.key)
  if (!node) return
  const zoom = 0.85
  const viewWidth = dimensions.value.width || 400
  const width = node.dimensions?.width || DOM_NODE_WIDTH
  void setViewport(
    {
      x: viewWidth / 2 - (node.position.x + width / 2) * zoom,
      y: 24,
      zoom
    },
    { duration: 0 }
  )
}

async function locatePending(): Promise<void> {
  // 结构还没抓到：先不消费请求，等 html 到达后由解析 watcher 再触发一次
  if (!tree.value.root) return
  const requested = inspector.consumeLocate()
  if (!requested) return

  const found = resolveNearestNode(index.value, requested)
  if (!found) {
    notFound.value = true
    return
  }
  notFound.value = false

  // 搜索态下目标可能被过滤掉了：定位优先，先清掉过滤
  const searching = searchResult.value
  if (searching && !searching.visible.has(found.node.treePath)) inspector.filter = ''

  inspector.expand(ancestorPathsOf(found.node.treePath))
  inspector.select(found.node.treePath)
  // 两拍：第一拍让展开状态落到可见列表，第二拍等 Vue Flow 真正挂载节点
  await nextTick()
  await nextTick()

  centerOn(keyByPath.get(found.node.treePath) ?? found.node.key)
  inspector.flashNode(found.node.treePath)
  // 定位过就把视口交出去：稍后的「钉根节点/全览」不能把画面拉回去
  locatedSinceParse = true
  // 用户刚点的就是这个元素，不要再 scrollIntoView（会把页面顶走）
  highlightPage(found.node.cssPath, found.node.treePath)
}

/* ---------------- 解析：html 变一次只解析一次 ---------------- */
watch(
  () => props.html,
  async (html) => {
    if (!html) {
      window.clearTimeout(fitTimer)
      locatedSinceParse = false
      tree.value = { root: null, nodeCount: 0, truncated: false }
      inspector.reset()
      flowNodes.value = []
      flowEdges.value = []
      return
    }
    tree.value = parseDomTree(html)
    parseSeq.value += 1
    locatedSinceParse = false
    inspector.setExpanded(autoExpandPaths())
    inspector.select(null)
    notFound.value = false
    await nextTick()
    // 节点 mounted 后 Vue Flow 才量到尺寸，延一拍再做视口对齐
    window.clearTimeout(fitTimer)
    fitTimer = window.setTimeout(() => {
      fitTimer = undefined
      if (!tree.value.root) return
      // 有待定位：视口交给定位逻辑，别先把画面钉到根节点
      if (inspector.pendingLocate) {
        void locatePending()
        return
      }
      if (locatedSinceParse) return
      // 小树直接全览；大树把根节点钉在顶部、保持可读缩放，向下浏览即可
      if (visibleNodes.value.length <= 30) void fitView({ padding: 0.2, maxZoom: 0.95 })
      else placeRootAtTop()
    }, 60)
  },
  { immediate: true }
)

watch([visibleKey, () => inspector.layoutMode], rebuild, { immediate: true })
watch(() => inspector.pendingLocate, locatePending)

onMounted(() => {
  inspector.setPanelMounted(true)
  inspector.markSeen()
  if (inspector.pendingLocate) void locatePending()
})

onBeforeUnmount(() => {
  inspector.setPanelMounted(false)
  window.clearTimeout(fitTimer)
})

/* ---------------- 交互 ---------------- */
function onNodeClick(payload: { node: Node }): void {
  const element = (payload.node.data as DomNodeData).el
  inspector.select(element.treePath)
  highlightPage(element.cssPath, element.treePath, true)
}

function onNodeDoubleClick(payload: { node: Node }): void {
  const element = (payload.node.data as DomNodeData).el
  if (!element.children.length) return
  toggleNode(element.treePath)
}

function onNodeEnter(payload: { node: Node }): void {
  const element = (payload.node.data as DomNodeData).el
  highlightPage(element.cssPath, element.treePath)
}

function onNodeLeave(): void {
  emit('hover', null)
}

const selectedNode = computed(() =>
  inspector.selected ? index.value.byPath.get(inspector.selected) ?? null : null
)

function describe(node: TreeElement): string {
  const id = node.id ? `#${node.id}` : ''
  const classes = node.classes.length ? `.${node.classes.slice(0, 3).join('.')}` : ''
  return `<${node.tag}${id}${classes}>`
}

function act(kind: 'click' | 'fill' | 'extract' | 'hover' | 'wait'): void {
  if (!selectedNode.value) return
  emit('pick', {
    cssPath: selectedNode.value.cssPath,
    describe: describe(selectedNode.value),
    kind
  })
}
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
      class="flex h-[26px] flex-none items-center gap-[8px] overflow-hidden border-b border-hairline px-[8px] text-[11px] text-3"
    >
      <span class="mono min-w-0 truncate">{{ t('editor.dom.elementCount', { count: tree.nodeCount }) }}</span>
      <span class="mono min-w-0 truncate">{{ t('editor.dom.visibleCount', { count: visibleNodes.length }) }}</span>
      <span v-if="truncated" class="flex-none whitespace-nowrap text-[var(--state-warning)]">
        {{ t('editor.dom.truncated') }}
      </span>
      <span v-if="clipped" class="min-w-0 truncate text-[var(--state-warning)]">
        {{ t('editor.dom.clipped', { count: visibleLimit }) }}
      </span>
      <button v-if="framePath?.length" class="min-w-0 truncate text-[var(--state-warning)] hover:underline"
        :title="t('editor.dom.frameHint')" @click="emit('main')">
        {{ t('editor.dom.frameChip', { frame: frameLabel }) }}
      </button>
      <span v-if="stale" class="flex-none whitespace-nowrap text-[var(--state-warning)]">
        {{ t('editor.dom.stale') }}
      </span>
      <span class="min-w-[4px] flex-1" />
      <UiIconButton
        icon="sitemap"
        size="xs"
        variant="ghost"
        :active="inspector.layoutMode === 'layered'"
        :title="t('editor.dom.layoutLayered')"
        @click="inspector.layoutMode = 'layered'"
      />
      <UiIconButton
        icon="align-left"
        size="xs"
        variant="ghost"
        :active="inspector.layoutMode === 'compact'"
        :title="t('editor.dom.layoutCompact')"
        @click="inspector.layoutMode = 'compact'"
      />
      <UiIconButton
        icon="search-minus"
        size="sm"
        :title="t('project.canvas.zoomOut')"
        @click="zoomOut()"
      />
      <UiIconButton
        icon="search-plus"
        size="sm"
        :title="t('project.canvas.zoomIn')"
        @click="zoomIn()"
      />
      <UiIconButton
        icon="expand"
        size="sm"
        :title="t('project.canvas.fitView')"
        @click="fitView({ padding: 0.18 })"
      />
    </div>

    <div v-if="notFound" class="flex-none border-b border-hairline bg-surface px-[10px] py-[4px] text-[11px] text-[var(--state-warning)]">{{ t('editor.dom.notFound') }}</div>

    <div class="dot-grid relative flex-1 min-h-0 bg-[var(--surface-sunken)]">
      <VueFlow
        v-if="flowNodes.length"
        :nodes="flowNodes"
        :edges="flowEdges"
        :node-types="nodeTypes"
        :edge-types="edgeTypes"
        :min-zoom="0.15"
        :max-zoom="1.6"
        :nodes-draggable="false"
        :nodes-connectable="false"
        :elements-selectable="false"
        :zoom-on-double-click="false"
        :default-viewport="{ x: 24, y: 24, zoom: 0.85 }"
        @node-click="onNodeClick"
        @node-double-click="onNodeDoubleClick"
        @node-mouse-enter="onNodeEnter"
        @node-mouse-leave="onNodeLeave"
      />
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
    </div>

    <!-- 选中元素 → 动作条（与列表版行为一致） -->
    <footer v-if="selectedNode" class="flex-none border-t border-hairline bg-surface p-[8px]">
      <div class="mb-[6px] flex items-center gap-[6px] text-[11px] text-2">
        <span class="mono min-w-0 overflow-hidden text-ellipsis whitespace-nowrap" :title="selectedNode.cssPath">{{ describe(selectedNode) }}</span>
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
      <span class="mt-[5px] block overflow-hidden text-ellipsis whitespace-nowrap font-[var(--font-mono)] text-[10.5px] text-3" :title="selectedNode.cssPath">{{ selectedNode.cssPath }}</span>
    </footer>
  </div>
</template>
