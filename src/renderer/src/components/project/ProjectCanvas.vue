<script setup lang="ts">
/**
 * 编排画布（Vue Flow）：把工作流拖进来、连线、拆卸，并按运行状态实时着色。
 *
 * 三条设计约定：
 *  1. 画布**不自己改数据**：节点位置、连线增删一律回写 Pinia（`useProjectStore`），
 *     Vue Flow 只负责渲染与手势。这样「画布看到的」与「落库的」永远是同一份。
 *  2. 连线合法性用 `@shared/port` 判定 —— 与主进程校验、发布前校验同一套规则。
 *  3. 端口类型不匹配时**给出原因**（拖到不兼容端口时画布底部即时提示），而不是默默拒绝。
 */
import { computed, markRaw, onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  MarkerType,
  VueFlow,
  useVueFlow,
  type Connection,
  type Edge,
  type Node
} from '@vue-flow/core'
import type { NodeStatus, ProjectCanvasNode } from '@shared/types'
import { checkConnection } from '@shared/port'
import { useProjectStore, type ProjectNodeState } from '@/stores/project'
import UiIcon from '@/ui/UiIcon.vue'
import ProjectNodeCard from './ProjectNodeCard.vue'
import ProjectEdge from './ProjectEdge.vue'
import UiEmpty from '@/ui/UiEmpty.vue'
import UiIconButton from '@/ui/UiIconButton.vue'

const props = defineProps<{
  states: Record<string, ProjectNodeState>
  statuses: Record<string, NodeStatus>
  errors: Record<string, string | null>
  selectedKey: string | null
  /** 已钉住输出的节点 key 列表（方案 A「节点钉住输出」），节点卡据此显示钉住标记 */
  pinnedKeys?: string[]
  /** 条件节点实际走出的出口（null = 尚无运行数据），节点卡据此给「是/否」与出口锚点着色 */
  branches?: Record<string, 'true' | 'false' | null>
}>()

const emit = defineEmits<{
  select: [key: string]
  remove: [key: string]
  undo: []
  copy: []
  paste: []
}>()

const store = useProjectStore()
const { t } = useI18n()
const nodeTypes = { prj: markRaw(ProjectNodeCard) }
const edgeTypes = { prj: markRaw(ProjectEdge) }
const { screenToFlowCoordinate, zoomIn, zoomOut, fitView } = useVueFlow()

/** 画布视口容器：计算「当前视口中心」用 */
const paneEl = ref<HTMLElement | null>(null)

// 用 `ref([]) as Ref<T>` 而不是 `ref<T[]>([])`：Vue 的 UnwrapRef 会在 Vue Flow 的
// 复杂泛型上触发 "Type instantiation is excessively deep"。
const flowNodes = ref([]) as Ref<Node[]>
const flowEdges = ref([]) as Ref<Edge[]>

/* ---------------- 同步图谱 ---------------- */

function edgeStroke(source: string, target: string): string {
  const targetStatus = props.statuses[target]
  const sourceStatus = props.statuses[source]
  // 指向失败节点的边标红：让「数据流停在哪」一眼可见
  if (targetStatus === 'failed') return 'var(--state-danger)'
  if (targetStatus === 'skipped') return 'var(--border-default)'
  if (sourceStatus === 'running') return 'var(--state-running)'
  if (sourceStatus === 'success') return 'var(--state-success)'
  return 'var(--text-tertiary)'
}

/** 钉住集合：节点卡显示钉住标记用 */
const pinnedSet = computed(() => new Set(props.pinnedKeys ?? []))

function syncFlow(): void {
  flowNodes.value = store.canvas.nodes.map((node, index) => ({
    id: node.nodeKey,
    type: 'prj',
    position: { x: node.position.x, y: node.position.y },
    data: {
      state: props.states[node.nodeKey] ?? fallbackState(node),
      index,
      status: props.statuses[node.nodeKey] ?? 'pending',
      error: props.errors[node.nodeKey] ?? null,
      active: node.nodeKey === props.selectedKey,
      pinned: pinnedSet.value.has(node.nodeKey),
      branch: props.branches?.[node.nodeKey] ?? null
    }
  }))

  flowEdges.value = store.canvas.edges.map((edge) => ({
    id: edge.id,
    type: 'prj',
    source: edge.source,
    sourceHandle: edge.sourceHandle ?? undefined,
    target: edge.target,
    targetHandle: edge.targetHandle ?? undefined,
    animated: props.statuses[edge.source] === 'running',
    markerEnd: MarkerType.ArrowClosed,
    style: { strokeWidth: 1.5, stroke: edgeStroke(edge.source, edge.target) }
  }))
}

/** 工作流 / 子项目详情还没加载完时的占位，避免节点卡整块空掉 */
function fallbackState(node: ProjectCanvasNode): ProjectNodeState {
  return {
    nodeKey: node.nodeKey,
    kind: node.kind,
    workflowId: node.workflowId,
    projectId: node.projectId,
    workflow: null,
    name: t('project.canvas.loading'),
    type: null,
    ports: { inputs: [{ key: 'input', label: t('project.canvas.inputPort'), dataType: 'any' }], outputs: [] },
    control: null
  }
}

/** 只打状态补丁，避免运行中每帧重建节点导致拖拽被打断 */
function patchStatuses(): void {
  for (const node of flowNodes.value) {
    const status = props.statuses[node.id] ?? 'pending'
    if (node.data.status !== status) node.data.status = status
    const error = props.errors[node.id] ?? null
    if (node.data.error !== error) node.data.error = error
  }
  for (const edge of flowEdges.value) {
    edge.style = {
      strokeWidth: 1.5,
      stroke: edgeStroke(edge.source, edge.target)
    }
    edge.animated = props.statuses[edge.source] === 'running'
  }
}

function patchSelection(): void {
  for (const node of flowNodes.value) {
    const active = node.id === props.selectedKey
    if (node.data.active !== active) node.data.active = active
  }
}

/** 钉住标记变化时轻量补丁（与 patchSelection 同一模式，不重建节点） */
function patchPinned(): void {
  for (const node of flowNodes.value) {
    const pinned = pinnedSet.value.has(node.id)
    if (node.data.pinned !== pinned) node.data.pinned = pinned
  }
}

/** 条件节点分支着色变化时轻量补丁（与 patchPinned 同一模式，不重建节点） */
function patchBranches(): void {
  for (const node of flowNodes.value) {
    const branch = props.branches?.[node.id] ?? null
    if (node.data.branch !== branch) node.data.branch = branch
  }
}

/**
 * 引用解析（resolveNodes）完成后补节点卡数据。
 *
 * 只靠 structureKey 重建有一个盲区：空画布加入首个节点时 VueFlow 随 v-if 刚挂载，
 * 随后 states 从「加载中」占位换成解析结果（structureKey 虽已变化），
 * 但首挂载窗口内外部数组的同 id 节点 data 不会被采纳——节点卡永远停在
 * 「加载中…」，循环节点的「编辑循环体」按钮（依赖 state.control）不会出现。
 * 这里按引用补齐 data.state，与 patchStatuses 同一套轻量模式。
 */
function patchStates(): void {
  for (const node of flowNodes.value) {
    const state = props.states[node.id]
    if (state && node.data.state !== state) node.data.state = state
  }
}

/**
 * 结构指纹：节点位置 / 引用 / 端口 / 连线任一变化都要重建。
 * 端口必须进指纹 —— 否则在编辑器里给请求流加了输出映射，画布上的端口不会刷新。
 */
const structureKey = computed(() =>
  [
    store.canvas.nodes
      .map((node) => {
        const state = props.states[node.nodeKey]
        const ports = (state?.ports.outputs ?? []).map((port) => port.key).join('+')
        // 端口与工作流名都要进指纹：改了输出映射或改了工作流名，画布上的节点卡必须跟着变
        return `${node.nodeKey}:${node.position.x},${node.position.y}:${node.workflowId}:${
          state?.name ?? ''
        }:${ports}`
      })
      .join('|'),
    store.canvas.edges
      .map((edge) => `${edge.id}:${edge.source}.${edge.sourceHandle ?? ''}>${edge.target}.${edge.targetHandle ?? ''}`)
      .join('|')
  ].join('#')
)

watch(structureKey, syncFlow, { immediate: true })
watch(() => props.states, patchStates)
/**
 * statuses / errors / branches 的宿主全是 computed 每次生成的新 Record（引用替换），
 * 浅 watch 即可捕捉；deep: true 会额外深度遍历追踪整个 map，纯属浪费。
 * （若未来宿主改为原地 mutate 同一对象，这里才需要恢复 deep。）
 */
watch(() => [props.statuses, props.errors], patchStatuses)
watch(() => props.selectedKey, patchSelection)
watch(pinnedSet, patchPinned)
watch(() => props.branches, patchBranches)

/**
 * 当前视口中心的画布坐标：点击添加的新节点落在这里（跟随平移/缩放，
 * 而不是固定 80,80 斜排——用户添加时视线在画布中央）。
 */
function centerPosition(): { x: number; y: number } {
  const rect = paneEl.value?.getBoundingClientRect()
  const point = rect
    ? screenToFlowCoordinate({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 })
    : { x: 240, y: 160 }
  return { x: Math.round(point.x), y: Math.round(point.y) }
}

defineExpose({ sync: syncFlow, centerPosition })

/* ---------------- 连线 ---------------- */

/** 悬停到不兼容端口时的拒绝原因（拖拽过程中实时给出，而不是静默失败） */
const rejection = ref<string | null>(null)

function isValidConnection(connection: Connection): boolean {
  /**
   * 这里**刻意不做「重复连线」判断**（传空边集进去）。
   *
   * 原因：Vue Flow 还会用这个回调校验「已经存在的边」——若把重复判定放进来，
   * 每次同步既有连线都会被判成非法的重复边而被整批丢弃（实测症状：连线成功后
   * 画布上所有连线瞬间消失，且不再恢复）。重复判定留在 onConnect 里做，语义不变。
   */
  const check = checkConnection(connection, [], store.outPort, store.inPort)
  const reason = check.ok ? null : check.reason
  if (rejection.value !== reason) rejection.value = reason
  return check.ok
}

function onConnect(connection: Connection): void {
  const check = checkConnection(connection, store.canvas.edges, store.outPort, store.inPort)
  if (!check.ok) {
    rejection.value = check.reason
    return
  }
  rejection.value = null
  store.connect(connection)
}

function clearRejection(): void {
  rejection.value = null
}

function onNodeDragStop(payload: { node: Node }): void {
  store.moveNode(payload.node.id, {
    x: Math.round(payload.node.position.x),
    y: Math.round(payload.node.position.y)
  })
}

/* ---------------- 键盘删除 ---------------- */

/**
 * 最近一次指针按下是否落在画布内。
 *
 * 不把 keydown 绑在画布容器上：Vue Flow 的节点/连线都不是可聚焦元素，点完它们焦点会回到
 * body，容器上的监听收不到按键。改成 window 监听 + 「最近一次点的是画布」这一前置条件，
 * 既能在点完节点后立刻生效，又不会在右侧检查器里敲字时误删。
 */
const canvasActive = ref(false)

function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  return (
    !!el &&
    (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable)
  )
}

function trackCanvasPointer(event: PointerEvent): void {
  const el = event.target as HTMLElement | null
  canvasActive.value = !!el && !isTypingTarget(el) && !!el.closest('.vue-flow')
}

/** Del / Backspace 删除当前选中的节点块（连带它的连线，由 store.removeNode 处理）；
 *  Ctrl+Z / Ctrl+C / Ctrl+V 转发给父页面处理（撤销栈与节点剪贴板在编排层） */
function onWindowKeyDown(event: KeyboardEvent): void {
  if (!canvasActive.value) return
  if (isTypingTarget(event.target)) return
  if (event.ctrlKey || event.metaKey) {
    const key = event.key.toLowerCase()
    if (key === 'z') {
      event.preventDefault()
      emit('undo')
      return
    }
    if (key === 'c') {
      event.preventDefault()
      emit('copy')
      return
    }
    if (key === 'v') {
      event.preventDefault()
      emit('paste')
      return
    }
  }
  if (event.key !== 'Delete' && event.key !== 'Backspace') return
  const key = props.selectedKey
  if (!key || !store.canvas.nodes.some((node) => node.nodeKey === key)) return
  event.preventDefault()
  emit('remove', key)
}

onMounted(() => window.addEventListener('keydown', onWindowKeyDown))
onBeforeUnmount(() => window.removeEventListener('keydown', onWindowKeyDown))

/* ---------------- 拖入工作流 ---------------- */

function onDragOver(event: DragEvent): void {
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
}

function onDrop(event: DragEvent): void {
  event.preventDefault()
  const point = screenToFlowCoordinate({ x: event.clientX, y: event.clientY })
  const position = { x: Math.round(point.x), y: Math.round(point.y) }

  // 画布接受两种料：工作流、子项目（M6 P1）。同一落点只处理第一个命中的类型。
  const projectId = event.dataTransfer?.getData('application/flowpilot-project')
  if (projectId) {
    const nodeKey = store.addProjectNode(projectId, position)
    if (nodeKey) emit('select', nodeKey)
    return
  }

  const workflowId = event.dataTransfer?.getData('application/flowpilot-workflow')
  if (!workflowId) return
  const nodeKey = store.addNode(workflowId, position)
  if (nodeKey) emit('select', nodeKey)
}

/* ---------------- 自动排列（按拓扑分层，从左到右） ---------------- */

function autoLayout(): void {
  const nodes = store.canvas.nodes
  if (!nodes.length) return
  const edges = store.canvas.edges

  const layer = new Map<string, number>()
  const indegree = new Map<string, number>()
  nodes.forEach((node) => {
    layer.set(node.nodeKey, 0)
    indegree.set(node.nodeKey, 0)
  })
  edges.forEach((edge) => {
    if (indegree.has(edge.target)) indegree.set(edge.target, (indegree.get(edge.target) ?? 0) + 1)
  })

  const queue = nodes.filter((node) => (indegree.get(node.nodeKey) ?? 0) === 0).map((n) => n.nodeKey)
  while (queue.length) {
    const key = queue.shift()!
    for (const edge of edges.filter((item) => item.source === key)) {
      if (!indegree.has(edge.target)) continue
      layer.set(edge.target, Math.max(layer.get(edge.target) ?? 0, (layer.get(key) ?? 0) + 1))
      const left = (indegree.get(edge.target) ?? 0) - 1
      indegree.set(edge.target, left)
      if (left === 0) queue.push(edge.target)
    }
  }

  const rowOf = new Map<number, number>()
  nodes.forEach((node) => {
    const depth = layer.get(node.nodeKey) ?? 0
    const row = rowOf.get(depth) ?? 0
    rowOf.set(depth, row + 1)
    store.moveNode(node.nodeKey, { x: 48 + depth * 296, y: 40 + row * 208 })
  })

  window.setTimeout(() => fitView({ padding: 0.2 }), 80)
}
</script>

<template>
  <section
    class="flex flex-1 min-w-0 min-h-0 flex-col"
    @pointerdown.capture="trackCanvasPointer"
    @dragover="onDragOver"
    @drop="onDrop"
  >
    <header class="flex h-[34px] flex-none items-center gap-[var(--pad-panel-sm)] border-b border-hairline bg-surface px-[var(--pad-panel-sm)]">
      <span class="section-label">{{ t('project.canvas.title') }}</span>
      <span class="font-[var(--font-mono)] text-[11px] text-3">
        {{ t('project.canvas.count', { nodes: store.canvas.nodes.length, edges: store.canvas.edges.length }) }}
      </span>
      <span class="flex-1" />
      <span
        v-if="rejection"
        class="inline-flex max-w-[460px] items-center gap-[5px] overflow-hidden text-ellipsis whitespace-nowrap rounded-full bg-[var(--state-warning-tint)] px-[8px] py-[2px] text-[11px] text-[var(--state-warning-text)]"
      >
        <UiIcon name="exclamation-triangle" />
        {{ rejection }}
      </span>
      <span v-else-if="!store.canvas.nodes.length" class="text-[11px] text-3">{{ t('project.canvas.dragHint') }}</span>
      <UiIconButton icon="list" size="sm" :title="t('project.canvas.autoLayout')" @click="autoLayout" />
      <UiIconButton icon="search-minus" size="sm" :title="t('project.canvas.zoomOut')" @click="zoomOut()" />
      <UiIconButton icon="search-plus" size="sm" :title="t('project.canvas.zoomIn')" @click="zoomIn()" />
      <UiIconButton icon="expand" size="sm" :title="t('project.canvas.fitView')" @click="fitView({ padding: 0.2 })" />
    </header>

    <div ref="paneEl" class="dot-grid relative flex-1 min-h-0 bg-[var(--surface-sunken)] [&_.vue-flow__edge-labels]:z-[1]">
      <VueFlow
        v-if="store.canvas.nodes.length"
        :nodes="flowNodes"
        :edges="flowEdges"
        :node-types="nodeTypes"
        :edge-types="edgeTypes"
        :min-zoom="0.25"
        :max-zoom="1.8"
        :default-viewport="{ x: 32, y: 24, zoom: 0.9 }"
        :nodes-draggable="true"
        :nodes-connectable="true"
        :elements-selectable="false"
        :delete-key-code="null"
        :is-valid-connection="isValidConnection"
        only-render-visible-elements
        fit-view-on-init
        @connect="onConnect"
        @connect-start="clearRejection"
        @node-click="(payload) => emit('select', payload.node.id)"
        @node-drag-stop="onNodeDragStop"
      />

      <UiEmpty
        v-else
        compact
        icon="th-large"
        :title="t('project.canvas.emptyTitle')"
        :description="t('project.canvas.emptyDesc')"
      />
    </div>
  </section>
</template>
