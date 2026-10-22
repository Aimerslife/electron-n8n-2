<script setup lang="ts">
/**
 * 工作流编辑入口：按类型分发到三类编辑器。
 * M4（页面工作流）、M5（数据请求流）、M8（数据加工流）均已有专属编辑器。
 *
 * 带 `?project=<id>&node=<key>` 进入时（从编排画布的检查器跳转），
 * 右侧追加「上游数据」面板：显示直接上游节点的输出，字段可拖拽进输入框
 * 插入 {{input.x}} 引用（n8n 式数据接驳）。
 */
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import type { Workflow } from '@shared/types'
import { useWorkflowStore } from '@/stores/workflow'
import { useExprDrop } from '@/lib/expr-drop'
import UpstreamDataPanel from '@/components/editor/UpstreamDataPanel.vue'
import SplitHandle from '@/components/shell/SplitHandle.vue'
import UiButton from '@/ui/UiButton.vue'
import UiEmpty from '@/ui/UiEmpty.vue'
import UiIcon from '@/ui/UiIcon.vue'
import ScriptEditorView from './editor/ScriptEditorView.vue'
import PageEditorView from './editor/PageEditorView.vue'
import HttpEditorView from './editor/HttpEditorView.vue'

const props = defineProps<{ id: string }>()
const store = useWorkflowStore()
const route = useRoute()
const router = useRouter()
const workflow = ref<Workflow | null>(null)
const loading = ref(true)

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

/** 容器级拖拽落点：面板字段拖到编辑器任意输入框，在光标处插入 {{input.x}} */
const host = ref<HTMLElement | null>(null)
useExprDrop(() => host.value)

async function load(): Promise<void> {
  loading.value = true
  try {
    workflow.value = await store.loadOne(props.id)
  } finally {
    loading.value = false
  }
}

onMounted(load)
watch(() => props.id, load)
</script>

<template>
  <div v-if="loading" class="loading">
    <UiIcon name="spinner" class="spin" />
    <span>加载工作流…</span>
  </div>

  <div v-else-if="workflow" ref="host" class="editor-host">
    <div class="editor-slot">
      <ScriptEditorView v-if="workflow.type === 'script'" :workflow="workflow" />

      <PageEditorView v-else-if="workflow.type === 'page'" :workflow="workflow" />

      <HttpEditorView v-else :workflow="workflow" />
    </div>

    <template v-if="projectCtx">
      <SplitHandle v-model="upstreamWidth" :min="240" :max="460" reverse />
      <UpstreamDataPanel
        :style="{ width: `${upstreamWidth}px` }"
        :project-id="projectCtx.projectId"
        :node-key="projectCtx.nodeKey"
      />
    </template>
  </div>

  <!-- 找不到工作流时必须给出明确出口，否则用户只会看到一个空白页 -->
  <div v-else class="not-found">
    <UiEmpty
      icon="question-circle"
      title="找不到这个工作流"
      description="它可能已被删除，或链接里的 ID 不正确。"
    >
      <UiButton variant="primary" icon="grid-2" @click="router.push('/workspace')">
        返回空间面板
      </UiButton>
    </UiEmpty>
  </div>
</template>

<style scoped>
/* 编排上下文进入时：编辑器占主区，上游数据面板贴右缘，中间可拖宽度 */
.editor-host {
  display: flex;
  flex: 1;
  min-height: 0;
  min-width: 0;
}

.editor-slot {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
}

.loading {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  flex: 1;
  font-size: 12px;
  color: var(--text-tertiary);
}

.spin {
  animation: spin 0.9s linear infinite;
}

.not-found {
  display: flex;
  align-items: center;
  justify-content: center;
  flex: 1;
  background: var(--surface-sunken);
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
