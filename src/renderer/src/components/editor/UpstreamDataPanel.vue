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
import { useI18n } from 'vue-i18n'
import type { Project, ProjectCanvasNode, RunNodeEvent, Workflow, WorkflowEdge } from '@shared/types'
import { api } from '@/lib/api'
import { useRunStore } from '@/stores/run'
import { EXPR_MIME, SCRIPT_EXPR_MIME, clickInsertOrCopy, flattenFields, type UpstreamField } from '@/lib/expr-drop'
import { assembleBranchUpstream, isBranchOutput } from '@/lib/upstream-refs'
import { useUiStore } from '@/stores/ui'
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

const { t } = useI18n()
const ui = useUiStore()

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
  /** 数据来历标识：存词条键（如 firstRunOrigin），渲染处 t() 翻译；空串不显示 */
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

  /**
   * 分支直通解包：分支只判断不截留数据，引擎 passthrough 后下游拿到的是
   * 分支**之前**的完整输出，{true:…} 包装不可被 input.* 引用 —— 面板展示同一
   * 口径，拖出去的引用才与运行时一致（否则显示 input.true.body 这类路径，
   * 运行时实际取空）。重建失败（上游本轮没跑）时保留原输出兜底。
   */
  const unwrapBranch = (
    target: UpstreamTarget,
    edges: WorkflowEdge[],
    targetKey: string,
    readOutput: (key: string) => unknown
  ): UpstreamTarget => {
    if (!isBranchOutput(target.output)) return target
    const handle = edges.find((edge) => edge.target === targetKey && edge.source === target.key)
      ?.sourceHandle
    const assembled = assembleBranchUpstream(
      target.output,
      handle,
      target.key,
      readOutput,
      edges
    )
    if (Object.keys(assembled.fullOutput).length) {
      target.output = assembled.fullOutput
      target.originLabel = 'editor.upstream.branchOrigin'
    }
    return target
  }

  const body = splitBodyKey(props.nodeKey)
  if (!body) {
    return sourcesOf(project.canvas.edges, props.nodeKey).map((key) =>
      unwrapBranch(
        wrap(findNode(key), key, key, ''),
        project.canvas.edges,
        props.nodeKey,
        (sourceKey) => outputOf(sourceKey, sourceKey).value
      )
    )
  }

  const owner = project.canvas.nodes.find((node) => node.nodeKey === body.forKey)
  const graph = owner?.control?.body
  if (!graph) return []

  const innerSources = sourcesOf(graph.edges, body.innerKey)
  const entryValue = entryData(body.forKey)
  if (innerSources.length) {
    return innerSources.map((innerKey) =>
      unwrapBranch(
        wrap(
          graph.nodes.find((node) => node.nodeKey === innerKey) ?? null,
          `${body.forKey}//${innerKey}`,
          innerKey,
          t('editor.upstream.bodyUpstream'),
          // 循环体内部节点之间的数据引用根是 run（input 是画布传入的全局数据）
          'run'
        ),
        graph.edges,
        body.innerKey,
        (sourceKey) => outputOf(`${body.forKey}//${sourceKey}`, sourceKey).value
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
      name: t('editor.upstream.iterationItem'),
      output: firstItem,
      hasRun: true,
      originLabel: 'editor.upstream.firstRunOrigin',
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
          return { name: nested?.name ?? t('editor.upstream.projectDeleted'), mappedKeys: new Set<string>() }
        }
        // 控制节点没有引用的工作流：「运行输出」组里按类型给可读名字
        if (target.node.kind === 'control') {
          const label = target.node.control?.type === 'if' ? t('editor.upstream.controlIf') : t('editor.upstream.controlLoop')
          return { name: label, mappedKeys: new Set<string>() }
        }
        const workflow = await api.workflow
          .get(target.node.workflowId ?? '')
          .catch(() => null)
        return { name: workflow?.name ?? t('editor.upstream.workflowDeleted'), mappedKeys: mappingKeysOf(workflow) }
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

/**
 * 字段行点击插入：插进编辑器里最近聚焦的输入框（拖拽之外的第二条路）。
 * 没有可插入目标时复制表达式并提示，保证点击总有结果。
 */
function onFieldClick(path: string): void {
  // 拖拽操作以 dragstart 收尾，mouseup 前的 click 不触发，无需区分
  clickInsertOrCopy(path, (p) => ui.toast(t('editor.upstream.clickCopied', { path: p }), 'neutral'))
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
    <header class="flex h-[32px] flex-none items-center gap-[var(--pad-chip)] border-b border-hairline px-[var(--pad-panel-sm)] text-[11.5px] font-600 text-2">
      <UiIcon name="arrow-right-arrow-left" />
      <span>{{ t('editor.upstream.title') }}</span>
      <div class="ml-auto flex items-center gap-[var(--pad-chip)]">
        <span v-if="loading" class="font-[var(--font-mono)] text-[11px] font-400 text-3">{{ t('editor.upstream.loading') }}</span>
        <!-- 收起成右侧窄条：编辑器本体让出宽度，需要时点窄条展开 -->
        <UiIconButton
          icon="chevron-right"
          size="xs"
          :title="t('editor.upstream.collapsePanel')"
          @click="emit('collapse')"
        />
      </div>
    </header>

    <div class="flex-1 min-h-0 p-[var(--pad-panel-sm)] scroll-area">
      <i18n-t keypath="editor.upstream.hintIntro" tag="p" class="mb-[var(--pad-panel-sm)] text-[11px] leading-[1.55] text-3">
        <template #inputTpl>
          <code class="font-[var(--font-mono)] text-[11px] text-2" v-pre>{{input.x}}</code>
        </template>
        <template #scriptTpl>
          <code class="font-[var(--font-mono)] text-[11px] text-2">input.x</code>
        </template>
      </i18n-t>
      <i18n-t keypath="editor.upstream.mappedLegend" tag="span" class="mb-[var(--pad-panel-sm)] block text-[11px] leading-[1.55] text-3">
        <template #mappedBadge>
          <span class="text-[var(--state-warning-text)]">{{ t('editor.upstream.mapped') }}</span>
        </template>
        <template #autoBadge>
          <span class="text-2">{{ t('editor.upstream.auto') }}</span>
        </template>
      </i18n-t>
      <i18n-t v-if="isBodyNode" keypath="editor.upstream.bodyIntro" tag="p" class="mb-[var(--pad-panel-sm)] text-[11px] leading-[1.55] text-3">
        <template #loopInner>
          <strong class="text-2">{{ t('editor.upstream.bodyInner') }}</strong>
        </template>
        <template #runTpl>
          <code class="font-[var(--font-mono)] text-[11px] text-2" v-pre>{{run.x}}</code>
        </template>
        <template #inputTpl>
          <code class="font-[var(--font-mono)] text-[11px] text-2" v-pre>{{input.x}}</code>
        </template>
        <template #varsTpl>
          <code class="font-[var(--font-mono)] text-[11px] text-2" v-pre>{{vars.x}}</code>
        </template>
      </i18n-t>

      <template v-if="!loading && noUpstream">
        <UiEmpty
          compact
          icon="share-alt"
          :title="t('editor.upstream.noUpstreamTitle')"
          :description="t('editor.upstream.noUpstreamDesc')"
        />
      </template>

      <template v-else-if="!loading && !upstreams.length">
        <UiEmpty compact icon="box" :title="t('editor.upstream.noRunTitle')" :description="t('editor.upstream.noRunDesc')" />
      </template>

      <section
        v-for="node in upstreams"
        :key="node.nodeKey"
        class="mt-[var(--pad-row)] border-t pt-[var(--pad-panel-md)] first:mt-0 first:border-t-0 first:pt-0 [border-color:var(--border-subtle)]"
      >
        <div class="mb-[var(--pad-chip)] flex items-center justify-between gap-[8px]">
          <span class="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-[11px] font-600 text-1" :title="node.name">{{ node.name }}</span>
          <span
            v-if="node.originLabel"
            class="flex-none rounded-[var(--r-xs)] bg-subtle px-[4px] py-[1px] text-[11px] font-600 leading-none text-3"
          >{{ t(node.originLabel) }}</span>
          <span class="flex-none text-[11px]" :class="node.hasRun ? 'text-[var(--state-success)]' : 'text-3'">
            {{ node.hasRun ? t('editor.upstream.ranRecently') : t('editor.upstream.noRunData') }}
          </span>
        </div>

        <template v-if="node.hasRun">
          <div
            v-for="field in fieldsOf.get(node.nodeKey)"
            :key="field.path"
            class="flex cursor-pointer select-none items-center gap-[var(--pad-chip)] rounded-[var(--r-chip)] px-[var(--pad-chip)] py-[4px] text-[11px] hover:bg-subtle"
            draggable="true"
            tabindex="0"
            :title="t('editor.upstream.dragHint', { path: field.path })"
            @click="onFieldClick(field.path)"
            @keydown.enter.prevent="onFieldClick(field.path)"
            @dragstart="onDragStart($event, field.path)"
          >
            <span
              class="flex-none rounded-[var(--r-xs)] px-[4px] py-[1px] text-[11px] font-600 leading-none"
              :class="isMapped(node, field)
                ? 'bg-[var(--state-warning-tint)] text-[var(--state-warning-text)]'
                : 'bg-subtle text-3'"
              :title="isMapped(node, field) ? t('editor.upstream.mappedTitle') : t('editor.upstream.autoTitle')"
            >
              {{ isMapped(node, field) ? t('editor.upstream.mapped') : t('editor.upstream.auto') }}
            </span>
            <span class="max-w-[45%] flex-none overflow-hidden text-ellipsis whitespace-nowrap font-[var(--font-mono)] text-1">{{ field.path }}</span>
            <span class="flex-none text-[11px] text-3">{{ field.typeLabel }}</span>
            <span class="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap text-right text-[11px] text-3" :title="field.preview">{{ field.preview }}</span>
          </div>

          <div class="mt-[var(--pad-chip)] flex flex-wrap items-center gap-[var(--pad-chip)]">
            <UiButton variant="ghost" size="x-sm" @click="toggleRaw(node.nodeKey)">
              {{ showRaw[node.nodeKey] ? t('editor.upstream.collapseFull') : t('editor.upstream.viewFull') }}
            </UiButton>
            <UiButton
              v-if="node.tableable"
              variant="ghost"
              size="x-sm"
              icon="grid-2"
              @click="openTable(node.name, node.output)"
            >
              {{ t('editor.upstream.tableView') }}
            </UiButton>
          </div>
          <div v-if="showRaw[node.nodeKey]" class="mt-[var(--pad-chip)] max-h-[280px] overflow-auto border border-hairline rounded-[var(--r-card)] bg-[var(--surface-sunken)] px-[var(--pad-panel-sm)] py-[8px]">
            <JsonTree :data="node.output" :expand-depth="2" />
          </div>
        </template>

        <p v-else class="m-0 rounded-[var(--r-card)] border border-dashed border-hairline px-[var(--pad-panel-md)] py-[var(--pad-panel-sm)] text-[11px] text-3">
          {{ t('editor.upstream.notRunYet') }}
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
