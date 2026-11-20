<script setup lang="ts">
/**
 * 上游数据面板：编排编辑器右侧展示「直接上游节点的输出」，字段可拖拽引用。
 *
 * 数据来源是项目最近一次测试运行记录（context.nodeOutputs）——
 * 跑过一次之后面板就有数据，编辑下游工作流时把字段拖进输入框，
 * 会插入 `{{input.a.b}}`（脚本编辑器插入 `input.a.b`）——
 * 连线喂进本节点的数据就是工作流入参（引擎 project.ts：workflowInput = ctx.inputs.input），
 * 是整条链路里的全局数据，引用根 `input`。
 */
import { computed, ref, watch } from 'vue'
import type { Project, ProjectCanvasNode, RunNodeEvent, Workflow, WorkflowEdge } from '@shared/types'
import { api } from '@/lib/api'
import { useRunStore } from '@/stores/run'
import { EXPR_MIME, SCRIPT_EXPR_MIME, flattenFields, type UpstreamField } from '@/lib/expr-drop'
import JsonTree from '@/components/common/JsonTree.vue'
import JsonTableDialog from '@/components/common/JsonTableDialog.vue'
import { firstIterationItem } from '@/lib/items-expr'
import { hasTableData } from '@/lib/table-view'
import UiEmpty from '@/ui/UiEmpty.vue'
import UiIcon from '@/ui/UiIcon.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiButton from '@/ui/UiButton.vue'

const props = defineProps<{
  projectId: string
  nodeKey: string
}>()

/**
 * 本面板看的是**连线喂进来的数据**——它就是工作流入参（全局数据，画布上游
 * 工作流产出经连线传入），统一语义里引用根是 `input`。
 */
const dataRoot = computed(() => 'input')

const emit = defineEmits<{ collapse: [] }>()

interface UpstreamNode {
  nodeKey: string
  name: string
  output: unknown
  hasRun: boolean
  /** 输出里是否有数组：有才给「表格查看」入口 */
  tableable: boolean
  /** 该上游工作流「自定义输出映射」的键：字段列表据此区分映射字段与自动字段 */
  mappedKeys: Set<string>
  /** 数据来历标识（循环体首节点的迭代项 / 循环入口），空串不显示 */
  originLabel: string
  /**
   * 字段引用的根前缀，与引擎 lookup 的语义一一对应：
   * `input`（连线喂入的全局数据 / 工作流入参）、
   * `run`（循环体内部节点的数据 / 迭代项）。
   * 字段路径直接以它开头，拖出去就是可运行的引用。
   */
  refPrefix: string
}

/** 当前节点是否在循环体内部（nodeKey 是 `循环节点//内部节点` 复合键） */
const isBodyNode = computed(() => splitBodyKey(props.nodeKey) !== null)

const loading = ref(true)
const upstreams = ref<UpstreamNode[]>([])
const noUpstream = ref(false)
const showRaw = ref<Record<string, boolean>>({})

/** 上游工作流的自定义输出映射键（http.request 节点的 outputMappings），打「映射」标识用 */
function mappingKeysOf(workflow: Workflow | null): Set<string> {
  const keys = new Set<string>()
  for (const node of workflow?.draft.nodes ?? []) {
    if (node.type !== 'http.request') continue
    const mappings = node.config?.outputMappings
    if (!Array.isArray(mappings)) continue
    for (const item of mappings) {
      const key = (item as { key?: unknown } | null)?.key
      if (typeof key === 'string' && key.trim()) keys.add(key.trim())
    }
  }
  return keys
}

/** 字段是否来自上游的自定义输出映射（映射键都在输出顶层） */
function isMapped(node: UpstreamNode, field: UpstreamField): boolean {
  return node.mappedKeys.has(field.path.split('.')[0])
}

const fieldsOf = computed(() => {
  const map = new Map<string, UpstreamField[]>()
  // 拍平前缀 = 该组的引用根：拖出去的路径即运行时可解析的表达式
  for (const node of upstreams.value) map.set(node.nodeKey, flattenFields(node.output, node.refPrefix))
  return map
})

/** 循环体内部节点的 nodeKey 是 `循环节点//内部节点`：边与运行输出都在循环节点自己的子画布里 */
function splitBodyKey(nodeKey: string): { forKey: string; innerKey: string } | null {
  const at = nodeKey.indexOf('//')
  return at > 0 ? { forKey: nodeKey.slice(0, at), innerKey: nodeKey.slice(at + 2) } : null
}

interface UpstreamTarget {
  /** context.nodeOutputs 里的键（循环体内是 `forKey//innerKey` 复合键） */
  key: string
  /** 画布节点：取名字 / 输出映射用；迭代项没有对应节点 */
  node: ProjectCanvasNode | null
  name: string
  output: unknown
  hasRun: boolean
  originLabel: string
  /** 字段引用的根前缀（run / input），见 UpstreamTarget.refPrefix */
  refPrefix: string
}

/**
 * 解析「谁把数据喂给了当前节点」。
 * 循环体外看项目画布入边；循环体内看循环节点子画布的入边——
 * 首节点没有子画布入边，它的 run 是引擎喂的「当前迭代项」；
 * 「循环入口」（循环节点自己的上游 = 循环体外的全局数据）对每个内部节点都附上，
 * 这样循环前面那个提取节点的数据在循环体内任意节点都查得到。
 */
function resolveTargets(
  project: Project,
  outputs: Record<string, unknown>,
  events: RunNodeEvent[]
): UpstreamTarget[] {
  /** 事件兜底：内部节点的事件是引擎子图原样上报的（nodeKey 不带循环前缀） */
  const outputOfEvent = (nodeKey: string): { value: unknown; hasRun: boolean } => {
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event.nodeKey !== nodeKey || event.event !== 'success') continue
      return { value: event.payload ?? null, hasRun: true }
    }
    return { value: undefined, hasRun: false }
  }
  /** 复合键优先（完整数据），缺失时退回事件快照（可能被截断） */
  const outputOf = (runKey: string, eventKey: string): { value: unknown; hasRun: boolean } => {
    if (runKey in outputs) return { value: stripSidecar(outputs[runKey]), hasRun: true }
    const hit = outputOfEvent(eventKey)
    return { value: stripSidecar(hit.value), hasRun: hit.hasRun }
  }
  const wrap = (
    node: ProjectCanvasNode | null,
    runKey: string,
    eventKey: string,
    originLabel: string,
    refPrefix = dataRoot.value
  ): UpstreamTarget => {
    const hit = outputOf(runKey, eventKey)
    return {
      key: runKey,
      node,
      name: '',
      output: hit.value,
      hasRun: hit.hasRun,
      originLabel,
      refPrefix
    }
  }
  const findNode = (nodeKey: string): ProjectCanvasNode | null =>
    project.canvas.nodes.find((node) => node.nodeKey === nodeKey) ?? null
  const sourcesOf = (edges: WorkflowEdge[], target: string): string[] => [
    ...new Set(edges.filter((edge) => edge.target === target).map((edge) => edge.source))
  ]
  /**
   * 循环入口数据（循环节点的上游输出）：只作迭代项预览的求值数据源，
   * 不再产出 entry 引用（该根已移除；体内取整份数据用 input）。
   */
  const entryData = (forKey: string): unknown => {
    for (const key of sourcesOf(project.canvas.edges, forKey)) {
      const value = outputOf(key, key).value
      if (value !== undefined && value !== null) return value
    }
    return null
  }

  const body = splitBodyKey(props.nodeKey)
  if (!body) {
    return sourcesOf(project.canvas.edges, props.nodeKey).map((key) => wrap(findNode(key), key, key, ''))
  }

  const owner = project.canvas.nodes.find((node) => node.nodeKey === body.forKey)
  const graph = owner?.control?.body
  if (!graph) return []

  const innerSources = sourcesOf(graph.edges, body.innerKey)
  const entryValue = entryData(body.forKey)
  if (innerSources.length) {
    return innerSources.map((innerKey) =>
      wrap(
        graph.nodes.find((node) => node.nodeKey === innerKey) ?? null,
        `${body.forKey}//${innerKey}`,
        innerKey,
        '循环体内上游',
        // 循环体内部节点之间的数据引用根是 run（input 是画布传入的全局数据）
        'run'
      )
    )
  }

  // 首节点：引擎喂的 run 是当前迭代项 —— 按 items 表达式在循环入口数据上求值取第 1 项
  const firstItem = firstIterationItem(owner?.control?.items, entryValue)
  const targets: UpstreamTarget[] = []
  if (firstItem !== undefined) {
    targets.push({
      key: `${body.forKey}//@item`,
      node: null,
      name: '循环迭代项（第 1 项）',
      output: firstItem,
      hasRun: true,
      originLabel: '首节点 run',
      refPrefix: 'run'
    })
  }
  return targets
}

async function load(): Promise<void> {
  loading.value = true
  noUpstream.value = false
  try {
    const project = await api.project.get(props.projectId).catch(() => null)
    if (!project) {
      upstreams.value = []
      return
    }

    let outputs: Record<string, unknown> = {}
    let events: RunNodeEvent[] = []
    // 正式运行不写 lastTestRunId：退到本次会话里该项目最近一次跑完的运行记录
    const projectRuns = useRunStore().finished.filter((item) => item.projectId === project.id)
    const runId = project.lastTestRunId ?? projectRuns[projectRuns.length - 1]?.runId ?? null
    if (runId) {
      const detail = await api.log.detail(runId).catch(() => null)
      outputs =
        (detail?.record.context as { nodeOutputs?: Record<string, unknown> } | null)?.nodeOutputs ?? {}
      events = detail?.events ?? []
    }

    const targets = resolveTargets(project, outputs, events)
    if (!targets.length) {
      noUpstream.value = true
      upstreams.value = []
      return
    }

    // 上游名字 + 自定义映射键：被引用工作流 / 子项目详情（面板独立于项目 store，这里自己拉）
    const infos = await Promise.all(
      targets.map(async (target) => {
        if (!target.node) return { name: target.name, mappedKeys: new Set<string>() }
        if (target.node.kind === 'project') {
          const nested = target.node.projectId
            ? await api.project.get(target.node.projectId).catch(() => null)
            : null
          return { name: nested?.name ?? '已删除的项目', mappedKeys: new Set<string>() }
        }
        // 控制节点没有引用的工作流：「运行输出」组里按类型给可读名字
        if (target.node.kind === 'control') {
          const label = target.node.control?.type === 'if' ? '条件节点' : '循环节点'
          return { name: label, mappedKeys: new Set<string>() }
        }
        const workflow = await api.workflow
          .get(target.node.workflowId ?? '')
          .catch(() => null)
        return { name: workflow?.name ?? '已删除的工作流', mappedKeys: mappingKeysOf(workflow) }
      })
    )

    upstreams.value = targets.map((target, index) => ({
      nodeKey: target.key,
      name: infos[index].name,
      output: target.output,
      hasRun: target.hasRun,
      tableable: hasTableData(target.output),
      mappedKeys: infos[index].mappedKeys,
      originLabel: target.originLabel,
      refPrefix: target.refPrefix
    }))
  } finally {
    loading.value = false
  }
}

/** 编排执行器会在输出里塞 __steps 步骤明细，引用面板不该展示 */
function stripSidecar(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const clone = { ...(value as Record<string, unknown>) }
  let stripped = false
  for (const key of Object.keys(clone)) {
    if (key.startsWith('__')) {
      delete clone[key]
      stripped = true
    }
  }
  return stripped ? clone : value
}

function onDragStart(event: DragEvent, path: string): void {
  const dt = event.dataTransfer
  if (!dt) return
  dt.setData('text/plain', `{{${path}}}`)
  dt.setData(EXPR_MIME, `{{${path}}}`)
  dt.setData(SCRIPT_EXPR_MIME, path)
  dt.effectAllowed = 'copy'
}

function toggleRaw(nodeKey: string): void {
  showRaw.value[nodeKey] = !showRaw.value[nodeKey]
}

/* 表格弹窗：输出里的数组摊平成表格，面板太窄放不下 */
const tableOpen = ref(false)
const tableTitle = ref('')
const tableData = ref<unknown>(null)

function openTable(title: string, data: unknown): void {
  tableTitle.value = title
  tableData.value = data
  tableOpen.value = true
}

watch(
  () => [props.projectId, props.nodeKey],
  () => void load(),
  { immediate: true }
)
</script>

<template>
  <!-- 边框 / 背景 / 宽度由外层右侧栏容器提供，这里只负责内容与高度分配 -->
  <aside class="flex flex-col min-h-0">
    <header class="flex h-[32px] flex-none items-center gap-[6px] border-b border-hairline px-[10px] text-[11.5px] font-600 text-2">
      <UiIcon name="arrow-right-arrow-left" />
      <span>上游数据</span>
      <div class="ml-auto flex items-center gap-[6px]">
        <span v-if="loading" class="font-[var(--font-mono)] text-[10px] font-400 text-3">加载中…</span>
        <!-- 收起成右侧窄条：编辑器本体让出宽度，需要时点窄条展开 -->
        <UiIconButton
          icon="chevron-right"
          size="xs"
          title="收起上游数据"
          @click="emit('collapse')"
        />
      </div>
    </header>

    <div class="flex-1 min-h-0 p-[10px] scroll-area">
      <p class="mb-[10px] text-[10.5px] leading-[1.55] text-3">
        把字段拖到左侧输入框，插入 <code class="font-[var(--font-mono)] text-[10px] text-2" v-pre>{{input.x}}</code> 引用（上游传入的全局数据，循环体内也可直接用）；脚本里拖入为 <code class="font-[var(--font-mono)] text-[10px] text-2">input.x</code>。
        <span class="text-[var(--state-warning-text)]">「映射」</span>= 上游自定义输出映射产生的字段；<span class="text-2">「自动」</span>= 状态 / 响应体等自动输出。
      </p>
      <p v-if="isBodyNode" class="mb-[10px] text-[10.5px] leading-[1.55] text-3">
        当前节点在<strong class="text-2">循环体内部</strong>，引用根按组分、永不变形：
        「首节点 run / 循环体内上游」→
        <code class="font-[var(--font-mono)] text-[10px] text-2" v-pre>{{run.x}}</code>
        （迭代项与前序节点输出）；循环入口的整份数据 →
        <code class="font-[var(--font-mono)] text-[10px] text-2" v-pre>{{input.x}}</code>
        （工作流入参，全局不随迭代变化）；变量 →
        <code class="font-[var(--font-mono)] text-[10px] text-2" v-pre>{{vars.x}}</code>。
      </p>

      <template v-if="!loading && noUpstream">
        <UiEmpty
          compact
          icon="share-alt"
          title="该节点没有上游连线"
          description="回到项目画布，把上游节点的输出端口连到本节点的输入端口。"
        />
      </template>

      <template v-else-if="!loading && !upstreams.length">
        <UiEmpty compact icon="box" title="还没有运行数据" description="在项目画布上测试运行一次，上游输出会显示在这里。" />
      </template>

      <section
        v-for="node in upstreams"
        :key="node.nodeKey"
        class="mt-[14px] border-t pt-[12px] first:mt-0 first:border-t-0 first:pt-0 [border-color:var(--border-subtle)]"
      >
        <div class="mb-[6px] flex items-center justify-between gap-[8px]">
          <span class="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-[11px] font-600 text-1" :title="node.name">{{ node.name }}</span>
          <span
            v-if="node.originLabel"
            class="flex-none rounded-[3px] bg-subtle px-[4px] py-[1px] text-[9px] font-600 leading-none text-3"
          >{{ node.originLabel }}</span>
          <span class="flex-none text-[9.5px]" :class="node.hasRun ? 'text-[var(--state-success)]' : 'text-3'">
            {{ node.hasRun ? '最近测试运行' : '无运行数据' }}
          </span>
        </div>

        <template v-if="node.hasRun">
          <div
            v-for="field in fieldsOf.get(node.nodeKey)"
            :key="field.path"
            class="flex cursor-grab select-none items-center gap-[6px] rounded-[var(--r-chip)] px-[6px] py-[4px] text-[10.5px] hover:bg-subtle active:cursor-grabbing"
            draggable="true"
            :title="`拖到输入框引用 ${field.path}`"
            @dragstart="onDragStart($event, field.path)"
          >
            <span
              class="flex-none rounded-[3px] px-[4px] py-[1px] text-[9px] font-600 leading-none"
              :class="isMapped(node, field)
                ? 'bg-[var(--state-warning-tint)] text-[var(--state-warning-text)]'
                : 'bg-subtle text-3'"
              :title="isMapped(node, field) ? '来自上游的自定义输出映射' : '自动输出字段'"
            >
              {{ isMapped(node, field) ? '映射' : '自动' }}
            </span>
            <span class="max-w-[45%] flex-none overflow-hidden text-ellipsis whitespace-nowrap font-[var(--font-mono)] text-1">{{ field.path }}</span>
            <span class="flex-none text-[9px] text-3">{{ field.typeLabel }}</span>
            <span class="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap text-right text-[9.5px] text-3" :title="field.preview">{{ field.preview }}</span>
          </div>

          <div class="mt-[6px] flex flex-wrap items-center gap-[6px]">
            <UiButton variant="ghost" size="x-sm" @click="toggleRaw(node.nodeKey)">
              {{ showRaw[node.nodeKey] ? '收起完整数据' : '查看完整数据' }}
            </UiButton>
            <UiButton
              v-if="node.tableable"
              variant="ghost"
              size="x-sm"
              icon="grid-2"
              @click="openTable(node.name, node.output)"
            >
              表格查看
            </UiButton>
          </div>
          <div v-if="showRaw[node.nodeKey]" class="mt-[6px] max-h-[280px] overflow-auto border border-hairline rounded-[var(--r-card)] bg-[var(--surface-sunken)] px-[10px] py-[8px]">
            <JsonTree :data="node.output" :expand-depth="2" />
          </div>
        </template>

        <p v-else class="m-0 rounded-[var(--r-card)] border border-dashed border-hairline px-[12px] py-[10px] text-[11px] text-3">
          上游节点尚未成功运行，先在项目画布上跑一次。
        </p>
      </section>
    </div>

    <JsonTableDialog
      :open="tableOpen"
      :title="tableTitle"
      :data="tableData"
      @close="tableOpen = false"
    />
  </aside>
</template>
