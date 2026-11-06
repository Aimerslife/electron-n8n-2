<script setup lang="ts">
/**
 * 循环体编辑器：循环节点的「内部子画布」。
 *
 * 打开方式：编排画布上循环节点卡的铅笔按钮（或检查器入口）。
 * 布局三段：
 *  - 顶栏：返回 + 面包屑 + 「执行到循环节点」（跑完上游，右侧数据面板就有料了）
 *  - 左列：工作流库（与外层同一个 ProjectPalette，点击/拖入都落到循环体）
 *  - 中间：循环体子画布（Vue Flow + 节点卡，连线规则与外层完全一致）
 *  - 右栏：上游数据预览 —— 上游喂给循环节点的完整输出 + 迭代项求值结果，
 *    这就是「内部编辑时看到上游的数据」：改表达式之前先看清数据长什么样。
 *
 * 循环体内每个节点对每一项数据执行一遍；某项失败时按「继续执行」开关决定跳过或中断。
 */
import { computed, inject, markRaw, provide, ref, watch, type Ref } from 'vue'
import { useRouter } from 'vue-router'
import { MarkerType, VueFlow, useVueFlow, type Connection, type Edge, type Node } from '@vue-flow/core'
import { useI18n } from 'vue-i18n'
import type { NodeStatus, ProjectCanvasNode, WorkflowType } from '@shared/types'
import { checkConnection } from '@shared/port'
import { useProjectStore, type ProjectNodeState } from '@/stores/project'
import { api } from '@/lib/api'
import { useWorkflowStore } from '@/stores/workflow'
import { nodeRunKey, type StepRunState } from '@/lib/project-run'
import { compactJsonForDisplay } from '@/lib/preview'
import UiBadge from '@/ui/UiBadge.vue'
import UiButton from '@/ui/UiButton.vue'
import UiDialog from '@/ui/UiDialog.vue'
import UiField from '@/ui/UiField.vue'
import UiIcon from '@/ui/UiIcon.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiInput from '@/ui/UiInput.vue'
import UiEmpty from '@/ui/UiEmpty.vue'
import UiMono from '@/ui/UiMono.vue'
import ProjectPalette from './ProjectPalette.vue'
import ProjectNodeCard from './ProjectNodeCard.vue'
import ProjectEdge from './ProjectEdge.vue'

const props = defineProps<{
  /** 循环节点的 nodeKey（外层画布上的） */
  forKey: string
  /** 外层画布的环节数据：上游输出与迭代项求值都从这里取 */
  steps: StepRunState[]
}>()

const emit = defineEmits<{ close: [] }>()

const store = useProjectStore()
const workflowStore = useWorkflowStore()
const router = useRouter()
const { t } = useI18n()
const nodeTypes = { prj: markRaw(ProjectNodeCard) }
const edgeTypes = { prj: markRaw(ProjectEdge) }
const { screenToFlowCoordinate, zoomIn, zoomOut, fitView } = useVueFlow()
const ui = inject<{ toast: (title: string, tone?: string, detail?: string) => void } | null>('ui-store', null)
/** 外层画布的「执行到此节点」：body 内节点卡的运行按钮走这里，给出引导提示 */
const runFromNode = inject<((nodeKey: string) => void) | null>(nodeRunKey, null)

function runToFor(): void {
  if (!runFromNode) {
    ui?.toast('无法启动运行：请先在编排画布打开此项目', 'warning')
    return
  }
  runFromNode(props.forKey)
}

const owner = computed(() => store.canvas.nodes.find((node) => node.nodeKey === props.forKey) ?? null)
const control = computed(() => owner.value?.control ?? null)
const body = computed(() => control.value?.body ?? { nodes: [], edges: [] })

/** 循环体内部节点的解析状态：store 按 `循环节点key//内部key` 存 */
const bodyStates = computed<Record<string, ProjectNodeState>>(() => {
  const map: Record<string, ProjectNodeState> = {}
  for (const [key, state] of Object.entries(store.nodeStates)) {
    if (key.startsWith(`${props.forKey}//`)) map[key.slice(props.forKey.length + 2)] = state
  }
  return map
})

/* ---------------- 子画布图谱同步（与 ProjectCanvas 同一套模式） ---------------- */

const flowNodes = ref([]) as Ref<Node[]>
const flowEdges = ref([]) as Ref<Edge[]>

function fallbackState(node: ProjectCanvasNode): ProjectNodeState {
  return {
    nodeKey: node.nodeKey,
    kind: node.kind,
    workflowId: node.workflowId,
    projectId: node.projectId,
    versionId: null,
    workflow: null,
    name: '加载中…',
    type: null,
    ports: { inputs: [{ key: 'input', label: '输入', dataType: 'any' }], outputs: [] },
    pinnedVersion: null,
    draftBehind: false,
    control: null
  }
}

const structureKey = computed(
  () =>
    body.value.nodes
      .map((node) => {
        const state = bodyStates.value[node.nodeKey]
        const ports = (state?.ports.outputs ?? []).map((port) => port.key).join('+')
        return `${node.nodeKey}:${node.position.x},${node.position.y}:${node.workflowId ?? ''}:${state?.name ?? ''}:${ports}`
      })
      .join('|') +
    '#' +
    body.value.edges.map((edge) => `${edge.id}:${edge.source}.${edge.sourceHandle ?? ''}>${edge.target}`).join('|')
)

function syncFlow(): void {
  flowNodes.value = body.value.nodes.map((node, index) => ({
    id: node.nodeKey,
    type: 'prj',
    position: { x: node.position.x, y: node.position.y },
    data: {
      state: bodyStates.value[node.nodeKey] ?? fallbackState(node),
      index,
      status: 'pending' as NodeStatus,
      error: null,
      active: false,
      inBody: true
    }
  }))
  flowEdges.value = body.value.edges.map((edge) => ({
    id: edge.id,
    type: 'prj',
    source: edge.source,
    sourceHandle: edge.sourceHandle ?? undefined,
    target: edge.target,
    targetHandle: edge.targetHandle ?? undefined,
    animated: false,
    markerEnd: MarkerType.ArrowClosed,
    style: { strokeWidth: 1.5, stroke: 'var(--text-tertiary)' }
  }))
}

watch(structureKey, syncFlow, { immediate: true })

/* ---------------- 连线 / 拖动 / 拖入 ---------------- */

const rejection = ref<string | null>(null)

function isValidConnection(connection: Connection): boolean {
  const check = checkConnection(connection, [], store.outPort, store.inPort)
  const reason = check.ok ? null : check.reason
  if (rejection.value !== reason) rejection.value = reason
  return check.ok
}

function onConnect(connection: Connection): void {
  const check = checkConnection(connection, body.value.edges, store.outPort, store.inPort)
  if (!check.ok) {
    rejection.value = check.reason
    return
  }
  rejection.value = null
  store.connectBody(props.forKey, connection)
}

function onNodeDragStop(payload: { node: Node }): void {
  store.moveBodyNode(props.forKey, payload.node.id, {
    x: Math.round(payload.node.position.x),
    y: Math.round(payload.node.position.y)
  })
}

function onDragOver(event: DragEvent): void {
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
}

function onDrop(event: DragEvent): void {
  event.preventDefault()
  const point = screenToFlowCoordinate({ x: event.clientX, y: event.clientY })
  const position = { x: Math.round(point.x), y: Math.round(point.y) }
  const projectId = event.dataTransfer?.getData('application/flowpilot-project')
  const workflowId = event.dataTransfer?.getData('application/flowpilot-workflow')
  if (!projectId && !workflowId) return
  store.addBodyNode(props.forKey, projectId ? { projectId } : { workflowId }, position)
}

function addToBody(id: string): void {
  const center = { x: 120 + (body.value.nodes.length % 4) * 36, y: 80 + (body.value.nodes.length % 4) * 36 }
  store.addBodyNode(props.forKey, { workflowId: id }, center)
}

function addProjectToBody(id: string): void {
  const center = { x: 120 + (body.value.nodes.length % 4) * 36, y: 80 + (body.value.nodes.length % 4) * 36 }
  store.addBodyNode(props.forKey, { projectId: id }, center)
}

/* ---------------- 循环体内新建工作流 ---------------- */

/** 新建对话框：选类型 + 名称（可留空自动命名），创建后直接加入循环体 */
const createOpen = ref(false)
const creating = ref(false)
const createType = ref<WorkflowType>('http')
const createName = ref('')

const TYPE_META = computed<Record<WorkflowType, { label: string }>>(() => ({
  page: { label: t('project.workflowTypes.page') },
  http: { label: t('project.workflowTypes.http') },
  script: { label: t('project.workflowTypes.script') }
}))

function openCreate(): void {
  createType.value = 'http'
  createName.value = ''
  createOpen.value = true
}

async function submitCreate(): Promise<void> {
  creating.value = true
  try {
    const created = await workflowStore.create({
      name: createName.value.trim() || `${TYPE_META.value[createType.value].label} ${body.value.nodes.length + 1}`,
      type: createType.value,
      description: null
    })
    createOpen.value = false
    // palette 列表来自 store.workflows：先刷新再入循环体
    await store.refreshWorkflows()
    addToBody(created.id)
    ui?.toast(t('project.view.toasts.created', { name: created.name }), 'success', t('project.view.toasts.createdDetail'))
  } catch (error) {
    ui?.toast(t('project.view.toasts.createFailed'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    creating.value = false
  }
}

/* ---------------- 点击卡片进编辑页 ---------------- */

/** 循环体内工作流卡：点卡片上的编辑图标进入该工作流编辑页（卡片本身只负责拖拽 / 连线，点了不跳转） */
function openWorkflowNode(nodeKey: string): void {
  // 节点卡传入的 state.nodeKey 是复合键（for//inner），bodyStates 的键已剥掉前缀，先归一再查
  const prefix = `${props.forKey}//`
  const innerKey = nodeKey.startsWith(prefix) ? nodeKey.slice(prefix.length) : nodeKey
  const state = bodyStates.value[innerKey]
  if (!state || state.kind !== 'workflow' || !state.workflowId) return
  void router.push({
    path: `/workflow/${state.workflowId}`,
    query: { project: store.project?.id, node: `${props.forKey}//${innerKey}` }
  })
}
/** 注入给节点卡：只有循环体子画布提供了这个回调，卡片才显示编辑图标 */
provide('project:edit-node', openWorkflowNode)

/* ---------------- 上游数据预览 ---------------- */

/** 进入循环节点时的上下文快照 = 上游喂进来的完整输出 */
const upstreamOutput = computed(() => props.steps.find((step) => step.nodeKey === props.forKey)?.inputs ?? null)
/** 循环节点求值结果：跑过时是 { items, count }（或失败原因） */
const loopOutput = computed(() => props.steps.find((step) => step.nodeKey === props.forKey)?.output ?? null)

const upstreamJson = computed(() =>
  upstreamOutput.value === null ? null : compactJsonForDisplay(JSON.stringify(upstreamOutput.value, null, 2))
)
const loopJson = computed(() =>
  loopOutput.value === null ? null : compactJsonForDisplay(JSON.stringify(loopOutput.value, null, 2))
)
/** 迭代数组求值预览：引擎对 items 表达式做的事就是「在 input 上取一段数据」。
 * 渲染端 CSP 禁 eval/new Function，这里做轻量路径求值（input.a.b、input.list[0]），
 * 覆盖数据选取类表达式；函数调用/运算等复杂形态回退显示上次运行的迭代结果。 */
function evalItemsExpr(expr: string, input: unknown): unknown {
  const segments = expr.trim().replace(/\[(\d+)\]/g, '.$1').split('.')
  if (segments[0] !== 'input') throw new Error('unsupported expression')
  let value: unknown = input
  for (const seg of segments.slice(1)) {
    if (value === null || typeof value !== 'object') throw new Error('unsupported expression')
    value = (value as Record<string, unknown>)[seg]
  }
  return value
}
const evaluatedItems = computed<unknown[] | null>(() => {
  const expr = control.value?.items?.trim() || 'input'
  const upstream = upstreamOutput.value as { input?: unknown } | null
  if (!upstream) return null
  try {
    const value = evalItemsExpr(expr, upstream.input ?? upstream)
    return Array.isArray(value) ? value : null
  } catch {
    return null
  }
})
const itemCount = computed(() => {
  if (evaluatedItems.value) return evaluatedItems.value.length
  const out = loopOutput.value as { items?: unknown[]; count?: number } | null
  const items = out?.items
  return Array.isArray(items) ? items.length : (typeof out?.count === 'number' ? out.count : null)
})

/* ---------------- 节点详情：点击画布节点，右侧查看 / 直接编辑 ---------------- */

const panelTab = ref<'upstream' | 'loop' | 'node'>('upstream')

/** 当前选中的 body 内节点 key */
const selectedKey = ref<string | null>(null)
const selectedState = computed(() =>
  selectedKey.value ? (bodyStates.value[selectedKey.value] ?? null) : null
)

const detailLoading = ref(false)
const detailName = ref('')
const detailType = ref<WorkflowType | null>(null)
/** script 工作流：draft 第一个 script.js 节点的代码（可直接编辑保存） */
const scriptCode = ref('')
const savingScript = ref(false)

async function selectNode(key: string): Promise<void> {
  selectedKey.value = key
  panelTab.value = 'node'
  const state = bodyStates.value[key]
  if (!state?.workflowId) {
    detailType.value = null
    detailName.value = ''
    return
  }
  detailLoading.value = true
  try {
    const wf = await api.workflow.get(state.workflowId)
    if (!wf) throw new Error('工作流不存在')
    detailName.value = wf.name
    detailType.value = wf.type
    const scriptNode = (wf.draft?.nodes ?? []).find((node) => node.type === 'script.js')
    scriptCode.value = scriptNode ? String(scriptNode.config?.code ?? '') : ''
  } catch (error) {
    ui?.toast('读取节点详情失败', 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    detailLoading.value = false
  }
}

/** 保存脚本：把编辑后的代码写回该工作流 draft 的第一个 script.js 节点 */
async function saveScript(): Promise<void> {
  const workflowId = selectedState.value?.workflowId
  if (!workflowId || savingScript.value) return
  savingScript.value = true
  try {
    const wf = await api.workflow.get(workflowId)
    if (!wf) throw new Error('工作流不存在')
    const draft = structuredClone(wf.draft)
    const scriptNode = (draft.nodes ?? []).find((node) => node.type === 'script.js')
    if (!scriptNode) throw new Error('工作流内没有脚本节点')
    scriptNode.config = { ...scriptNode.config, code: scriptCode.value }
    await api.workflow.saveGraph(workflowId, draft)
    ui?.toast('脚本已保存', 'success')
  } catch (error) {
    ui?.toast('脚本保存失败', 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    savingScript.value = false
  }
}

/** 打开该节点的工作流编辑器（非 script 类型在循环体里只读详情，编辑进编辑器） */
function openWorkflowEditor(): void {
  const state = selectedState.value
  if (!state?.workflowId) return
  const projectId = String(router.currentRoute.value.query.project ?? '')
  router.push(`/workflow/${state.workflowId}?project=${projectId}&node=${props.forKey}//${selectedKey.value}`)
}
</script>

<template>
  <div class="absolute inset-0 z-30 flex min-h-0 flex-col bg-[var(--surface-app)]">
    <header class="flex h-[34px] flex-none items-center gap-[8px] border-b border-hairline bg-surface px-[10px]">
      <UiIconButton icon="chevron-left" size="sm" title="返回编排画布" @click="emit('close')" />
      <UiIcon name="sync" class="text-[12px] text-3" />
      <span class="text-[11px] font-600 text-1">{{ control?.name || '循环节点' }}</span>
      <span class="text-[11px] text-3">循环体</span>
      <UiBadge size="sm" tone="neutral">{{ body.nodes.length }} 个内部步骤</UiBadge>
      <span class="flex-1" />
      <span
        v-if="rejection"
        class="inline-flex max-w-[420px] items-center gap-[5px] overflow-hidden text-ellipsis whitespace-nowrap rounded-full bg-[var(--state-warning-tint)] px-[8px] py-[2px] text-[11px] text-[var(--state-warning-text)]"
      >
        <UiIcon name="exclamation-triangle" />
        {{ rejection }}
      </span>
      <UiButton variant="secondary" size="sm" icon="play" title="只跑上游并把数据喂到循环节点，右侧即可看到上游数据" @click="runToFor" >
        执行到循环节点
      </UiButton>
      <UiIconButton icon="search-minus" size="sm" title="缩小" @click="zoomOut()" />
      <UiIconButton icon="search-plus" size="sm" title="放大" @click="zoomIn()" />
      <UiIconButton icon="expand" size="sm" title="适配视图" @click="fitView({ padding: 0.2 })" />
    </header>

    <div class="flex flex-1 min-h-0">
      <aside class="flex w-[236px] flex-none flex-col border-r border-hairline bg-surface">
        <ProjectPalette
          class="flex-1"
          :workflows="store.workflows"
          :projects="store.projects"
          :current-project-id="store.project?.id"
          @add="addToBody"
          @add-project="addProjectToBody"
          @create="openCreate"
        />
      </aside>

      <!-- 循环体内新建工作流：创建后直接加入循环体（不必先关编辑器绕道空间面板） -->
      <UiDialog
        :open="createOpen"
        :title="t('project.view.createTitle')"
        :description="t('project.view.createDesc')"
        @close="createOpen = false"
      >
        <div class="flex flex-col gap-[16px]">
          <UiField :label="t('datasource.form.type')" required>
            <div class="grid grid-cols-3 gap-[8px]">
              <UiButton
                v-for="(meta, key) in TYPE_META"
                :key="key"
                variant="bare"
                class="flex cursor-pointer flex-col items-start gap-[4px] border border-hairline rounded-[var(--r-card)] bg-surface p-[10px] text-left transition-colors duration-[var(--t-fast)] hover:border-[var(--text-tertiary)]"
                :class="createType === key && '!border-[var(--surface-inverse)] text-1 [box-shadow:0_0_0_1px_var(--surface-inverse)]'"
                @click="createType = key as WorkflowType"
              >
                <span class="text-[11px] font-600">{{ meta.label }}</span>
              </UiButton>
            </div>
          </UiField>

          <UiField :label="t('datasource.form.name')" :hint="t('project.view.controlNameHint')">
            <UiInput v-model="createName" block :placeholder="t('project.view.controlNamePlaceholder')" @enter="submitCreate" />
          </UiField>
        </div>

        <template #footer>
          <UiButton variant="secondary" @click="createOpen = false">{{ t('common.cancel') }}</UiButton>
          <UiButton variant="primary" :loading="creating" @click="submitCreate">
            {{ t('project.view.addToCanvas') }}
          </UiButton>
        </template>
      </UiDialog>

      <div
        class="dot-grid relative flex-1 min-w-0 min-h-0 bg-[var(--surface-sunken)] [&_.vue-flow__edge-labels]:z-[1]"
        @dragover="onDragOver"
        @drop="onDrop"
      >
        <VueFlow
          v-if="body.nodes.length"
          :nodes="flowNodes"
          :edges="flowEdges"
          :node-types="nodeTypes"
          :edge-types="edgeTypes"
          :min-zoom="0.25"
          :max-zoom="1.8"
          :default-viewport="{ x: 40, y: 32, zoom: 0.9 }"
          :nodes-draggable="true"
          :nodes-connectable="true"
          :elements-selectable="false"
          :delete-key-code="null"
          :is-valid-connection="isValidConnection"
          only-render-visible-elements
          fit-view-on-init
          @connect="onConnect"
          @connect-start="rejection = null"
          @node-click="(payload) => selectNode(String(payload.node.id))"
          @node-drag-stop="onNodeDragStop"
        />
        <UiEmpty
          v-else
          compact
          icon="th-large"
          title="循环体还是空的"
          description="从左侧把要逐项执行的工作流放进来并连线：每一项数据都会按这条链路跑一遍，没有数据时自动结束。"
        />
      </div>

      <!-- 上游数据预览：内部编辑时看到上游的数据 -->
      <aside class="flex w-[300px] flex-none flex-col border-l border-hairline bg-surface">
        <div class="flex flex-none items-center gap-[4px] border-b border-hairline px-[10px] py-[7px]">
          <button
            class="cursor-pointer rounded-[var(--r-chip)] px-[8px] py-[3px] text-[11px] font-600 transition-colors duration-[var(--t-fast)]"
            :class="panelTab === 'upstream' ? 'bg-subtle text-1' : 'text-3 hover:text-2'"
            @click="panelTab = 'upstream'"
          >
            上游输出
          </button>
          <button
            class="cursor-pointer rounded-[var(--r-chip)] px-[8px] py-[3px] text-[11px] font-600 transition-colors duration-[var(--t-fast)]"
            :class="panelTab === 'loop' ? 'bg-subtle text-1' : 'text-3 hover:text-2'"
            @click="panelTab = 'loop'"
          >
            迭代项
            <UiBadge v-if="itemCount !== null" size="sm" tone="neutral">{{ itemCount }}</UiBadge>
          </button>
          <button
            class="cursor-pointer rounded-[var(--r-chip)] px-[8px] py-[3px] text-[11px] font-600 transition-colors duration-[var(--t-fast)]"
            :class="panelTab === 'node' ? 'bg-subtle text-1' : 'text-3 hover:text-2'"
            @click="panelTab = 'node'"
          >
            节点详情
          </button>
        </div>

        <div v-if="panelTab === 'upstream'" class="flex min-h-0 flex-1 flex-col">
          <p class="m-0 flex-none px-[10px] pt-[8px] text-[11px] leading-[1.5] text-3">
            上游节点喂给循环节点的完整输出（input）。迭代数组表达式在这里面取字段。
          </p>
          <pre v-if="upstreamJson" class="m-0 min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words p-[10px] font-[var(--font-mono)] text-[10.5px] leading-[1.6] text-2">{{ upstreamJson }}</pre>
          <p v-else class="m-0 px-[10px] py-[16px] text-[11px] leading-[1.6] text-3">
            还没有上游数据：点上方「执行到循环节点」跑一次，上游输出就会出现在这里。
          </p>
        </div>

        <div v-else-if="panelTab === 'loop'" class="flex min-h-0 flex-1 flex-col">
          <p class="m-0 flex-none px-[10px] pt-[8px] text-[11px] leading-[1.5] text-3">
            <template v-if="evaluatedItems">
              迭代数组表达式「{{ control?.items || 'input' }}」的求值预览（{{ evaluatedItems.length }} 项）：每一项都会让循环体执行一遍。
            </template>
            <template v-else>
              无法在编辑器内直接求值时，显示上次运行的迭代执行结果。
            </template>
          </p>
          <pre v-if="evaluatedItems" class="m-0 min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words p-[10px] font-[var(--font-mono)] text-[10.5px] leading-[1.6] text-2">{{ compactJsonForDisplay(JSON.stringify(evaluatedItems, null, 2)) }}</pre>
          <pre v-else-if="loopJson" class="m-0 min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words p-[10px] font-[var(--font-mono)] text-[10.5px] leading-[1.6] text-2">{{ loopJson }}</pre>
          <p v-else class="m-0 px-[10px] py-[16px] text-[11px] leading-[1.6] text-3">
            还没有上游数据：点上方「执行到循环节点」跑一次，迭代数组就会出现在这里。
          </p>
        </div>

        <!-- 节点详情：点击画布节点后展示，脚本工作流可直接改脚本 -->
        <div v-else class="flex min-h-0 flex-1 flex-col">
          <template v-if="!selectedKey || !selectedState?.workflowId">
            <p class="m-0 px-[10px] py-[16px] text-[11px] leading-[1.6] text-3">
              点击画布中的节点查看详情：名称、类型、端口与版本状态一目了然；脚本工作流可以直接在这里改脚本体，不用跳转编辑器。
            </p>
          </template>
          <template v-else>
            <div class="flex flex-none items-center gap-[8px] px-[10px] pt-[10px]">
              <b class="min-w-0 truncate text-[13px] font-600 text-1">{{ detailName }}</b>
              <UiBadge size="sm" tone="neutral">{{ selectedState.type ?? '未知' }}</UiBadge>
              <span class="flex-1" />
              <UiIconButton
                v-if="detailType !== 'script'"
                icon="pencil"
                size="sm"
                :icon-size="13"
                title="打开工作流编辑器"
                @click="openWorkflowEditor"
              />
            </div>
            <p class="m-0 flex-none px-[10px] pt-[4px] text-[11px] leading-[1.5] text-3">
              输入 {{ selectedState.ports.inputs.map((p) => p.key).join(' / ') || '—' }} ·
              输出 {{ selectedState.ports.outputs.map((p) => p.key).join(' / ') || '—' }}
              <template v-if="selectedState.pinnedVersion"> · 锁定 v{{ selectedState.pinnedVersion }}</template>
              <template v-else-if="selectedState.draftBehind"> · 有未发布改动</template>
            </p>

            <div v-if="detailLoading" class="flex-1 px-[10px] pt-[14px] text-[11px] text-3">加载中…</div>

            <!-- 脚本工作流：直接编辑脚本体（撑满面板宽度与剩余高度） -->
            <div v-else-if="detailType === 'script'" class="flex min-h-0 flex-1 flex-col gap-[8px] px-[10px] pt-[10px]">
              <UiField
                class="min-h-0 flex-1 [&_.ui-field-body]:flex-1 [&_.ui-field-body]:min-h-0"
                label="脚本体"
                hint="可用 input（上游数据）、params（节点参数）、$item（循环体当前迭代项）；return 的值即输出"
              >
                <UiInput v-model="scriptCode" multiline mono block fill :rows="14" />
              </UiField>
              <UiButton size="sm" :disabled="savingScript" @click="saveScript">
                {{ savingScript ? '保存中…' : '保存脚本' }}
              </UiButton>
            </div>

            <!-- page / http：只读详情 + 编辑入口 -->
            <p v-else class="m-0 px-[10px] py-[14px] text-[11px] leading-[1.6] text-3">
              此类节点的编辑在对应工作流编辑器里进行，点右上角铅笔图标前往。
            </p>
          </template>
        </div>
      </aside>
    </div>
  </div>
</template>
