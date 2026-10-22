<script setup lang="ts">
/**
 * 编排画布节点卡：一个节点 = 一条被引用的工作流。
 *
 * 卡片只保留「身份 + 摘要 + 状态」三段，端口不写文字行：
 *  - 左右各一个连线锚点（n8n 式单点形态）：左点贴边、带荧光呼吸；右点取第一个输出端口；
 *  - 多输出口时连线固定走首口（引擎对 sourceHandle 缺省同样回退首键），明细看右侧检查器。
 *
 * 失败态是硬性验收项：**1px 红描边 + 红色感叹号徽标 + 卡片内直接给出失败原因**。
 */
import { computed, inject } from 'vue'
import { Handle, Position, type NodeProps } from '@vue-flow/core'
import type { NodeStatus, WorkflowType } from '@shared/types'
import { PORT_TYPE_LABEL } from '@shared/port'
import type { ProjectNodeState } from '@/stores/project'
import { nodeRunKey } from '@/lib/project-run'
import UiMono from '@/ui/UiMono.vue'
import UiIcon from '@/ui/UiIcon.vue'
import type { IconName } from '@/ui/icons'

/** 必须用 Vue Flow 的 NodeProps（而非自定义 props），否则 node-types 的类型对不上 */
export interface ProjectNodeData {
  state: ProjectNodeState
  index: number
  status: NodeStatus
  /** 失败原因（来自本次运行的 node:failed 事件） */
  error?: string | null
  /** 是否被选中（画布侧维护，不用 Vue Flow 自带的选择态） */
  active?: boolean
}

const props = defineProps<NodeProps<ProjectNodeData>>()

const TYPE_META: Record<WorkflowType, { label: string; icon: IconName }> = {
  page: { label: '页面', icon: 'globe' },
  http: { label: '请求', icon: 'arrow-right-arrow-left' },
  script: { label: '加工', icon: 'code' }
}

const STATUS_LABEL: Record<NodeStatus, string> = {
  pending: '待执行',
  running: '运行中',
  success: '成功',
  failed: '失败',
  skipped: '已跳过',
  paused: '已暂停'
}

const state = computed(() => props.data.state)
const failed = computed(() => props.data.status === 'failed')
const runProject = inject(nodeRunKey, null)

/** 右侧单点锚点用第一个输出端口：引擎装配（runner）对 sourceHandle 缺省同样回退首键，语义一致 */
const outPort = computed(() => state.value.ports.outputs[0])

const outTitle = computed(() => {
  const ports = state.value.ports.outputs
  if (ports.length <= 1) {
    const port = outPort.value
    return port ? `${port.label} · ${PORT_TYPE_LABEL[port.dataType]}` : '输出'
  }
  return `${ports.length} 个输出口，默认从「${outPort.value?.label}」连线；全部端口见右侧检查器`
})

const typeMeta = computed(() =>
  state.value.type
    ? TYPE_META[state.value.type]
    : { label: '缺失', icon: 'exclamation-triangle' as IconName }
)

const summary = computed(() => {
  const workflow = state.value.workflow
  if (!workflow) return '工作流已被删除，请移除该节点'
  if (workflow.targetUrl) return workflow.targetUrl
  const first = workflow.draft.nodes[0]
  const url = first?.config?.url
  if (typeof url === 'string' && url) return url
  return `${workflow.draft.nodes.length} 个步骤`
})

/** 快照状态：已锁定版本 / 跟随草稿 / 快照失效 */
const snapshot = computed(() => {
  const current = state.value
  if (!current.workflow) return null
  if (!current.versionId) {
    return { text: '跟随草稿', tone: 'warn' as const, hint: '测试运行用草稿；发布项目时会锁定发布快照' }
  }
  if (current.pinnedVersion === null) {
    return { text: '快照失效', tone: 'danger' as const, hint: '锁定的发布版本已被删除，请重新发布项目' }
  }
  return {
    text: `快照 v${current.pinnedVersion}`,
    tone: current.draftBehind ? ('warn' as const) : ('ok' as const),
    hint: current.draftBehind ? '该工作流的草稿已更新，当前仍按锁定快照运行' : '正式运行锁定在该发布版本'
  }
})
</script>

<template>
  <div class="node" :class="[`st-${data.status}`, { missing: !state.workflow, active: data.active }]">
    <!-- 输入锚点：单点贴左缘，荧光呼吸提示「数据从这里进来」 -->
    <Handle id="input" type="target" :position="Position.Left" class="port-handle in-root" />

    <header class="head">
      <span class="index mono">{{ data.index + 1 }}</span>
      <span :class="typeMeta.icon" class="type-icon" />
      <span class="name" :title="state.name">{{ state.name }}</span>
      <span class="type-chip">{{ typeMeta.label }}</span>
      <button
        class="run-btn"
        :class="{ running: data.status === 'running' }"
        :disabled="data.status === 'running' || !runProject"
        title="执行到此节点为止（含全部上游），下游不执行"
        @click.stop="runProject?.(state.nodeKey)"
      >
        <UiIcon :name="data.status === 'running' ? 'spinner' : 'play'" :class="{ spin: data.status === 'running' }" />
      </button>
    </header>

    <div class="summary">
      <UiMono :text="summary" :size="10.5" />
    </div>

    <div class="meta">
      <span v-if="snapshot" class="snap" :class="`tone-${snapshot.tone}`" :title="snapshot.hint">
        {{ snapshot.text }}
      </span>
      <span class="status mono">{{ STATUS_LABEL[data.status] }}</span>
    </div>

    <!-- 失败：红框 + 红色感叹号徽标 + 原因（验收硬性要求） -->
    <div v-if="failed" class="fail">
      <span class="fail-badge">
        <UiIcon name="exclamation-circle" />
        失败
      </span>
      <span class="fail-msg">{{ data.error || '执行失败，点击查看错误堆栈与上下文快照' }}</span>
    </div>

    <!-- 输出锚点：单点（第一个输出端口），悬浮可看端口概况 -->
    <Handle
      v-if="outPort"
      :id="outPort.key"
      type="source"
      :position="Position.Right"
      class="port-handle out-root"
      :title="outTitle"
    />
  </div>
</template>

<style scoped>
.node {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: 236px;
  padding: 9px 10px 9px 13px;
  border: 1px solid var(--border-default);
  border-radius: var(--r-card);
  background: var(--surface-panel);
  box-shadow: var(--shadow-1);
}

/*
 * 左缘状态色：inset 内阴影色带直接画在卡片边缘上（不是独立竖线，圆角处严丝合缝贴合），
 * 并叠加一团向左发散的同色荧光（负 x 偏移的外阴影）——「边缘贴合 + 荧光」。
 * 颜色经 --edge 由各状态类下发。
 */
.st-pending,
.st-running,
.st-success,
.st-paused {
  box-shadow:
    var(--shadow-1),
    inset 3px 0 0 var(--edge),
    -6px 0 14px -3px color-mix(in srgb, var(--edge) 50%, transparent);
}

.st-pending {
  --edge: #94a3b8;
}

.st-running {
  --edge: var(--state-running);
  border-color: var(--state-running);
}

.st-success {
  --edge: var(--state-success);
  border-color: var(--state-success);
}

.st-paused {
  --edge: var(--state-warning);
}

/* 运行中：荧光呼吸，光晕一明一暗 */
.st-running {
  animation: edge-glow 1.6s ease-in-out infinite;
}

@keyframes edge-glow {
  0%,
  100% {
    box-shadow:
      var(--shadow-1),
      inset 3px 0 0 var(--edge),
      -4px 0 8px -3px color-mix(in srgb, var(--edge) 40%, transparent);
  }
  50% {
    box-shadow:
      var(--shadow-1),
      inset 3px 0 0 var(--edge),
      -9px 0 20px -2px color-mix(in srgb, var(--edge) 85%, transparent);
  }
}

/* 失败节点：1px 红描边（验收要求「红框」而不是染色底）+ 红色荧光 */
.st-failed {
  --edge: var(--state-danger);
  border-color: var(--state-danger);
  box-shadow:
    0 0 0 1px var(--state-danger),
    inset 3px 0 0 var(--edge),
    -6px 0 14px -3px color-mix(in srgb, var(--edge) 55%, transparent);
}

.node.missing {
  border-color: var(--state-warning);
}

/* 选中态用环形描边（Aura 的 focus ring 语义），不改底色、不覆盖状态色 */
.node.active {
  outline: 2px solid var(--ring-contrast);
  outline-offset: -2px;
}

.head {
  display: flex;
  align-items: center;
  gap: 6px;
}

.index {
  font-size: 10px;
  color: var(--text-tertiary);
}

.type-icon {
  font-size: 12px;
  color: var(--text-secondary);
}

.name {
  flex: 1;
  min-width: 0;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.type-chip {
  flex: none;
  height: 18px;
  padding: 0 6px;
  border-radius: var(--r-chip);
  background: var(--surface-chip);
  color: var(--text-secondary);
  font-size: 10.5px;
  font-weight: 500;
  line-height: 18px;
}

/* 运行按钮：悬浮卡片时出现，运行中常显转圈 */
.run-btn {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  margin-right: -4px;
  border: none;
  border-radius: var(--r-chip);
  background: transparent;
  color: var(--text-tertiary);
  font-size: 11px;
  cursor: pointer;
  opacity: 0;
  transition:
    opacity var(--t-fast) var(--ease),
    color var(--t-fast) var(--ease),
    background var(--t-fast) var(--ease);
}

.node:hover .run-btn,
.run-btn:focus-visible,
.run-btn.running {
  opacity: 1;
}

.run-btn:hover:not(:disabled) {
  background: var(--surface-chip);
  color: var(--text-primary);
}

.run-btn:disabled {
  cursor: default;
}

.run-btn.running {
  color: var(--state-running);
}

.spin {
  animation: spin 0.9s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

.summary {
  min-width: 0;
  overflow: hidden;
}

.meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.snap {
  display: inline-flex;
  align-items: center;
  height: 17px;
  padding: 0 6px;
  border-radius: var(--r-chip);
  font-size: 10px;
  font-weight: 500;
}

.snap.tone-ok {
  background: var(--surface-chip);
  color: var(--text-secondary);
}

/* 快照落后 / 未锁定：用警告对色提示，但不抢失败态的视觉优先级 */
.snap.tone-warn {
  background: var(--state-warning-tint);
  color: var(--state-warning-text);
}

.snap.tone-danger {
  background: var(--state-danger-tint);
  color: var(--state-danger-text);
}

.status {
  font-size: 9.5px;
  color: var(--text-tertiary);
}

.st-failed .status {
  color: var(--state-danger);
}
.st-success .status {
  color: var(--state-success);
}
.st-running .status {
  color: var(--state-running);
}

.fail {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 6px 7px;
  border-radius: var(--r-inner);
  background: var(--state-danger-soft);
}

.fail-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  align-self: flex-start;
  height: 18px;
  padding: 0 6px;
  border-radius: var(--r-pill);
  background: var(--state-danger);
  color: #ffffff;
  font-size: 10.5px;
  font-weight: 600;
}

.fail-msg {
  font-size: 10px;
  line-height: 1.45;
  color: var(--state-danger-text);
  word-break: break-word;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

/* Handle 锚点：贴卡片左右两缘，端口信息不占卡内空间 */
.port-handle {
  width: 9px;
  height: 9px;
  border: 1px solid var(--surface-panel);
  background: var(--text-tertiary);
  border-radius: var(--r-circle);
}

/*
 * 左侧输入锚点：中心压在卡片边线上（外径 10px，左右各突出一半），
 * 常驻蓝色 + 光晕呼吸 —— 「数据从这里进来」的入口暗示。
 */
.port-handle.in-root {
  left: -5px;
  width: 10px;
  height: 10px;
  background: var(--state-running);
}

.port-handle.in-root::after {
  content: '';
  position: absolute;
  inset: -3px;
  border-radius: var(--r-circle);
  background: var(--state-running);
  opacity: 0.3;
  animation: port-glow 2.2s ease-in-out infinite;
  pointer-events: none;
}

@keyframes port-glow {
  0%,
  100% {
    opacity: 0.22;
    transform: scale(1);
  }
  50% {
    opacity: 0.55;
    transform: scale(1.4);
  }
}

/* 右侧输出锚点：单点贴右缘、垂直居中（Vue Flow 对 Right 位置默认做 translateY 居中） */
.port-handle.out-root {
  right: -5px;
}

.st-running :deep(.port-handle) {
  background: var(--state-running);
}

.node :deep(.port-handle:hover) {
  background: var(--surface-inverse);
}

/* 左点 hover 保持蓝色、光晕增强（荧光入口不该 hover 变灰） */
.node :deep(.port-handle.in-root:hover) {
  background: var(--state-running);
  box-shadow: 0 0 10px 2px color-mix(in srgb, var(--state-running) 55%, transparent);
}
</style>
