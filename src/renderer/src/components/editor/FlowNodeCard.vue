<script setup lang="ts">
/**
 * Vue Flow 自定义节点卡：左边缘 3px 状态竖条 + 类型胶囊 + 选择器摘要。
 * 两层视觉语义：运行状态色只出现在竖条/描边/状态文字上；动作类别色只出现在
 * 图标砖、类型文字与极淡的卡片底晕上。两者不共用同一个色块，避免语义打架。
 *
 * 类别色通过内联的 --cat 变量下发（8 个 .cat-* 类在 UnoCSS 里没有意义），
 * 状态差异用静态类名表表达，避免 `st-${status}` 这类拼接。
 */
import { inject } from 'vue'
import { Handle, Position, type NodeProps } from '@vue-flow/core'
import type { NodeStatus, WorkflowGraph, WorkflowNode } from '@shared/types'
import { getNodeSpec } from '@shared/node-spec'
import UiMono from '@/ui/UiMono.vue'
import UiIcon from '@/ui/UiIcon.vue'
import { useI18n } from 'vue-i18n'

/** 必须用 Vue Flow 的 NodeProps（而非自定义 props），否则 node-types 的类型不匹配 */
export interface FlowNodeData {
  node: WorkflowNode
  index: number
  status: NodeStatus
  active: boolean
  /** 可连线画布：只有条件分支这类多出口节点才需要用户手动接线 */
  editable?: boolean
  /** 本次运行实际命中的出口；未执行时为 null，出口保持灰色 */
  branch?: string | null
}

const props = defineProps<NodeProps<FlowNodeData>>()

/**
 * 连接点：优先用节点自带的端口（script 的 outputs 是用户可编辑的），空了回落到
 * 类型规格的默认值 —— 脚本/迁移直接写进图 JSON 的节点（历史数据、探针造数）常常
 * 没带端口字段，缺兜底时既没有连接点可拖，也没法和新节点连线。
 */
const nodeSpec = computed(() => getNodeSpec(props.data.node.type))
const inputPorts = computed(() => {
  const own = props.data.node.inputs
  return own && own.length ? own : (nodeSpec.value?.inputs ?? [])
})
const outputPorts = computed(() => {
  const own = props.data.node.outputs
  return own && own.length ? own : (nodeSpec.value?.outputs ?? [])
})

/** 多个端口沿节点右侧均匀分布，单端口自然落在垂直中点 */
const portTop = (index: number, total: number): string => `${((index + 1) / (total + 1)) * 100}%`

/**
 * 判断类节点：只有本次运行真正走出出口后才着色。
 * 命中存在/满足 → 绿；命中不存在/不满足 → 红；尚未执行 → 全灰。
 */
const BRANCH_PAIRS: Record<string, { success: string; failure: string }> = {
  'browser.exists': { success: 'yes', failure: 'no' },
  'browser.auth': { success: 'authed', failure: 'guest' },
  'flow.branch': { success: 'true', failure: 'false' }
}
type BranchTone = 'success' | 'failure' | 'idle'
function branchTone(key: string): BranchTone {
  const branch = props.data.branch
  if (!branch) return 'idle'
  const pair = BRANCH_PAIRS[props.data.node.type]
  if (!pair) return 'idle'
  if (branch === pair.success && key === pair.success) return 'success'
  if (branch === pair.failure && key === pair.failure) return 'failure'
  return 'idle'
}
function outputHandleClass(key: string): string {
  const tone = branchTone(key)
  if (tone === 'success') {
    return '!bg-[var(--state-success)] hover:![box-shadow:0_0_8px_2px_color-mix(in_srgb,var(--state-success)_50%,transparent)]'
  }
  if (tone === 'failure') {
    return '!bg-[var(--state-danger)] hover:![box-shadow:0_0_8px_2px_color-mix(in_srgb,var(--state-danger)_50%,transparent)]'
  }
  return '!bg-[var(--text-tertiary)] hover:!bg-[var(--surface-inverse)]'
}
function outputLabelClass(key: string): string {
  const tone = branchTone(key)
  if (tone === 'success') return '!border-[var(--state-success)] text-[var(--state-success)]'
  if (tone === 'failure') return '!border-[var(--state-danger)] text-[var(--state-danger)]'
  return 'text-2'
}

const STATUS_LABEL = computed<Record<NodeStatus, string>>(() => ({
  pending: t('project.status.pending'),
  running: t('project.status.running'),
  success: t('project.status.success'),
  failed: t('project.status.failed'),
  skipped: t('project.status.skipped'),
  paused: t('project.status.paused')
}))

const { t } = useI18n()

/**
 * 动作类别：决定图标砖、类型文字与卡片微底色的识别色（色值见 tokens.css 的 --node-cat-*）。
 * 左侧竖条继续表达「运行状态」，类别色只出现在图标 / 类型文字 / 底色上，两者互不抢占。
 */
type NodeCategory = 'nav' | 'interact' | 'input' | 'extract' | 'wait' | 'asset' | 'flow' | 'data'

const TYPE_CATEGORY: Record<string, NodeCategory> = {
  'browser.goto': 'nav',
  'browser.click': 'interact',
  'browser.hover': 'interact',
  'browser.fill': 'input',
  'browser.upload': 'input',
  'browser.check': 'extract',
  // 两个出口的控制流节点：按 flow 类别上色，和普通页面动作区分开
  'browser.exists': 'flow',
  'browser.auth': 'flow',
  'browser.extract': 'extract',
  'browser.wait': 'wait',
  'browser.screenshot': 'asset',
  'browser.download': 'asset',
  'flow.branch': 'flow',
  'flow.loop': 'flow',
  'flow.workflow': 'flow',
  'datasource.read': 'data',
  'script.js': 'data',
  'http.request': 'data'
}

function categoryOf(type: string): NodeCategory {
  if (TYPE_CATEGORY[type]) return TYPE_CATEGORY[type]
  // 兜底：新增节点类型不配表也有颜色，不至于掉回灰
  if (type.startsWith('browser.')) return 'interact'
  if (type.startsWith('flow.')) return 'flow'
  return 'data'
}

const category = computed(() => categoryOf(props.data.node.type))

/** 类别色变量：tokens.css 的 --node-cat-* 与类别一一对应 */
const CAT_VAR: Record<NodeCategory, string> = {
  nav: 'var(--node-cat-nav)',
  interact: 'var(--node-cat-interact)',
  input: 'var(--node-cat-input)',
  extract: 'var(--node-cat-extract)',
  wait: 'var(--node-cat-wait)',
  asset: 'var(--node-cat-asset)',
  flow: 'var(--node-cat-flow)',
  data: 'var(--node-cat-data)'
}

/**
 * 选中荧光：贴边一圈蓝环 + 两层向外晕开的光，与画布上选中连线的
 * drop-shadow 荧光同一色系（--state-running）。走内联 box-shadow：
 * 失败/运行中的 !border-* 状态描边类不该被选中态抢掉边框色。
 */
const SELECT_GLOW =
  '0 0 0 1px var(--state-running), 0 0 7px color-mix(in srgb, var(--state-running) 55%, transparent), 0 0 18px color-mix(in srgb, var(--state-running) 30%, transparent)'

const cardStyle = computed(() => {
  const style: Record<string, string> = { '--cat': CAT_VAR[category.value] }
  if (props.data.active) style.boxShadow = SELECT_GLOW
  return style
})

/** 左侧竖条 = 运行状态 */
const STRIPE_CLASS: Record<NodeStatus, string> = {
  running: 'bg-[var(--state-running)]',
  success: 'bg-[var(--state-success)]',
  failed: 'bg-[var(--state-danger)]',
  paused: 'bg-[var(--state-warning)]',
  skipped: 'bg-[var(--border-default)]',
  pending: 'bg-[var(--border-default)]'
}

/** 失败 / 运行中给整卡描边（失败态描边是文档硬性要求） */
const BORDER_CLASS: Partial<Record<NodeStatus, string>> = {
  failed: '!border-[var(--state-danger)]',
  running: '!border-[var(--state-running)]'
}

const STATUS_TEXT_CLASS: Partial<Record<NodeStatus, string>> = {
  failed: 'text-[var(--state-danger)]',
  success: 'text-[var(--state-success)]',
  running: 'text-[var(--state-running)]'
}

function spec() {
  return getNodeSpec(props.data.node.type)
}

function summary(): string {
  const config = props.data.node.config ?? {}
  const selector = config.selector
  if (typeof selector === 'string' && selector) return selector
  const url = config.url
  if (typeof url === 'string' && url) return url
  const code = config.code
  if (typeof code === 'string' && code) return code.split('\n')[0].slice(0, 60)
  return props.data.node.type
}

/* ---------------- 循环体入口 ---------------- */
/** 宿主（FlowPanel → 编辑器）下发的「打开循环体」命令；只读画布上没有这个命令 */
const openLoop = inject<(id: string) => void>('fp:open-loop', () => {})

/** 循环体步骤数：body 不铺在顶层画布上，卡片上必须自己说明里面有几个动作 */
const loopSteps = computed(() => {
  if (props.data.node.type !== 'flow.loop') return 0
  const body = props.data.node.config.body as Partial<WorkflowGraph> | undefined
  return Array.isArray(body?.nodes) ? body.nodes.length : 0
})
</script>

<template>
  <div
    class="relative flex w-[210px] flex-col gap-[5px] border border-hairline rounded-[var(--r-card)] bg-[var(--surface-panel)] pb-[8px] pl-[13px] pr-[var(--pad-panel-sm)] pt-[8px] transition-colors duration-[var(--t-fast)]"
    :class="[BORDER_CLASS[data.status]]"
    :style="cardStyle"
  >
    <span
      class="absolute inset-y-0 left-0 w-[3px] rounded-l-[var(--r-card)]"
      :class="STRIPE_CLASS[data.status]"
    />

    <!-- 连线锚点：只在可编辑画布上出现，只读视图保持干净的卡片 -->
    <template v-if="data.editable">
      <Handle
        v-for="(port, index) in inputPorts"
        :id="port.key"
        :key="`in-${port.key}`"
        type="target"
        :position="Position.Left"
        :style="{ top: portTop(index, inputPorts.length) }"
        class="!h-[9px] !w-[9px] !border-[var(--surface-panel)] !rounded-full !bg-[var(--text-tertiary)] !left-[-5px] hover:!bg-[var(--surface-inverse)]"
        :title="port.label"
      />
      <Handle
        v-for="(port, index) in outputPorts"
        :id="port.key"
        :key="`out-${port.key}`"
        type="source"
        :position="Position.Right"
        :style="{ top: portTop(index, outputPorts.length) }"
        class="!h-[9px] !w-[9px] !border-[var(--surface-panel)] !rounded-full !right-[-5px]"
        :class="outputHandleClass(port.key)"
        :title="port.label"
      />
      <!--
        多出口节点（登录状态检测 / 条件分支 / 循环）必须把出口名写在画布上：
        两个锚点长得一模一样，只靠 hover 的 title 根本分不清该连哪一条。
      -->
      <span
        v-for="(port, index) in outputPorts.length > 1 ? outputPorts : []"
        :key="`out-label-${port.key}`"
        class="pointer-events-none absolute right-[-14px] z-[2] translate-x-full -translate-y-1/2 whitespace-nowrap rounded-full border border-hairline bg-surface px-[5px] py-[2px] text-[11px] leading-none"
        :class="outputLabelClass(port.key)"
        :style="{ top: portTop(index, outputPorts.length) }"
      >
        {{ port.label }}
      </span>
    </template>

    <header class="flex items-center gap-[var(--pad-chip)]">
      <span class="font-[var(--font-mono)] text-[11px] text-3">{{ data.index + 1 }}</span>
      <span
        class="grid h-[18px] w-[18px] flex-none place-items-center rounded-[var(--r-chip)] text-[12px] [background:color-mix(in_srgb,var(--cat)_14%,transparent)] [color:color-mix(in_srgb,var(--cat)_90%,var(--text-primary))]"
      >
        <UiIcon :name="spec()?.icon ?? 'stop'" />
      </span>
      <span class="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap text-[12px] font-500 text-1">{{ data.node.name }}</span>
    </header>
    <div class="min-w-0 overflow-hidden">
      <UiMono :text="summary()" :size="10.5" />
    </div>

    <!-- 循环节点：步骤藏在 config.body 里，卡片上给一条明确的入口，否则看起来「什么都没配」 -->
    <button
      v-if="data.node.type === 'flow.loop'"
      type="button"
      class="nodrag loop-entry"
      :title="t('editor.flow.loopEntryHint')"
      @click.stop="openLoop(data.node.id)"
    >
      <UiIcon name="list" />
      <span class="loop-entry-label">
        {{ loopSteps ? t('editor.flow.loopSteps', { count: loopSteps }) : t('editor.flow.loopEmpty') }}
      </span>
      <span class="loop-entry-arrow">›</span>
    </button>

    <footer class="flex items-center justify-between gap-[var(--pad-chip)]">
      <span class="font-[var(--font-mono)] text-[11px] [color:color-mix(in_srgb,var(--cat)_62%,var(--text-secondary))]">{{ data.node.type }}</span>
      <span
        class="font-[var(--font-mono)] text-[11px]"
        :class="STATUS_TEXT_CLASS[data.status] ?? 'text-3'"
      >{{ STATUS_LABEL[data.status] }}</span>
    </footer>
  </div>
</template>

<style scoped>
/* 循环体入口：贴卡片底的一条轻按钮，别抢状态与类型那两行的视觉 */
.loop-entry {
  display: flex;
  align-items: center;
  gap: 4px;
  width: 100%;
  padding: 3px 6px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--r-chip);
  background: var(--surface-sunken);
  color: var(--text-secondary);
  font-size: 11px;
  line-height: 1.4;
  cursor: pointer;
  transition: border-color var(--t-fast), color var(--t-fast), background-color var(--t-fast);
}

.loop-entry:hover {
  border-color: var(--border-strong);
  background: var(--surface-panel);
  color: var(--text-primary);
}

.loop-entry-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-align: left;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.loop-entry-arrow {
  flex: none;
  color: var(--text-tertiary);
}
</style>
