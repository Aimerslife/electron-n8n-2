<script setup lang="ts">
/**
 * Vue Flow 自定义节点卡：左边缘 3px 状态竖条 + 类型胶囊 + 选择器摘要。
 * 两层视觉语义：运行状态色只出现在竖条/描边/状态文字上；动作类别色只出现在
 * 图标砖、类型文字与极淡的卡片底晕上。两者不共用同一个色块，避免语义打架。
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
    class="flow-node"
    :class="[`st-${data.status}`, `cat-${category}`, { active: data.active }]"
  >
    <span class="stripe" />

    <!-- 连线锚点：只在可编辑画布上出现，只读视图保持干净的卡片 -->
    <template v-if="data.editable">
      <Handle
        v-for="(port, index) in inputPorts"
        :id="port.key"
        :key="`in-${port.key}`"
        type="target"
        :position="Position.Left"
        :style="{ top: portTop(index, inputPorts.length) }"
        class="port-handle in"
        :title="port.label"
      />
      <Handle
        v-for="(port, index) in outputPorts"
        :id="port.key"
        :key="`out-${port.key}`"
        type="source"
        :position="Position.Right"
        :style="{ top: portTop(index, outputPorts.length) }"
        class="port-handle out"
        :title="port.label"
      />
      <!--
        多出口节点（登录状态检测 / 条件分支 / 循环）必须把出口名写在画布上：
        两个锚点长得一模一样，只靠 hover 的 title 根本分不清该连哪一条。
      -->
      <span
        v-for="(port, index) in outputPorts.length > 1 ? outputPorts : []"
        :key="`out-label-${port.key}`"
        class="port-label out"
        :style="{ top: portTop(index, outputPorts.length) }"
      >
        {{ port.label }}
      </span>
    </template>

    <header class="head">
      <span class="index mono">{{ data.index + 1 }}</span>
      <span class="icon-chip">
        <UiIcon :name="spec()?.icon ?? 'stop'" />
      </span>
      <span class="name">{{ data.node.name }}</span>
    </header>
    <div class="summary">
      <UiMono :text="summary()" :size="10.5" />
    </div>
    <footer class="foot">
      <span class="type mono">{{ data.node.type }}</span>
      <span class="status mono">{{ STATUS_LABEL[data.status] }}</span>
    </footer>
  </div>
</template>

<style scoped>
.flow-node {
  /* 类别识别色：每个 .cat-* 只负责改这个变量，其余样式统一消费它 */
  --cat: var(--node-cat-data);

  position: relative;
  display: flex;
  flex-direction: column;
  gap: 5px;
  width: 210px;
  padding: 8px 10px 8px 13px;
  border: 1px solid var(--border-default);
  border-radius: var(--r-card);
  /* 底晕极淡，只用来暗示类别，不参与状态表达 */
  background:
    linear-gradient(
      color-mix(in srgb, var(--cat) 5%, transparent),
      color-mix(in srgb, var(--cat) 2%, transparent)
    ),
    var(--surface-panel);
  box-shadow: var(--shadow-1);
  transition:
    box-shadow var(--t-fast) var(--ease),
    border-color var(--t-fast) var(--ease);
}

.flow-node:hover {
  box-shadow: var(--shadow-2);
}

/* ---- 类别色：只改 --cat，视觉由下方统一样式消费 ---- */
.cat-nav {
  --cat: var(--node-cat-nav);
}
.cat-interact {
  --cat: var(--node-cat-interact);
}
.cat-input {
  --cat: var(--node-cat-input);
}
.cat-extract {
  --cat: var(--node-cat-extract);
}
.cat-wait {
  --cat: var(--node-cat-wait);
}
.cat-asset {
  --cat: var(--node-cat-asset);
}
.cat-flow {
  --cat: var(--node-cat-flow);
}
.cat-data {
  --cat: var(--node-cat-data);
}

.stripe {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 3px;
  border-radius: var(--r-card) 0 0 var(--r-card);
  background: var(--text-tertiary);
}

/* 端口锚点：与项目画布同款 9px 圆点，贴在卡片左右边缘 */
.port-handle {
  width: 9px;
  height: 9px;
  border: 1px solid var(--surface-panel);
  border-radius: var(--r-circle);
  background: var(--text-tertiary);
  transition: background var(--t-fast) var(--ease);
}

.port-handle:hover {
  background: var(--surface-inverse);
}

.port-handle.in {
  left: -5px;
}

.port-handle.out {
  right: -5px;
}

/* 出口名：贴在锚点右侧的小胶囊，压在连线起点上但可读 */
.port-label {
  position: absolute;
  right: -14px;
  transform: translate(100%, -50%);
  padding: 2px 5px;
  border: 1px solid var(--border-default);
  border-radius: var(--r-pill);
  background: var(--surface-panel);
  color: var(--text-secondary);
  font-size: 10px;
  line-height: 1;
  white-space: nowrap;
  pointer-events: none;
  z-index: 2;
}

.flow-node.st-running .stripe {
  background: var(--state-running);
}
.flow-node.st-success .stripe {
  background: var(--state-success);
}
.flow-node.st-failed .stripe {
  background: var(--state-danger);
}
.flow-node.st-skipped .stripe,
.flow-node.st-pending .stripe {
  background: var(--border-default);
}
.flow-node.st-paused .stripe {
  background: var(--state-warning);
}

/* 失败节点：1px 红描边（文档硬性要求） */
.flow-node.st-failed {
  border-color: var(--state-danger);
}

.flow-node.st-running {
  border-color: var(--state-running);
}

.flow-node.active {
  outline: 2px solid var(--ring-contrast);
  outline-offset: -2px;
  box-shadow: var(--shadow-float);
}

.head {
  display: flex;
  align-items: center;
  gap: 6px;
}

.index {
  font-size: 11px;
  color: var(--text-tertiary);
}

/* 图标砖：类别色唯一的高饱和落点，比类型文字更容易被一眼扫到 */
.icon-chip {
  flex: none;
  display: grid;
  place-items: center;
  width: 18px;
  height: 18px;
  border-radius: var(--r-chip);
  background: color-mix(in srgb, var(--cat) 14%, transparent);
  color: color-mix(in srgb, var(--cat) 90%, var(--text-primary));
  font-size: 12px;
}

.name {
  flex: 1;
  min-width: 0;
  font-size: 12px;
  font-weight: 500;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.summary {
  min-width: 0;
  overflow: hidden;
}

.foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.type,
.status {
  font-size: 11px;
  color: var(--text-tertiary);
}

/* 类型文字带类别色，但降低饱和度，避免和图标砖抢注意力 */
.type {
  color: color-mix(in srgb, var(--cat) 62%, var(--text-secondary));
}

.flow-node.st-failed .status {
  color: var(--state-danger);
}
.flow-node.st-success .status {
  color: var(--state-success);
}
.flow-node.st-running .status {
  color: var(--state-running);
}
</style>
