<script setup lang="ts">
/**
 * Vue Flow 自定义节点卡：左边缘 3px 状态竖条 + 类型胶囊 + 选择器摘要。
 * 两层视觉语义：运行状态色只出现在竖条/描边/状态文字上；动作类别色只出现在
 * 图标砖、类型文字与极淡的卡片底晕上。两者不共用同一个色块，避免语义打架。
 *
 * 类别色通过内联的 --cat 变量下发（8 个 .cat-* 类在 UnoCSS 里没有意义），
 * 状态差异用静态类名表表达，避免 `st-${status}` 这类拼接。
 */
import { Handle, Position, type NodeProps } from '@vue-flow/core'
import type { NodeStatus, WorkflowNode } from '@shared/types'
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
}

const props = defineProps<NodeProps<FlowNodeData>>()

const inputPorts = computed(() => props.data.node.inputs ?? [])
const outputPorts = computed(() => props.data.node.outputs ?? [])

/** 多个端口沿节点右侧均匀分布，单端口自然落在垂直中点 */
const portTop = (index: number, total: number): string => `${((index + 1) / (total + 1)) * 100}%`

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

const cardStyle = computed(() => ({ '--cat': CAT_VAR[category.value] }))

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
</script>

<template>
  <div
    class="relative flex w-[210px] flex-col gap-[5px] border border-hairline rounded-[var(--r-card)] pb-[8px] pl-[13px] pr-[10px] pt-[8px] shadow-[var(--shadow-1)] transition-[box-shadow,border-color] duration-[var(--t-fast)] hover:shadow-[var(--shadow-2)] [background:linear-gradient(color-mix(in_srgb,var(--cat)_5%,transparent),color-mix(in_srgb,var(--cat)_2%,transparent)),var(--surface-panel)]"
    :class="[BORDER_CLASS[data.status], data.active && 'outline-2 outline-[var(--ring-contrast)] [outline-offset:-2px] shadow-[var(--shadow-float)]']"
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
        class="!h-[9px] !w-[9px] !border-[var(--surface-panel)] !rounded-full !bg-[var(--text-tertiary)] !right-[-5px] hover:!bg-[var(--surface-inverse)]"
        :title="port.label"
      />
      <!--
        多出口节点（登录状态检测 / 条件分支 / 循环）必须把出口名写在画布上：
        两个锚点长得一模一样，只靠 hover 的 title 根本分不清该连哪一条。
      -->
      <span
        v-for="(port, index) in outputPorts.length > 1 ? outputPorts : []"
        :key="`out-label-${port.key}`"
        class="pointer-events-none absolute right-[-14px] z-[2] translate-x-full -translate-y-1/2 whitespace-nowrap rounded-full border border-hairline bg-surface px-[5px] py-[2px] text-[10px] leading-none text-2"
        :style="{ top: portTop(index, outputPorts.length) }"
      >
        {{ port.label }}
      </span>
    </template>

    <header class="flex items-center gap-[6px]">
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
    <footer class="flex items-center justify-between gap-[6px]">
      <span class="font-[var(--font-mono)] text-[11px] [color:color-mix(in_srgb,var(--cat)_62%,var(--text-secondary))]">{{ data.node.type }}</span>
      <span
        class="font-[var(--font-mono)] text-[11px]"
        :class="STATUS_TEXT_CLASS[data.status] ?? 'text-3'"
      >{{ STATUS_LABEL[data.status] }}</span>
    </footer>
  </div>
</template>
