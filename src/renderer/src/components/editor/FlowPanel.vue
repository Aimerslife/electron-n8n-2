<script setup lang="ts">
/**
 * 自动化流程图（Vue Flow）。
 * 默认垂直串联，节点位置由用户拖拽决定并落库；运行时按节点状态实时着色。
 */
import { provide, type Ref } from 'vue'
import { MarkerType, VueFlow, useVueFlow, type Connection, type Edge, type Node } from '@vue-flow/core'
import type { NodeStatus, WorkflowNode, WorkflowType } from '@shared/types'
import { allNodeSpecs, NODE_GROUP_LABEL, type NodeGroup } from '@shared/node-spec'
import CustomNodeManagerDialog from './CustomNodeManagerDialog.vue'
import FlowNodeCard from './FlowNodeCard.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiIcon from '@/ui/UiIcon.vue'
import UiButton from '@/ui/UiButton.vue'
import UiDialog from '@/ui/UiDialog.vue'
import UiEmpty from '@/ui/UiEmpty.vue'
import UiKbd from '@/ui/UiKbd.vue'
import UiSegmented from '@/ui/UiSegmented.vue'
import { deepClone } from '@/lib/clone'
import { useI18n } from 'vue-i18n'

const { t } = useI18n()

const props = defineProps<{
  nodes: WorkflowNode[]
  edges: Array<{ id: string; source: string; target: string; sourceHandle?: string | null; targetHandle?: string | null }>
  statuses: Record<string, NodeStatus>
  /** 本次运行实际命中的出口：未执行节点为 null，出口保持灰色 */
  branches?: Record<string, string | null>
  selectedId: string | null
  workflowType: WorkflowType
  /** 允许手动接线（条件分支这类多出口节点必须靠它，默认只读） */
  editable?: boolean
}>()

const emit = defineEmits<{
  select: [id: string]
  /** 新增节点：带上画布中心点，由宿主决定怎么落位 */
  addNode: [payload: { type: string; position?: { x: number; y: number } }]
  removeNode: [id: string]
  removeEdge: [id: string]
  /** 结构即将变化（拖拽开始等）：宿主在此时记一次撤销快照 */
  beforeChange: []
  moved: []
  layout: []
  /** 已把选中节点放进剪贴板（参数为节点名，供宿主提示） */
  copied: [name: string]
  /**
   * 请求粘贴。宿主负责生成新 id 与落位：
   * round 是本次复制后的第几次粘贴，宿主用它递增偏移，避免连续粘贴叠成一坨。
   */
  pasteNode: [source: WorkflowNode, round: number]
  connect: [
    payload: {
      source: string
      sourceHandle: string | null
      target: string
      targetHandle: string | null
    }
  ]
  /** 打开循环节点的内部子图（flow.loop 的 body 不铺在顶层画布上） */
  openLoop: [id: string]
}>()

/**
 * 节点卡在 Vue Flow 的自定义节点里，拿不到宿主的 emits，
 * 用 provide/inject 把「打开循环体」这一条命令透下去。
 */
provide('fp:open-loop', (id: string) => emit('openLoop', id))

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
      branch: props.branches?.[node.id] ?? null,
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
    const branch = props.branches?.[node.id] ?? null
    if (node.data.branch !== branch) node.data.branch = branch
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
/** 宿主的 nodeStatuses 是 computed 每次生成的新 map（引用替换），浅 watch 足够 */
watch(() => props.statuses, patchStatuses)
watch(() => props.branches, patchStatuses)
watch(() => props.selectedId, patchStatuses)

/** fit：宿主（循环体面板）在节点测量完成后再框一次视口，避免只露出半截 */
defineExpose({ sync: syncFlow, fit: () => fitView({ padding: 0.2 }) })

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
/** 自定义节点管理对话框（P2 开放） */
const nodeManagerOpen = ref(false)

const availableSpecs = computed(() =>
  allNodeSpecs().filter((spec) => spec.supportedIn.includes(props.workflowType)).filter(
    (spec) => paletteGroup.value === 'all' || spec.group === paletteGroup.value
  )
)

const groups = computed(() => {
  const set = new Set(allNodeSpecs().filter((s) => s.supportedIn.includes(props.workflowType)).map((s) => s.group))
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
 * 最近一次指针按下是否落在本画布内。
 *
 * 不把 keydown 绑在画布容器上：Vue Flow 的节点/连线都不是可聚焦元素，点完它们焦点会回到
 * body，容器上的监听收不到按键。改成 window 监听 + 「最近一次点的是画布」这一前置条件，
 * 既能在点完节点/连线后立刻生效，又不会在右侧配置面板里敲字时误删。
 *
 * 用 `contains` 而不是 `closest('.vue-flow')`：页面里可能同时存在多个 Vue Flow 实例，
 * 点在别的画布上不能让这里也变成「已激活」，否则 Del / Ctrl+V 会在看不见的地方生效。
 */
const canvasActive = ref(false)

function trackCanvasPointer(event: PointerEvent): void {
  const el = event.target as HTMLElement | null
  canvasActive.value = !!el && !isTypingTarget(el) && !!canvasEl.value?.contains(el)
}

/* ---------------- 复制 / 粘贴 ---------------- */
/**
 * 节点剪贴板放模块级而不是组件内：面板收起、画布重新挂载后仍能继续粘贴，
 * 也允许把节点复制到另一个工作流的画布上。
 */
let nodeClipboard: WorkflowNode | null = null
/** 同一份复制内容连续粘贴的次数，交给宿主算递增偏移 */
let pasteRound = 0

/** 复制当前选中节点（含完整配置）；返回是否真的复制了 */
function copySelected(): boolean {
  const source = props.nodes.find((node) => node.id === props.selectedId)
  if (!source) return false
  nodeClipboard = deepClone(source)
  pasteRound = 0
  emit('copied', source.name)
  return true
}

/** 粘贴：只交出快照，新 id 与落位由宿主决定 */
function pasteClipboard(): boolean {
  if (!nodeClipboard) return false
  pasteRound += 1
  emit('pasteNode', deepClone(nodeClipboard), pasteRound)
  return true
}

/**
 * 画布快捷键。
 *
 * 顺序按「组合键优先」：Ctrl/Cmd+C / V 只在最近交互过本画布时接管，
 * 别处（地址栏、日志、源码面板）的复制粘贴不能被画布抢走。
 */
function onCanvasKeyDown(event: KeyboardEvent): void {
  if (!canvasActive.value) return
  if (isTypingTarget(event.target)) return

  if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
    const key = event.key.toLowerCase()
    if (key === 'c' && copySelected()) {
      event.preventDefault()
      return
    }
    if (key === 'v' && pasteClipboard()) {
      event.preventDefault()
      return
    }
  }

  if (event.key !== 'Delete' && event.key !== 'Backspace') return

  /**
   * Del 的作用对象按「由细到粗」判定：
   * 1. 选中了连线 → 删连线（最贴近选中意图，误删代价也最小）；
   * 2. 否则删当前选中节点（只读画布不允许）。
   */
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

onMounted(() => {
  window.addEventListener('keydown', onCanvasKeyDown)
  // pointerdown 挂 window：点在本画布外任意处都立刻解除激活，避免在浏览器画布上误删/误粘
  window.addEventListener('pointerdown', trackCanvasPointer, true)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onCanvasKeyDown)
  window.removeEventListener('pointerdown', trackCanvasPointer, true)
})

function autoLayout(): void {
  emit('layout')
  window.setTimeout(() => {
    syncFlow()
    window.setTimeout(() => fitView({ padding: 0.2 }), 40)
  }, 30)
}

/* ---------------- 快捷键提示 ---------------- */
/** 修饰键跟随平台：macOS 上写 ⌘ 才不会被误读成要按 Ctrl */
const modKey = navigator.userAgent.includes('Mac') ? '⌘' : 'Ctrl'
const shortcutHints = computed(() => [
  { keys: `${modKey}+C`, label: t('editor.flow.shortcutCopy') },
  { keys: `${modKey}+V`, label: t('editor.flow.shortcutPaste') },
  { keys: 'Del', label: t('editor.flow.shortcutDelete') },
  { keys: `${modKey}+Z`, label: t('editor.flow.shortcutUndo') }
])
</script>

<template>
  <section class="flex h-full min-h-0 flex-col bg-[var(--surface-sunken)]">
    <header
      class="flex h-[34px] flex-none items-center gap-[8px] overflow-hidden whitespace-nowrap border-b border-hairline bg-surface px-[var(--pad-panel-sm)]">
      <span class="section-label flex-none">{{ t('editor.flow.title') }}</span>
      <span class="flex-none font-[var(--font-mono)] text-[11px] text-3">
        {{ t('editor.flow.nodeCount', { count: nodes.length }) }}
      </span>
      <!-- 快捷键标识：只读画布没有编辑动作，就不列这些键；画布变窄时先让这段被裁掉 -->
      <div v-if="editable" class="shortcuts min-w-0 overflow-hidden">
        <UiKbd v-for="hint in shortcutHints" :key="hint.keys" :title="hint.label">{{ hint.keys }}</UiKbd>
      </div>
      <span class="flex-1" />
      <div class="flex flex-none items-center gap-[4px]">
        <UiButton variant="secondary" size="x-sm" icon="plus" @click="paletteOpen = true">
          {{ t('editor.flow.addNode') }}
        </UiButton>
        <UiIconButton icon="list" size="sm" :title="t('editor.flow.autoLayout')" @click="autoLayout" />
        <UiIconButton icon="search-minus" size="sm" :title="t('project.canvas.zoomOut')" @click="zoomOut()" />
        <UiIconButton icon="search-plus" size="sm" :title="t('project.canvas.zoomIn')" @click="zoomIn()" />
        <UiIconButton icon="expand" size="sm" :title="t('project.canvas.fitView')" @click="fitView({ padding: 0.2 })" />
      </div>
    </header>

    <div
      ref="canvasEl"
      class="dot-grid relative flex-1 min-h-0 bg-[var(--surface-sunken)] [&_.vue-flow__edge]:cursor-pointer [&_.vue-flow__edge-interaction]:[stroke-width:18px] [&_.vue-flow__edge-interaction]:[stroke:transparent] [&_.vue-flow__edge:hover_.vue-flow__edge-path]:[stroke:var(--state-running)] [&_.vue-flow__edge:hover_.vue-flow__edge-path]:[stroke-width:2.5px]"
    >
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
      <div class="flex flex-col gap-[var(--pad-panel-md)]">
        <div class="flex flex-wrap items-center gap-[8px]">
          <UiSegmented v-model="paletteGroup" size="sm" :items="groups" class="shrink-0" />
          <UiButton
            variant="bare"
            size="sm"
            icon="th-large"
            class="ml-auto inline-flex shrink-0 items-center gap-[4px] whitespace-nowrap text-[11px] font-500 text-[var(--text-secondary)] transition-colors duration-[var(--t-fast)] hover:text-[var(--text-primary)]"
            @click="nodeManagerOpen = true"
          >
            {{ t('customNode.manage') }}
          </UiButton>
        </div>
        <div class="grid grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-[8px]">
          <UiButton
            v-for="spec in availableSpecs"
            :key="spec.type"
            variant="bare"
            class="flex cursor-pointer flex-col items-start gap-[3px] border border-hairline rounded-[var(--r-card)] bg-surface p-[var(--pad-panel-sm)] text-left transition-colors duration-[var(--t-fast)] hover:border-[var(--text-tertiary)] hover:bg-subtle"
            @click="addNode(spec.type)"
          >
            <UiIcon :name="spec.icon" class="text-[15px] text-2" />
            <span class="text-[12px] font-600 text-1">{{ spec.label }}</span>
            <span class="text-[11px] leading-[1.5] text-3">{{ spec.description }}</span>
            <span class="font-[var(--font-mono)] text-[11px] text-3">{{ spec.type }}</span>
          </UiButton>
        </div>
      </div>
    </UiDialog>

    <!-- P2 自定义节点管理：palette 内联入口，保存后立即同步 spec 注册表 -->
    <CustomNodeManagerDialog :open="nodeManagerOpen" @close="nodeManagerOpen = false" />
  </section>
</template>

<style scoped>
/* 快捷键标识：键帽样式在 UiKbd 里，这里只负责排布 */
.shortcuts {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-left: 2px;
}

/* 底部画布很窄时优先保证缩放/布局按钮可点，键帽提示直接隐藏 */
@media (max-width: 900px) {
  .shortcuts {
    display: none;
  }
}
</style>




