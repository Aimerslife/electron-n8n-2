<script setup lang="ts">
/**
 * 工作流编辑入口：按类型分发到三类编辑器。
 * M4（页面工作流）、M5（数据请求流）、M8（数据加工流）均已有专属编辑器。
 *
 * 带 `?project=<id>&node=<key>` 进入时（从编排画布的检查器跳转），
 * 右侧追加「上游数据」面板：显示直接上游节点的输出，字段可拖拽进输入框
 * 插入 {{run.x}} 引用（n8n 式数据接驳）。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'
import type { Workflow } from '@shared/types'
import { useWorkflowStore } from '@/stores/workflow'
import { releaseExprFocusTracker, useExprDrop } from '@/lib/expr-drop'
import UpstreamDataPanel from '@/components/editor/UpstreamDataPanel.vue'
import NodeInputPanel from '@/components/editor/NodeInputPanel.vue'
import SplitHandle from '@/components/shell/SplitHandle.vue'
import UiButton from '@/ui/UiButton.vue'
import UiEmpty from '@/ui/UiEmpty.vue'
import UiIcon from '@/ui/UiIcon.vue'
import ScriptEditorView from './editor/ScriptEditorView.vue'
import PageEditorView from './editor/PageEditorView.vue'
import HttpEditor from './editor/HttpEditor.vue'

const props = defineProps<{ id: string }>()
const { t } = useI18n()
const store = useWorkflowStore()
const route = useRoute()
const router = useRouter()
const workflow = ref<Workflow | null>(null)
const loading = ref(true)

/**
 * 「本节点收取」面板的引用根（v19 语义：input=工作流入参全局数据，run=最近一跳）：
 * 按选中节点有没有上游连线动态判断 ——
 *  - 没有入边：端口数据就是工作流入参本身（引擎对无上游端口喂 initialInput），
 *    全局数据应显示为 `input`；
 *  - 有入边：端口数据是上游输出 / 循环迭代项 → `run`；
 *  - 不在草稿图里的节点（项目画布循环体内部节点等）信息不足，保守用 `run`。
 */
const refRoot = computed<'run' | 'input'>(() => {
  const id = selectedNodeId.value
  const draft = workflow.value?.draft
  if (!id || !draft || !Array.isArray(draft.nodes)) return 'run'
  if (!draft.nodes.some((n) => n.id === id)) return 'run'
  const hasIncoming = Array.isArray(draft.edges) && draft.edges.some((e) => e.target === id)
  return hasIncoming ? 'run' : 'input'
})

/** 编排上下文：编辑的这条工作流在项目画布上对应的节点 */
const projectCtx = computed(() => {
  const projectId = route.query.project
  const nodeKey = route.query.node
  if (typeof projectId !== 'string' || typeof nodeKey !== 'string' || !projectId || !nodeKey) {
    return null
  }
  return { projectId, nodeKey }
})

const upstreamWidth = ref(280)
/** 上游数据面板收起态：宽度让给编辑器，右侧只留一条可点击展开的窄条 */
const upstreamCollapsed = ref(false)
/** 右侧下半块「本节点收取」的高度：往上拖变高（reverse，下停靠） */
const inputPaneHeight = ref(200)

/** 当前点中的画布节点（页面 / 脚本编辑器上报），驱动「本节点收取」面板 */
const selectedNodeId = ref<string | null>(null)
const selectedNodeName = ref('')

function onSelectNode(node: { id: string; name: string } | null): void {
  selectedNodeId.value = node?.id ?? null
  selectedNodeName.value = node?.name ?? ''
}

/**
 * 能否点选节点：页面 / 脚本编辑器会把选中的卡片上报，数据请求流是表格式配置、没有卡片概念。
 * 无编排上下文（从工作流库直接打开）时右侧只保留「本节点收取」面板，因此要用它做门槛。
 */
const canSelectNode = computed(
  () => workflow.value?.type === 'page' || workflow.value?.type === 'script'
)

/** 容器级拖拽落点：面板字段拖到编辑器任意输入框，在光标处插入 {{input.x}} / {{run.x}} */
const host = ref<HTMLElement | null>(null)
useExprDrop(() => host.value)

const loadError = ref('')
async function load(): Promise<void> {
  loading.value = true
  loadError.value = ''
  // 切换 id 时先清掉旧数据：加载失败还显示上一张工作流会让人以为路由没生效
  workflow.value = null
  try {
    workflow.value = await store.loadOne(props.id)
  } catch (error) {
    loadError.value = error instanceof Error ? error.message : String(error)
  } finally {
    loading.value = false
  }
}

onMounted(load)
watch(() => props.id, load)

/** 点击插入的焦点追踪随编辑器视图生命周期释放 */
onBeforeUnmount(releaseExprFocusTracker)
</script>

<template>
  <div v-if="loading" class="flex flex-1 items-center justify-center gap-[8px] text-[12px] text-3">
    <UiIcon name="spinner" class="animate-spin" />
    <span>{{ t('project.view.wfLoading') }}</span>
  </div>

  <div v-else-if="workflow" ref="host" class="flex flex-1 min-h-0 min-w-0">
    <div class="flex flex-1 min-w-0 min-h-0 flex-col">
      <ScriptEditorView
        v-if="workflow.type === 'script'"
        :workflow="workflow"
        @select-node="onSelectNode"
      />

      <PageEditorView
        v-else-if="workflow.type === 'page'"
        :workflow="workflow"
        @select-node="onSelectNode"
      />

      <HttpEditor v-else :workflow="workflow" />
    </div>

    <template v-if="projectCtx">
      <!-- 收起态：窄条即展开入口，避免面板消失后无处可回 -->
      <button
        v-if="upstreamCollapsed"
        class="flex w-[26px] flex-none cursor-pointer flex-col items-center gap-[8px] border-l border-hairline py-[10px] text-3 surface-panel transition-colors duration-[var(--t-fast)] hover:text-1"
        :title="t('project.view.expandUpstream')"
        :aria-label="t('project.view.expandUpstream')"
        @click="upstreamCollapsed = false"
      >
        <UiIcon name="chevron-left" />
        <span class="text-[10px] tracking-[0.08em] [writing-mode:vertical-rl]">{{ t('project.view.upstreamLabel') }}</span>
      </button>

      <template v-else>
        <SplitHandle v-model="upstreamWidth" :min="240" :max="460" reverse />
        <!-- 右侧一栏：上半是编排层上游数据，下半是画布上点中节点自己的输入快照 -->
        <div
          class="flex flex-none flex-col min-h-0 border-l border-hairline surface-panel"
          :style="{ width: `${upstreamWidth}px` }"
        >
          <UpstreamDataPanel
            class="flex-1"
            :project-id="projectCtx.projectId"
            :node-key="projectCtx.nodeKey"
            @collapse="upstreamCollapsed = true"
          />
          <SplitHandle
            v-model="inputPaneHeight"
            orientation="horizontal"
            :min="120"
            :max="420"
            reverse
          />
          <NodeInputPanel
            :style="{ height: `${inputPaneHeight}px` }"
            :project-id="projectCtx.projectId"
            :workflow-id="props.id"
            :node-id="selectedNodeId"
            :node-name="selectedNodeName"
            :ref-root="refRoot"
          />
        </div>
      </template>
    </template>

    <!--
      没有编排上下文时（从工作流库或聊天页直接打开），上游数据无从谈起，
      但「这个节点本次收到了什么」依然成立 —— 右栏只放这一块，随点选卡片切换。
    -->
    <template v-else-if="canSelectNode">
      <SplitHandle v-model="upstreamWidth" :min="240" :max="460" reverse />
      <div
        class="flex flex-none flex-col min-h-0 border-l border-hairline surface-panel"
        :style="{ width: `${upstreamWidth}px` }"
      >
        <NodeInputPanel
          class="h-full"
          :project-id="null"
          :workflow-id="props.id"
          :node-id="selectedNodeId"
          :node-name="selectedNodeName"
          :ref-root="refRoot"
        />
      </div>
    </template>
  </div>

  <!-- 找不到工作流时必须给出明确出口，否则用户只会看到一个空白页 -->
  <div v-else class="flex flex-1 items-center justify-center">
    <UiEmpty
      :icon="loadError ? 'exclamation-circle' : 'question-circle'"
      :title="t('project.view.wfNotFoundTitle')"
      :description="loadError || t('project.view.notFoundDesc')"
    >
      <UiButton v-if="loadError" variant="secondary" icon="refresh" @click="load()">{{ t('common.retry') }}</UiButton>
      <UiButton variant="primary" icon="grid-2" @click="router.push('/workspace')">
        {{ t('project.view.backToWorkspace') }}
      </UiButton>
    </UiEmpty>
  </div>
</template>
