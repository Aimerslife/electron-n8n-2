<script setup lang="ts">
/**
 * 上游数据面板：编排编辑器右侧展示「直接上游节点的输出」，字段可拖拽引用。
 *
 * 数据来源是项目最近一次测试运行记录（context.nodeOutputs）——
 * 跑过一次之后面板就有数据，编辑下游工作流时把字段拖进输入框，
 * 会插入 `{{input.a.b}}`（脚本编辑器插入 `input.a.b`），与引擎模板语义一致。
 */
import { computed, ref, watch } from 'vue'
import type { Workflow } from '@shared/types'
import { api } from '@/lib/api'
import { EXPR_MIME, SCRIPT_EXPR_MIME, flattenFields, type UpstreamField } from '@/lib/expr-drop'
import JsonTree from '@/components/common/JsonTree.vue'
import UiEmpty from '@/ui/UiEmpty.vue'
import UiIcon from '@/ui/UiIcon.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiButton from '@/ui/UiButton.vue'

const props = defineProps<{
  projectId: string
  nodeKey: string
}>()

const emit = defineEmits<{ collapse: [] }>()

interface UpstreamNode {
  nodeKey: string
  name: string
  output: unknown
  hasRun: boolean
  /** 该上游工作流「自定义输出映射」的键：字段列表据此区分映射字段与自动字段 */
  mappedKeys: Set<string>
}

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
  for (const node of upstreams.value) map.set(node.nodeKey, flattenFields(node.output))
  return map
})

async function load(): Promise<void> {
  loading.value = true
  noUpstream.value = false
  try {
    const project = await api.project.get(props.projectId).catch(() => null)
    if (!project) {
      upstreams.value = []
      return
    }

    // 直接上游 = 连到当前节点的边的 source（去重）
    const sourceKeys = [
      ...new Set(project.canvas.edges.filter((edge) => edge.target === props.nodeKey).map((edge) => edge.source))
    ]
    const nodes = project.canvas.nodes.filter((node) => sourceKeys.includes(node.nodeKey))
    if (!nodes.length) {
      noUpstream.value = true
      upstreams.value = []
      return
    }

    // 上游名字 + 自定义映射键：被引用工作流 / 子项目详情（面板独立于项目 store，这里自己拉）
    const infos = await Promise.all(
      nodes.map(async (node) => {
        if (node.kind === 'project') {
          const nested = node.projectId
            ? await api.project.get(node.projectId).catch(() => null)
            : null
          return { name: nested?.name ?? '已删除的项目', mappedKeys: new Set<string>() }
        }
        const workflow = await api.workflow
          .get(node.workflowId ?? '')
          .catch(() => null)
        return { name: workflow?.name ?? '已删除的工作流', mappedKeys: mappingKeysOf(workflow) }
      })
    )

    let outputs: Record<string, unknown> = {}
    if (project.lastTestRunId) {
      const detail = await api.log.detail(project.lastTestRunId).catch(() => null)
      outputs =
        (detail?.record.context as { nodeOutputs?: Record<string, unknown> } | null)?.nodeOutputs ?? {}
    }

    upstreams.value = nodes.map((node, index) => {
      const raw = outputs[node.nodeKey]
      return {
        nodeKey: node.nodeKey,
        name: infos[index].name,
        output: stripSidecar(raw),
        hasRun: node.nodeKey in outputs,
        mappedKeys: infos[index].mappedKeys
      }
    })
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

watch(
  () => [props.projectId, props.nodeKey],
  () => void load(),
  { immediate: true }
)
</script>

<template>
  <aside class="flex flex-none flex-col min-h-0 border-l border-hairline surface-panel">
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
        把字段拖到左侧输入框，插入 <code class="font-[var(--font-mono)] text-[10px] text-2" v-pre>{{input.x}}</code> 引用；脚本里拖入为 <code class="font-[var(--font-mono)] text-[10px] text-2">input.x</code>。
        <span class="text-[var(--state-running-text)]">「映射」</span>= 上游自定义输出映射产生的字段；<span class="text-2">「自动」</span>= 状态 / 响应体等自动输出。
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
                ? 'bg-[var(--state-running-tint)] text-[var(--state-running-text)]'
                : 'bg-subtle text-3'"
              :title="isMapped(node, field) ? '来自上游的自定义输出映射' : '自动输出字段'"
            >
              {{ isMapped(node, field) ? '映射' : '自动' }}
            </span>
            <span class="max-w-[45%] flex-none overflow-hidden text-ellipsis whitespace-nowrap font-[var(--font-mono)] text-1">{{ field.path }}</span>
            <span class="flex-none text-[9px] text-3">{{ field.typeLabel }}</span>
            <span class="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap text-right text-[9.5px] text-3" :title="field.preview">{{ field.preview }}</span>
          </div>

          <UiButton variant="ghost" size="x-sm" class="mt-[6px] self-start" @click="toggleRaw(node.nodeKey)">
            {{ showRaw[node.nodeKey] ? '收起完整数据' : '查看完整数据' }}
          </UiButton>
          <div v-if="showRaw[node.nodeKey]" class="mt-[6px] max-h-[280px] overflow-auto border border-hairline rounded-[var(--r-card)] bg-[var(--surface-sunken)] px-[10px] py-[8px]">
            <JsonTree :data="node.output" :expand-depth="2" />
          </div>
        </template>

        <p v-else class="m-0 rounded-[var(--r-card)] border border-dashed border-hairline px-[12px] py-[10px] text-[11px] text-3">
          上游节点尚未成功运行，先在项目画布上跑一次。
        </p>
      </section>
    </div>
  </aside>
</template>
