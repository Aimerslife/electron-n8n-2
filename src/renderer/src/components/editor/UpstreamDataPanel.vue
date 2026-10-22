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

const props = defineProps<{
  projectId: string
  nodeKey: string
}>()

interface UpstreamNode {
  nodeKey: string
  name: string
  output: unknown
  hasRun: boolean
}

const loading = ref(true)
const upstreams = ref<UpstreamNode[]>([])
const noUpstream = ref(false)
const showRaw = ref<Record<string, boolean>>({})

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

    // 上游名字取被引用工作流名（面板独立于项目 store，这里自己拉详情）
    const names = await Promise.all(
      nodes.map((node) =>
        api.workflow
          .get(node.workflowId)
          .then((workflow: Workflow | null) => workflow?.name ?? '已删除的工作流')
          .catch(() => '已删除的工作流')
      )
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
        name: names[index],
        output: stripSidecar(raw),
        hasRun: node.nodeKey in outputs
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
  <aside class="upstream">
    <header class="head hairline-b">
      <UiIcon name="arrow-right-arrow-left" />
      <span>上游数据</span>
      <span v-if="loading" class="loading-tag mono">加载中…</span>
    </header>

    <div class="body scroll-area">
      <p class="hint">把字段拖到左侧输入框，插入 <code class="mono" v-pre>{{input.x}}</code> 引用；脚本里拖入为 <code class="mono">input.x</code>。</p>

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

      <section v-for="node in upstreams" :key="node.nodeKey" class="block">
        <div class="node-head">
          <span class="node-name" :title="node.name">{{ node.name }}</span>
          <span class="node-state" :class="node.hasRun ? 'ok' : 'none'">
            {{ node.hasRun ? '最近测试运行' : '无运行数据' }}
          </span>
        </div>

        <template v-if="node.hasRun">
          <div
            v-for="field in fieldsOf.get(node.nodeKey)"
            :key="field.path"
            class="field"
            draggable="true"
            :title="`拖到输入框引用 ${field.path}`"
            @dragstart="onDragStart($event, field.path)"
          >
            <span class="path mono">{{ field.path }}</span>
            <span class="type">{{ field.typeLabel }}</span>
            <span class="preview" :title="field.preview">{{ field.preview }}</span>
          </div>

          <button class="raw-toggle" @click="toggleRaw(node.nodeKey)">
            {{ showRaw[node.nodeKey] ? '收起完整数据' : '查看完整数据' }}
          </button>
          <div v-if="showRaw[node.nodeKey]" class="json-box">
            <JsonTree :data="node.output" :expand-depth="2" />
          </div>
        </template>

        <p v-else class="empty-run">上游节点尚未成功运行，先在项目画布上跑一次。</p>
      </section>
    </div>
  </aside>
</template>

<style scoped>
.upstream {
  display: flex;
  flex-direction: column;
  flex: none;
  min-height: 0;
  border-left: 1px solid var(--border-default);
  background: var(--surface-panel);
}

.head {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: none;
  height: 32px;
  padding: 0 10px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--text-secondary);
}

.loading-tag {
  margin-left: auto;
  font-weight: 400;
  font-size: 10px;
  color: var(--text-tertiary);
}

.body {
  flex: 1;
  min-height: 0;
  padding: 10px;
}

.hint {
  margin: 0 0 10px;
  font-size: 10.5px;
  line-height: 1.55;
  color: var(--text-tertiary);
}

.hint code {
  font-size: 10px;
  color: var(--text-secondary);
}

.block + .block {
  margin-top: 14px;
  padding-top: 12px;
  border-top: 1px solid var(--border-subtle);
}

.node-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
}

.node-name {
  min-width: 0;
  font-size: 11px;
  font-weight: 600;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.node-state {
  flex: none;
  font-size: 9.5px;
  color: var(--text-tertiary);
}

.node-state.ok {
  color: var(--state-success);
}

.field {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 6px;
  border-radius: var(--r-chip);
  font-size: 10.5px;
  cursor: grab;
  user-select: none;
}

.field:hover {
  background: var(--surface-chip);
}

.field:active {
  cursor: grabbing;
}

.grip {
  flex: none;
  font-size: 9px;
  color: var(--text-tertiary);
}

.path {
  flex: none;
  max-width: 55%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-primary);
}

.type {
  flex: none;
  font-size: 9px;
  color: var(--text-tertiary);
}

.preview {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: right;
  color: var(--text-tertiary);
  font-size: 9.5px;
}

.raw-toggle {
  margin-top: 6px;
  padding: 0;
  border: none;
  background: transparent;
  font-family: inherit;
  font-size: 10.5px;
  color: var(--text-tertiary);
  cursor: pointer;
}

.raw-toggle:hover {
  color: var(--text-primary);
}

.json-box {
  max-height: 280px;
  margin-top: 6px;
  padding: 8px 10px;
  border: 1px solid var(--border-default);
  border-radius: var(--r-card);
  background: var(--surface-sunken);
  overflow: auto;
}

.empty-run {
  margin: 0;
  padding: 10px 12px;
  border: 1px dashed var(--border-default);
  border-radius: var(--r-card);
  font-size: 11px;
  color: var(--text-tertiary);
}
</style>
