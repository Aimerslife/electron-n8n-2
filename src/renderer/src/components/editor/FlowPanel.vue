<script setup lang="ts">
/**
 * 自动化流程图（Vue Flow）。
 * 默认垂直串联，节点位置由用户拖拽决定并落库；运行时按节点状态实时着色。
 */
import type { Ref } from 'vue'
import { MarkerType, VueFlow, useVueFlow, type Connection, type Edge, type Node } from '@vue-flow/core'
import type { NodeStatus, WorkflowNode, WorkflowType } from '@shared/types'
import { NODE_GROUP_LABEL, NODE_SPECS, type NodeGroup } from '@shared/node-spec'
import FlowNodeCard from './FlowNodeCard.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiButton from '@/ui/UiButton.vue'
import UiDialog from '@/ui/UiDialog.vue'
import UiEmpty from '@/ui/UiEmpty.vue'
import UiSegmented from '@/ui/UiSegmented.vue'
import UiToggle from '@/ui/UiToggle.vue'
import { useI18n } from 'vue-i18n'

const { t } = useI18n()

const props = defineProps<{
  nodes: WorkflowNode[]
  edges: Array<{ id: string; source: string; target: string; sourceHandle?: string | null; targetHandle?: string | null }>
  statuses: Record<string, NodeStatus>
  selectedId: string | null
  workflowType: WorkflowType
  /** 允许手动接线（条件分支这类多出口节点必须靠它，默认只读） */
  editable?: boolean
  /** 测试运行进行中：工具条上的「测试运行」按钮显示加载态 */
  running?: boolean
  /** 测试运行时是否弹出真实浏览器窗口（false = 只看上方实时画面） */
  showBrowser?: boolean
}>()

const emit = defineEmits<{
  select: [id: string]
  /** 新增节点：带上画布中心点，由宿主决定怎么落位 */
  addNode: [payload: { type: string; position?: { x: number; y: number } }]
  removeNode: [id: string]
  removeEdge: [id: string]
  /** 结构即将变化（拖拽开始等）：宿主在此时记一次撤销快照 */
  beforeChange: []
  /** 工具条上的「测试运行」：由页面编辑器执行整条流程 */
  testRun: []
  'update:showBrowser': [value: boolean]
  moved: []
  layout: []
  connect: [
    payload: {
      source: string
      sourceHandle: string | null
      target: string
      targetHandle: string | null
    }
  ]
}>()

function onConnect(payload: Connection): void {
  if (!props.editable || !payload.source || !payload.target) return
  if (payload.source === payload.target) return
  emit('connect', {
    source: payload.source,
    sourceHandle: payload.sourceHandle ?? null,
    target: payload.target,
    targetHandle: payload.targetHandle ?? null
  })
}

const nodeTypes = { fp: markRaw(FlowNodeCard) }
const { zoomIn, zoomOut, fitView, screenToFlowCoordinate } = useVueFlow()

/** 当前选中的连线：Del 只删它，避免误删节点 */
const selectedEdgeId = ref<string | null>(null)
/** 选中连线的高亮色（= 浅色主题的 --state-running）；marker 只吃具体色值 */
const SELECTED_EDGE_COLOR = '#3b82f6'

// 用 `ref([]) as Ref<T>` 而不是 `ref<T[]>([])`：Vue 的 UnwrapRef 会在 Vue Flow 的
// Node/Edge 复杂泛型上触发 "Type instantiation is excessively deep"。
const flowNodes = ref([]) as Ref<Node[]>
const flowEdges = ref([]) as Ref<Edge[]>

/* ---------------- 同步图谱 ---------------- */
function syncFlow(): void {
  flowNodes.value = props.nodes.map((node, index) => ({
    id: node.id,
    type: 'fp',
    position: { x: node.position.x, y: node.position.y },
    data: {
      node,
      index,
      status: props.statuses[node.id] ?? 'pending',
      active: node.id === props.selectedId,
      editable: props.editable === true
    }
  }))

  flowEdges.value = props.edges.map((edge) => {
    const selected = edge.id === selectedEdgeId.value
    return {
      id: edge.id,
      source: edge.source,
      target: edge.target,
      sourceHandle: edge.sourceHandle ?? undefined,
      targetHandle: edge.targetHandle ?? undefined,
      type: 'smoothstep',
      animated: (props.statuses[edge.source] as NodeStatus | undefined) === 'running',
      // 箭头跟着变蓝：marker 的 fill 是 SVG 属性，吃不到 CSS 变量，只能给具体色值
      markerEnd: selected
        ? { type: MarkerType.ArrowClosed, color: SELECTED_EDGE_COLOR, width: 20, height: 20 }
        : MarkerType.ArrowClosed,
      /**
       * 选中态走内联 style：边自带的 strokeWidth 也是内联的，CSS 打不过它。
       * 用 --state-running（唯一的蓝）而不是自造的 --accent —— 项目里没有这个变量，
       * 写上去等于把 stroke 置空，线会直接「消失」。
       * 双层 drop-shadow 叠出荧光包裹感：内层贴边、外层晕开。
       */
      selected,
      style: selected
        ? {
            strokeWidth: 3,
            stroke: 'var(--state-running)',
            strokeLinecap: 'round',
            filter:
              'drop-shadow(0 0 3px var(--state-running)) drop-shadow(0 0 9px var(--state-running))'
          }
        : { strokeWidth: 1.5 }
    }
  })
}

/** 只打状态补丁，避免运行中每帧重建节点导致拖拽被打断 */
function patchStatuses(): void {
  for (const node of flowNodes.value) {
    const status = props.statuses[node.id] ?? 'pending'
    if (node.data.status !== status) node.data.status = status
    const active = node.id === props.selectedId
    if (node.data.active !== active) node.data.active = active
  }
  for (const edge of flowEdges.value) {
    const animated = (props.statuses[edge.source] as NodeStatus | undefined) === 'running'
    if (edge.animated !== animated) edge.animated = animated
  }
}

// 边也要进 key：只盯着节点的话，新增/删除连线（以及撤销这类改动）不会重绘画布
const structureKey = computed(() => {
  const nodes = props.nodes.map((node) => `${node.id}:${node.position.x},${node.position.y}`).join('|')
  const edges = props.edges.map((edge) => edge.id).join('|')
  return `${nodes}||${edges}`
})

watch(structureKey, syncFlow, { immediate: true })
watch(() => props.statuses, patchStatuses, { deep: true })
watch(() => props.selectedId, patchStatuses)

defineExpose({ sync: syncFlow })

/* ---------------- 拖拽回写位置 ---------------- */
function onNodeDragStop(payload: { node: Node }): void {
  const target = props.nodes.find((node) => node.id === payload.node.id)
  if (!target) return
  target.position = { x: Math.round(payload.node.position.x), y: Math.round(payload.node.position.y) }
  emit('moved')
}

/* ---------------- 添加节点 ---------------- */
const paletteOpen = ref(false)
const paletteGroup = ref<NodeGroup | 'all'>('all')

const availableSpecs = computed(() =>
  NODE_SPECS.filter((spec) => spec.supportedIn.includes(props.workflowType)).filter(
    (spec) => paletteGroup.value === 'all' || spec.group === paletteGroup.value
  )
)

const groups = computed(() => {
  const set = new Set(NODE_SPECS.filter((s) => s.supportedIn.includes(props.workflowType)).map((s) => s.group))
  return [
    { value: 'all', label: t('editor.flow.filterAll') },
    ...Array.from(set).map((group) => ({ value: group, label: NODE_GROUP_LABEL[group] }))
  ]
})

const canvasEl = ref<HTMLElement | null>(null)
/** 节点卡宽度（FlowNodeCard 的 .flow-node） */
const NODE_WIDTH = 210

function addNode(type: string): void {
  paletteOpen.value = false
  /**
   * 新节点落在画布可见区域中心：用户刚在对话框里选完类型，视线就在画布中间；
   * 落在一长串节点末尾（旧行为）会跑到屏幕外，还要自己拖回来。
   */
  let position: { x: number; y: number } | undefined
  const rect = canvasEl.value?.getBoundingClientRect()
  if (rect) {
    const point = screenToFlowCoordinate({
      x: rect.left + rect.width / 2,
      y: rect.top + rect.height / 2
    })
    // 扣掉半个节点宽和大致高度，让节点中心对准视口中心而不是左上角
    position = { x: Math.round(point.x - NODE_WIDTH / 2), y: Math.round(point.y - 32) }
  }
  emit('addNode', { type, position })
  window.setTimeout(syncFlow, 30)
}

/* ---------------- 连线选中 / 删除 ---------------- */
function onEdgeClick(payload: { edge: Edge }): void {
  if (!props.editable) return
  selectedEdgeId.value = payload.edge.id
  // 选中态写在内联 style 上，必须重建一次边才会变色
  syncFlow()
}

function onPaneClick(): void {
  if (!selectedEdgeId.value) return
  selectedEdgeId.value = null
  syncFlow()
}

function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  return (
    !!el &&
    (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable)
  )
}

/**
 * 最近一次指针按下是否落在画布内。
 *
 * 不把 keydown 绑在画布容器上：Vue Flow 的节点/连线都不是可聚焦元素，点完它们焦点会回到
 * body，容器上的监听收不到按键。改成 window 监听 + 「最近一次点的是画布」这一前置条件，
 * 既能在点完节点/连线后立刻生效，又不会在右侧配置面板里敲字时误删。
 */
const canvasActive = ref(false)

function trackCanvasPointer(event: PointerEvent): void {
  const el = event.target as HTMLElement | null
  canvasActive.value = !!el && !isTypingTarget(el) && !!el.closest('.vue-flow')
}

/**
 * Del 的作用对象按「由细到粗」判定：
 * 1. 选中了连线 → 删连线（最贴近选中意图，误删代价也最小）；
 * 2. 否则删当前选中节点（只读画布不允许）。
 */
function onCanvasKeyDown(event: KeyboardEvent): void {
  if (!canvasActive.value) return
  if (isTypingTarget(event.target)) return
  if (event.key !== 'Delete' && event.key !== 'Backspace') return

  if (selectedEdgeId.value) {
    event.preventDefault()
    emit('removeEdge', selectedEdgeId.value)
    selectedEdgeId.value = null
    return
  }

  if (!props.editable || !props.selectedId) return
  if (!props.nodes.some((node) => node.id === props.selectedId)) return
  event.preventDefault()
  emit('removeNode', props.selectedId)
}

onMounted(() => window.addEventListener('keydown', onCanvasKeyDown))
onBeforeUnmount(() => window.removeEventListener('keydown', onCanvasKeyDown))

function autoLayout(): void {
  emit('layout')
  window.setTimeout(() => {
    syncFlow()
    window.setTimeout(() => fitView({ padding: 0.2 }), 40)
  }, 30)
}
</script>

<template>
  <section class="flow-panel">
    <header class="head hairline-b">
      <span class="section-label">{{ t('editor.flow.title') }}</span>
      <span class="mono count">{{ t('editor.flow.nodeCount', { count: nodes.length }) }}</span>
      <span class="spacer" />
      <!-- 有头运行：开着它测试运行会弹真实浏览器窗口，关掉则只看上方实时投屏 -->
      <div class="run-window" :title="t('editor.flow.showBrowserHint')">
        <UiToggle
          :model-value="showBrowser === true"
          :label="t('editor.flow.showBrowser')"
          @update:model-value="emit('update:showBrowser', $event)"
        />
        <span>{{ t('editor.flow.showBrowser') }}</span>
      </div>
      <UiButton variant="secondary" size="x-sm" icon="plus" @click="paletteOpen = true">
        {{ t('editor.flow.addNode') }}
      </UiButton>
      <UiButton
        variant="primary"
        size="x-sm"
        icon="play"
        :loading="running"
        :disabled="!nodes.length"
        @click="emit('testRun')"
      >
        {{ t('editor.common.testRun') }}
      </UiButton>
      <UiIconButton icon="list" size="sm" :title="t('editor.flow.autoLayout')" @click="autoLayout" />
      <UiIconButton icon="search-minus" size="sm" :title="t('project.canvas.zoomOut')" @click="zoomOut()" />
      <UiIconButton icon="search-plus" size="sm" :title="t('project.canvas.zoomIn')" @click="zoomIn()" />
      <UiIconButton icon="expand" size="sm" :title="t('project.canvas.fitView')" @click="fitView({ padding: 0.2 })" />
    </header>

    <div ref="canvasEl" class="canvas dot-grid" @pointerdown.capture="trackCanvasPointer">
      <VueFlow
        v-if="nodes.length"
        :nodes="flowNodes"
        :edges="flowEdges"
        :node-types="nodeTypes"
        :min-zoom="0.3"
        :max-zoom="1.8"
        :default-viewport="{ x: 40, y: 24, zoom: 0.9 }"
        :nodes-draggable="true"
        :nodes-connectable="editable === true"
        :elements-selectable="editable === true"
        :delete-key-code="null"
        fit-view-on-init
        @node-click="(payload) => emit('select', payload.node.id)"
        @node-drag-start="emit('beforeChange')"
        @node-drag-stop="onNodeDragStop"
        @edge-click="onEdgeClick"
        @pane-click="onPaneClick"
        @connect="onConnect"
      />
      <UiEmpty
        v-else
        compact
        icon="th-large"
        :title="t('editor.flow.emptyTitle')"
        :description="t('editor.flow.emptyDesc')"
      >
        <UiButton variant="primary" size="sm" icon="plus" @click="paletteOpen = true">
          {{ t('editor.flow.addNode') }}
        </UiButton>
      </UiEmpty>
    </div>

    <UiDialog
      :open="paletteOpen"
      :title="t('editor.flow.addNode')"
      :description="t('editor.flow.paletteDesc')"
      :width="560"
      @close="paletteOpen = false"
    >
      <div class="palette">
        <UiSegmented v-model="paletteGroup" size="sm" :items="groups" />
        <div class="spec-grid">
          <button
            v-for="spec in availableSpecs"
            :key="spec.type"
            class="spec"
            @click="addNode(spec.type)"
          >
            <span :class="spec.icon" class="spec-icon" />
            <span class="spec-name">{{ spec.label }}</span>
            <span class="spec-desc">{{ spec.description }}</span>
            <span class="spec-type mono">{{ spec.type }}</span>
          </button>
        </div>
      </div>
    </UiDialog>
  </section>
</template>

<style scoped>
.flow-panel {
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
  background: var(--surface-sunken);
}

.head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
  height: 34px;
  padding: 0 10px;
  background: var(--surface-panel);
}

.spacer {
  flex: 1;
}

.count {
  font-size: 11px;
  color: var(--text-tertiary);
}

.run-window {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  color: var(--text-secondary);
  white-space: nowrap;
  user-select: none;
}

.canvas {
  position: relative;
  flex: 1;
  min-height: 0;
  background-color: var(--surface-sunken);
}

/* 连线可点：默认那条命中路径太细，悬停给个手型 + 加粗命中区，才好「点中再按 Del」 */
.canvas :deep(.vue-flow__edge) {
  cursor: pointer;
}

.canvas :deep(.vue-flow__edge-interaction) {
  stroke-width: 18;
  stroke: transparent;
}

.canvas :deep(.vue-flow__edge:hover .vue-flow__edge-path) {
  stroke: var(--state-running);
  stroke-width: 2.5;
}

.palette {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.spec-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(160px, 1fr));
  gap: 8px;
}

.spec {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 3px;
  padding: 10px;
  border: 1px solid var(--border-default);
  border-radius: var(--r-card);
  background: var(--surface-panel);
  font-family: inherit;
  text-align: left;
  cursor: pointer;
  transition: border-color var(--t-fast) var(--ease), background var(--t-fast) var(--ease);
}

.spec:hover {
  border-color: var(--text-tertiary);
  background: var(--surface-chip);
}

.spec-icon {
  font-size: 15px;
  color: var(--text-secondary);
}

.spec-name {
  font-size: 12px;
  font-weight: 700;
  color: var(--text-primary);
}

.spec-desc {
  font-size: 11px;
  line-height: 1.5;
  color: var(--text-tertiary);
}

.spec-type {
  font-size: 11px;
  color: var(--text-tertiary);
}
</style>
