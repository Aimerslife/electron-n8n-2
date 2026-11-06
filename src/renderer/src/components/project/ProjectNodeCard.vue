<script setup lang="ts">
/**
 * 编排画布节点卡：一个节点 = 一条被引用的工作流。
 *
 * 卡片只保留「身份 + 摘要 + 状态」三段，端口不写文字行：
 *  - 左右各一个连线锚点（n8n 式单点形态）：左点贴边、带荧光呼吸；右点挂在第一个输出端口上；
 *  - 连线传递上游**完整输出**（全部端口），引擎装配时剥离锚点标签（见 composeProjectGraph），
 *    端口明细看右侧检查器。
 *
 * 失败态是硬性验收项：**1px 红描边 + 红色感叹号徽标 + 卡片内直接给出失败原因**。
 *
 * 左缘状态色走内联的 --edge 变量（5 种状态各写一条 CSS 类在 UnoCSS 里没有意义），
 * 边缘内阴影 + 向左发散的荧光都由同一个变量消费；动画 keyframes 在 base.css 的全局层。
 */
import { computed, inject } from 'vue'
import { Handle, Position, type NodeProps } from '@vue-flow/core'
import type { NodeStatus, WorkflowType } from '@shared/types'
import { PORT_TYPE_LABEL } from '@shared/port'
import type { ProjectNodeState } from '@/stores/project'
import { nodeRunKey } from '@/lib/project-run'
import UiMono from '@/ui/UiMono.vue'
import UiIcon from '@/ui/UiIcon.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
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
  /** 循环体子画布中的卡片：显示「编辑」图标进入工作流（主画布点卡片是选中，不显示此按钮） */
  inBody?: boolean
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

/** 左缘状态色：边缘内阴影与荧光都消费这个变量 */
const EDGE: Record<NodeStatus, string> = {
  pending: 'var(--text-tertiary)',
  running: 'var(--state-running)',
  success: 'var(--state-success)',
  failed: 'var(--state-danger)',
  paused: 'var(--state-warning)',
  skipped: 'var(--text-tertiary)'
}

const BORDER_CLASS: Partial<Record<NodeStatus, string>> = {
  running: '!border-[var(--state-running)]',
  success: '!border-[var(--state-success)]',
  failed: '!border-[var(--state-danger)]'
}

/** 失败态要额外一圈红环；其余状态是「边缘色带 + 向外荧光」，skipped 只有基础阴影 */
const FAILED_SHADOW =
  '[box-shadow:0_0_0_1px_var(--state-danger),inset_3px_0_0_var(--edge),-6px_0_14px_-3px_color-mix(in_srgb,var(--edge)_55%,transparent)]'
const EDGE_SHADOW =
  '[box-shadow:var(--shadow-1),inset_3px_0_0_var(--edge),-6px_0_14px_-3px_color-mix(in_srgb,var(--edge)_50%,transparent)]'

/**
 * 选中荧光：贴边一圈蓝环 + 两层向外晕开的光（与选中连线同色系 --state-running）。
 * 内联 box-shadow 会整体顶掉 EDGE_SHADOW / FAILED_SHADOW，左缘状态色内阴影
 * （inset 3px）必须在这里补回，选中时左缘状态条不能消失。
 */
const SELECT_GLOW =
  '0 0 0 1px var(--state-running), inset 3px 0 0 var(--edge), 0 0 7px color-mix(in srgb, var(--state-running) 55%, transparent), 0 0 18px color-mix(in srgb, var(--state-running) 30%, transparent)'

const cardStyle = computed(() => {
  const style: Record<string, string> = { '--edge': EDGE[props.data.status] }
  if (props.data.active) style.boxShadow = SELECT_GLOW
  return style
})

const SNAP_TONE_CLASS: Record<'ok' | 'warn' | 'danger', string> = {
  ok: 'bg-subtle text-2',
  warn: 'bg-[var(--state-warning-tint)] text-[var(--state-warning-text)]',
  danger: 'bg-[var(--state-danger-tint)] text-[var(--state-danger-text)]'
}

const STATUS_TEXT_CLASS: Partial<Record<NodeStatus, string>> = {
  failed: 'text-[var(--state-danger)]',
  success: 'text-[var(--state-success)]',
  running: 'text-[var(--state-running)]'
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

const typeMeta = computed(() => {
  if (state.value.kind === 'control') {
    return state.value.control?.type === 'if'
      ? { label: '条件', icon: 'share-alt' as IconName }
      : { label: '循环', icon: 'sync' as IconName }
  }
  if (state.value.kind === 'project') {
    return { label: '子项目', icon: 'sitemap' as IconName }
  }
  return state.value.type
    ? TYPE_META[state.value.type]
    : { label: '缺失', icon: 'exclamation-triangle' as IconName }
})

/** 循环节点：循环体内部步骤数（画布卡上直接可见「装了几个步骤」） */
const bodyCount = computed(() => state.value.control?.body?.nodes.length ?? 0)

const summary = computed(() => {
  if (state.value.kind === 'control') {
    const control = state.value.control
    if (control?.type === 'if') {
      return control.expression?.trim() ? control.expression : '未配置条件表达式'
    }
    const items = control?.items?.trim() || 'input'
    return `迭代 ${items} · ${bodyCount.value} 个内部步骤`
  }
  if (state.value.kind === 'project') {
    return state.value.projectId ? '整体编排 · 嵌套执行' : '子项目引用已丢失'
  }
  const workflow = state.value.workflow
  if (!workflow) return '工作流已被删除，请移除该节点'
  if (workflow.targetUrl) return workflow.targetUrl
  const first = workflow.draft.nodes[0]
  const url = first?.config?.url
  if (typeof url === 'string' && url) return url
  return `${workflow.draft.nodes.length} 个步骤`
})

/** 「编辑循环体」回调由画布视图注入：循环节点双击 / 按钮进入内部子画布 */
const openBody = inject<((nodeKey: string) => void) | null>('project:open-body', null)
const canOpenBody = computed(() => state.value.kind === 'control' && state.value.control?.type === 'for' && !!openBody)

/** 「编辑工作流」回调由画布 / 循环体编辑器注入：卡片上的编辑图标进入该工作流编辑页 */
const editNode = inject<((nodeKey: string) => void) | null>('project:edit-node', null)
const canEditNode = computed(() => state.value.kind === 'workflow' && !!editNode)

/** 条件节点双出口：true 在上、false 在下，连线时记录 sourceHandle 作为引擎路由 */
const isIf = computed(() => state.value.kind === 'control' && state.value.control?.type === 'if')

/** 快照状态：已锁定版本 / 跟随草稿 / 快照失效（子项目没有快照概念） */
const snapshot = computed(() => {
  const current = state.value
  if (current.kind === 'project' || !current.workflow) return null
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
  <div
    class="group relative flex w-[236px] flex-col gap-[6px] border border-hairline rounded-[var(--r-card)] bg-surface pb-[9px] pl-[13px] pr-[10px] pt-[9px]"
    :class="[
      BORDER_CLASS[data.status],
      failed ? FAILED_SHADOW : data.status === 'skipped' ? 'shadow-[var(--shadow-1)]' : EDGE_SHADOW,
      data.status === 'running' && '[animation:fp-edge-glow_1.6s_ease-in-out_infinite]',
      state.kind === 'workflow' && !state.workflow && '!border-[var(--state-warning)]',
      state.kind === 'project' && !state.projectId && '!border-[var(--state-warning)]'
    ]"
    :style="cardStyle"
  >
    <!-- 输入锚点：单点贴左缘，荧光呼吸提示「数据从这里进来」 -->
    <Handle
      id="input"
      type="target"
      :position="Position.Left"
      class="!left-[-5px] !h-[10px] !w-[10px] !border-[var(--surface-panel)] !rounded-full !bg-[var(--state-running)] after:pointer-events-none after:absolute after:inset-[-3px] after:rounded-full after:bg-[var(--state-running)] after:opacity-30 after:content-[''] after:[animation:fp-port-glow_2.2s_ease-in-out_infinite] hover:!bg-[var(--state-running)] hover:![box-shadow:0_0_10px_2px_color-mix(in_srgb,var(--state-running)_55%,transparent)]"
    />

    <header class="flex items-center gap-[6px]">
      <span class="font-[var(--font-mono)] text-[10px] text-3">{{ data.index + 1 }}</span>
      <UiIcon :name="typeMeta.icon" class="text-[12px] text-2" />
      <span class="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap text-[12.5px] font-600 text-1" :title="state.name">{{ state.name }}</span>
      <span class="inline-flex h-[18px] flex-none items-center rounded-[var(--r-chip)] bg-subtle px-[6px] text-[10.5px] font-500 leading-[18px] text-2">{{ typeMeta.label }}</span>
      <!-- 运行按钮：悬浮卡片时出现，运行中常显转圈 -->
      <UiIconButton
        :icon="data.status === 'running' ? 'spinner' : 'play'"
        size="sm"
        variant="ghost"
        :icon-class="data.status === 'running' ? 'animate-spin' : ''"
        class="opacity-0 transition-opacity duration-[var(--t-fast)] focus-visible:opacity-100 group-hover:opacity-100"
        :class="data.status === 'running' && '!text-[var(--state-running)] opacity-100'"
        :disabled="data.status === 'running' || !runProject"
        title="执行到此节点为止（含全部上游），下游不执行"
        @click.stop="runProject?.(state.nodeKey)"
      />
      <!-- 循环节点：进入循环体编辑 -->
      <UiIconButton
        v-if="canOpenBody"
        icon="pencil"
        size="sm"
        variant="ghost"
        class="opacity-0 transition-opacity duration-[var(--t-fast)] focus-visible:opacity-100 group-hover:opacity-100"
        title="编辑循环体：把要逐项执行的步骤放进去"
        @click.stop="openBody?.(state.nodeKey)"
      />
      <!-- 循环体内工作流卡：编辑入口只挂在图标上，点卡片不再进入编辑 -->
      <UiIconButton
        v-if="canEditNode"
        icon="pencil"
        size="sm"
        variant="ghost"
        class="opacity-0 transition-opacity duration-[var(--t-fast)] focus-visible:opacity-100 group-hover:opacity-100"
        title="编辑此工作流"
        @click.stop="editNode?.(state.nodeKey)"
      />
    </header>

    <div class="min-w-0 overflow-hidden">
      <UiMono :text="summary" :size="10.5" />
    </div>

    <div class="flex items-center justify-between gap-[6px]">
      <span
        v-if="snapshot"
        class="inline-flex h-[17px] items-center rounded-[var(--r-chip)] px-[6px] text-[10px] font-500"
        :class="SNAP_TONE_CLASS[snapshot.tone]"
        :title="snapshot.hint"
      >
        {{ snapshot.text }}
      </span>
      <span
        class="font-[var(--font-mono)] text-[9.5px]"
        :class="STATUS_TEXT_CLASS[data.status] ?? 'text-3'"
      >{{ STATUS_LABEL[data.status] }}</span>
    </div>

    <!-- 失败：红框 + 红色感叹号徽标 + 原因（验收硬性要求） -->
    <div v-if="failed" class="flex flex-col gap-[4px] rounded-[var(--r-inner)] bg-[var(--state-danger-soft)] px-[7px] py-[6px]">
      <span class="inline-flex h-[18px] items-center gap-[4px] self-start rounded-full bg-[var(--state-danger)] px-[6px] text-[10.5px] font-600 text-white">
        <UiIcon name="exclamation-circle" />
        失败
      </span>
      <span
        class="overflow-hidden text-[10px] leading-[1.45] break-words text-[var(--state-danger-text)] [display:-webkit-box] [-webkit-line-clamp:3] [-webkit-box-orient:vertical]"
      >{{ data.error || '执行失败，点击查看错误堆栈与上下文快照' }}</span>
    </div>

    <!-- 输出锚点：条件节点双出口（满足在上 / 不满足在下，颜色区分）；其余单点 -->
    <template v-if="isIf">
      <Handle
        id="true"
        type="source"
        :position="Position.Right"
        class="!right-[-5px] !top-[38%] !h-[9px] !w-[9px] !border-[var(--surface-panel)] !rounded-full !bg-[var(--state-success)] hover:![box-shadow:0_0_8px_2px_color-mix(in_srgb,var(--state-success)_50%,transparent)]"
        title="满足：条件为真时走这条"
      />
      <Handle
        id="false"
        type="source"
        :position="Position.Right"
        class="!right-[-5px] !top-[68%] !h-[9px] !w-[9px] !border-[var(--surface-panel)] !rounded-full !bg-[var(--text-tertiary)] hover:!bg-[var(--surface-inverse)]"
        title="不满足：条件为假时走这条"
      />
      <span class="pointer-events-none absolute top-[38%] -translate-y-1/2 font-[var(--font-mono)] text-[8.5px] text-[var(--state-success)]" style="right: 7px">是</span>
      <span class="pointer-events-none absolute top-[68%] -translate-y-1/2 font-[var(--font-mono)] text-[8.5px] text-3" style="right: 7px">否</span>
    </template>
    <Handle
      v-else-if="outPort"
      :id="outPort.key"
      type="source"
      :position="Position.Right"
      class="!right-[-5px] !h-[9px] !w-[9px] !border-[var(--surface-panel)] !rounded-full !bg-[var(--text-tertiary)] hover:!bg-[var(--surface-inverse)]"
      :class="data.status === 'running' && '!bg-[var(--state-running)]'"
      :title="outTitle"
    />
  </div>
</template>
