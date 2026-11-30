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
import { useI18n } from 'vue-i18n'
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
  /** 该节点输出是否已钉住（方案 A「节点钉住输出」）：测试运行跳过真实执行、用钉住数据喂下游 */
  pinned?: boolean
  /** 条件节点本次运行实际走出的出口（输出形如 {true:…}/{false:…}）；null = 尚无运行数据 */
  branch?: 'true' | 'false' | null
}

const props = defineProps<NodeProps<ProjectNodeData>>()

const { t } = useI18n()

const TYPE_META: Record<WorkflowType, { labelKey: string; icon: IconName }> = {
  page: { labelKey: 'project.nodeCard.kindPage', icon: 'globe' },
  http: { labelKey: 'project.nodeCard.kindHttp', icon: 'arrow-right-arrow-left' },
  script: { labelKey: 'project.nodeCard.kindScript', icon: 'code' }
}

const STATUS_KEY: Record<NodeStatus, string> = {
  pending: 'project.nodeCard.stPending',
  running: 'project.nodeCard.stRunning',
  success: 'project.nodeCard.stSuccess',
  failed: 'project.nodeCard.stFailed',
  skipped: 'project.nodeCard.stSkipped',
  paused: 'project.nodeCard.stPaused'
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
    return port ? `${port.label} · ${PORT_TYPE_LABEL[port.dataType]}` : t('project.nodeCard.output')
  }
  return t('project.nodeCard.outMulti', { count: ports.length, port: outPort.value?.label })
})

const typeMeta = computed(() => {
  if (state.value.kind === 'control') {
    return state.value.control?.type === 'if'
      ? { label: t('project.nodeCard.kindIf'), icon: 'share-alt' as IconName }
      : { label: t('project.nodeCard.kindLoop'), icon: 'sync' as IconName }
  }
  if (state.value.kind === 'project') {
    return { label: t('project.nodeCard.kindProject'), icon: 'sitemap' as IconName }
  }
  const meta = state.value.type ? TYPE_META[state.value.type] : null
  return meta
    ? { label: t(meta.labelKey), icon: meta.icon }
    : { label: t('project.nodeCard.kindMissing'), icon: 'exclamation-triangle' as IconName }
})

/** 循环节点：循环体内部步骤数（画布卡上直接可见「装了几个步骤」） */
const bodyCount = computed(() => state.value.control?.body?.nodes.length ?? 0)

const summary = computed(() => {
  if (state.value.kind === 'control') {
    const control = state.value.control
    if (control?.type === 'if') {
      return control.expression?.trim() ? control.expression : t('project.nodeCard.exprMissing')
    }
    const items = control?.items?.trim() || 'input'
    return t('project.nodeCard.loopSummary', { items, count: bodyCount.value })
  }
  if (state.value.kind === 'project') {
    return state.value.projectId ? t('project.nodeCard.projectNested') : t('project.nodeCard.projectLost')
  }
  const workflow = state.value.workflow
  if (!workflow) return t('project.nodeCard.workflowDeleted')
  if (workflow.targetUrl) return workflow.targetUrl
  const first = workflow.draft.nodes[0]
  const url = first?.config?.url
  if (typeof url === 'string' && url) return url
  return t('project.nodeCard.steps', { count: workflow.draft.nodes.length })
})

/** 「编辑循环体」回调由画布视图注入：循环节点双击 / 按钮进入内部子画布 */
const openBody = inject<((nodeKey: string) => void) | null>('project:open-body', null)
const canOpenBody = computed(() => state.value.kind === 'control' && state.value.control?.type === 'for' && !!openBody)

/** 「编辑工作流」回调由画布 / 循环体编辑器注入：卡片上的编辑图标进入该工作流编辑页 */
const editNode = inject<((nodeKey: string) => void) | null>('project:edit-node', null)
const canEditNode = computed(() => state.value.kind === 'workflow' && !!editNode)

/**
 * 「钉住输出」回调只由主画布注入（循环体子画布里的节点是工作流内部步骤，
 * 钉住按画布顶层节点粒度生效，子画布不提供此能力）。
 */
const togglePin = inject<((nodeKey: string) => void) | null>('project:toggle-pin', null)
const pinned = computed(() => !!props.data.pinned)
const pinTitle = computed(() =>
  pinned.value
    ? t('project.nodeCard.unpinTitle')
    : t('project.nodeCard.pinTitle')
)

/** 条件节点双出口：true 在上、false 在下，连线时记录 sourceHandle 作为引擎路由 */
const isIf = computed(() => state.value.kind === 'control' && state.value.control?.type === 'if')

/**
 * 本次运行实际走出的分支：引擎条件节点成功输出形如 {true:…} 或 {false:…}。
 * 有数据时「是/否」标签与出口锚点按实际走向着色（走否时「是」不再误导性发绿）；
 * 尚无运行数据时保持静态提示（是=绿、否=灰，标注「满足走这条」的连线语义）。
 */
const branch = computed(() => props.data.branch ?? null)
const trueHit = computed(() => branch.value !== 'false')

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
        :title="t('project.nodeCard.runToHere')"
        @click.stop="runProject?.(state.nodeKey)"
      />
      <!-- 循环节点：进入循环体编辑 -->
      <UiIconButton
        v-if="canOpenBody"
        icon="pencil"
        size="sm"
        variant="ghost"
        class="opacity-0 transition-opacity duration-[var(--t-fast)] focus-visible:opacity-100 group-hover:opacity-100"
        :title="t('project.nodeCard.editBodyTitle')"
        @click.stop="openBody?.(state.nodeKey)"
      />
      <!-- 循环体内工作流卡：编辑入口只挂在图标上，点卡片不再进入编辑 -->
      <UiIconButton
        v-if="canEditNode"
        icon="pencil"
        size="sm"
        variant="ghost"
        class="opacity-0 transition-opacity duration-[var(--t-fast)] focus-visible:opacity-100 group-hover:opacity-100"
        :title="t('project.nodeCard.editWorkflowTitle')"
        @click.stop="editNode?.(state.nodeKey)"
      />
      <!-- 钉住输出（方案 A）：主画布才有；已钉住时常显填充图钉，未钉住悬浮出现 -->
      <UiIconButton
        v-if="togglePin"
        :icon="pinned ? 'bookmark-fill' : 'bookmark'"
        size="sm"
        variant="ghost"
        class="transition-opacity duration-[var(--t-fast)] focus-visible:opacity-100"
        :class="pinned ? '!text-[var(--state-warning-text)] opacity-100' : 'opacity-0 group-hover:opacity-100'"
        :title="pinTitle"
        @click.stop="togglePin(state.nodeKey)"
      />
    </header>

    <div class="min-w-0 overflow-hidden">
      <UiMono :text="summary" :size="10.5" />
    </div>

    <div class="flex items-center gap-[6px]">
      <span
        class="font-[var(--font-mono)] text-[9.5px]"
        :class="STATUS_TEXT_CLASS[data.status] ?? 'text-3'"
      >{{ t(STATUS_KEY[data.status]) }}</span>
      <!-- 钉住徽标：常态可见，让「这次运行没真跑它」一眼可辨 -->
      <span
        v-if="pinned"
        class="inline-flex h-[16px] items-center gap-[3px] rounded-[var(--r-chip)] bg-[var(--state-warning-tint)] px-[5px] text-[9.5px] font-500 leading-[16px] text-[var(--state-warning-text)]"
        :title="t('project.nodeCard.pinnedTitle')"
      >
        <UiIcon name="bookmark-fill" class="text-[9px]" />
        {{ t('project.nodeCard.pinnedBadge') }}
      </span>
    </div>

    <!-- 失败：红框 + 红色感叹号徽标 + 原因（验收硬性要求） -->
    <div v-if="failed" class="flex flex-col gap-[4px] rounded-[var(--r-inner)] bg-[var(--state-danger-soft)] px-[7px] py-[6px]">
      <span class="inline-flex h-[18px] items-center gap-[4px] self-start rounded-full bg-[var(--state-danger)] px-[6px] text-[10.5px] font-600 text-white">
        <UiIcon name="exclamation-circle" />
        {{ t('project.nodeCard.stFailed') }}
      </span>
      <span
        class="overflow-hidden text-[10px] leading-[1.45] break-words text-[var(--state-danger-text)] [display:-webkit-box] [-webkit-line-clamp:3] [-webkit-box-orient:vertical]"
      >{{ data.error || t('project.nodeCard.failFallback') }}</span>
    </div>

    <!-- 输出锚点：条件节点双出口（满足在上 / 不满足在下）。本次运行走出的出口着绿、
         未走的退灰；尚无运行数据时保持「是=绿」的静态连线语义提示 -->
    <template v-if="isIf">
      <Handle
        id="true"
        type="source"
        :position="Position.Right"
        class="!right-[-5px] !top-[38%] !h-[9px] !w-[9px] !border-[var(--surface-panel)] !rounded-full"
        :class="trueHit
          ? '!bg-[var(--state-success)] hover:![box-shadow:0_0_8px_2px_color-mix(in_srgb,var(--state-success)_50%,transparent)]'
          : '!bg-[var(--text-tertiary)] hover:!bg-[var(--surface-inverse)]'"
        :title="t('project.nodeCard.branchTrueTitle')"
      />
      <Handle
        id="false"
        type="source"
        :position="Position.Right"
        class="!right-[-5px] !top-[68%] !h-[9px] !w-[9px] !border-[var(--surface-panel)] !rounded-full"
        :class="branch === 'false'
          ? '!bg-[var(--state-success)] hover:![box-shadow:0_0_8px_2px_color-mix(in_srgb,var(--state-success)_50%,transparent)]'
          : '!bg-[var(--text-tertiary)] hover:!bg-[var(--surface-inverse)]'"
        :title="t('project.nodeCard.branchFalseTitle')"
      />
      <span class="pointer-events-none absolute top-[38%] -translate-y-1/2 font-[var(--font-mono)] text-[8.5px]" :class="trueHit ? 'text-[var(--state-success)]' : 'text-3'" style="right: 7px">{{ t('project.nodeCard.branchYes') }}</span>
      <span class="pointer-events-none absolute top-[68%] -translate-y-1/2 font-[var(--font-mono)] text-[8.5px]" :class="branch === 'false' ? 'text-[var(--state-success)]' : 'text-3'" style="right: 7px">{{ t('project.nodeCard.branchNo') }}</span>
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
