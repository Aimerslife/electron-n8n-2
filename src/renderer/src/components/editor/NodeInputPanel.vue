<script setup lang="ts">
/**
 * 本节点收取：画布上被点中的那个节点，在最近一次运行里「真正拿到手」的输入数据。
 *
 * 数据来源是运行事件流里的 node:start —— 引擎在进入节点前把端口输入快照塞进
 * `payload.inputs` 并随事件落库，所以这里看到的是引擎实际喂进去的东西：
 * 被 sourceHandle 收窄后的值、多条边汇合成的数组、循环体首节点的迭代项。
 * 与上面的「上游数据」互补：那块是编排画布上游节点的完整输出（整条工作流的入参），
 * 这块是工作流内部某个节点的端口数据，会随点选卡片切换。
 */
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { RunNodeEvent, RunRecord } from '@shared/types'
import { api } from '@/lib/api'
import { useRunStore } from '@/stores/run'
import { EXPR_MIME, SCRIPT_EXPR_MIME, clickInsertOrCopy, flattenFields } from '@/lib/expr-drop'
import { useUiStore } from '@/stores/ui'
import JsonTree from '@/components/common/JsonTree.vue'
import JsonTableDialog from '@/components/common/JsonTableDialog.vue'
import { hasTableData } from '@/lib/table-view'
import UiEmpty from '@/ui/UiEmpty.vue'
import UiIcon from '@/ui/UiIcon.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiButton from '@/ui/UiButton.vue'

const props = defineProps<{
  /** 编排上下文：项目也跑过这个工作流时，两边的运行记录一起参与「谁更近」的判断 */
  projectId: string | null
  workflowId: string
  /** 当前选中的工作流内部节点（循环体节点用内部节点自己的 id） */
  nodeId: string | null
  nodeName: string
  /**
   * 端口数据在模板里的引用根：有入边（上游喂入）为 `run`，
   * 无入边（端口=工作流入参）为 `input`。缺省 `run`。
   */
  refRoot?: 'run' | 'input'
}>()

/** 输入端口的引用根 */
const dataRoot = computed(() => props.refRoot ?? 'run')
const { t } = useI18n()
/** 工作流入参的引用根（与 dataRoot 互为反向） */
const globalRoot = computed(() => (dataRoot.value === 'run' ? 'input' : 'run'))
/** 提示里要显示的字面量占位符（模板直接写 `{{...}}` 会被解析，用插值渲染） */
const dataHint = computed(() => `{{${dataRoot.value}.x}}`)
const globalHint = computed(() => `{{${globalRoot.value}.x}}`)
const varsHint = computed(() => '{{vars.x}}')
const globalLabel = computed(() => (dataRoot.value === 'run' ? t('editor.nodeInput.runInputLabel') : t('editor.nodeInput.prevNodeData')))

/**
 * 「本次输入」的语义描述随引用根变化：
 *  - run：端口数据是上游喂来的（上游输出 / 循环迭代项）；
 *  - input：节点没有上游连线，端口数据就是工作流入参本身（全局数据）。
 */
const dataDesc = computed(() => (dataRoot.value === 'run' ? t('editor.nodeInput.runInputDesc') : t('editor.nodeInput.canvasInputDesc')))

type PanelState = 'idle' | 'loading' | 'no-run' | 'no-event' | 'no-data' | 'ready'

const state = ref<PanelState>('idle')
const inputs = ref<Record<string, unknown> | null>(null)
const runLabel = ref('')
/**
 * 本次产出（该节点执行结果）：面板叫「收取」，但用户很容易把输入当成结果——
 * 例如 browser.extract 的输入是上一个节点 goto 的 url，看着就像「提取到了网址」。
 * 这里把产出单独列一段，输入/产出各归各位。
 */
const output = ref<unknown>(null)
const hasOutput = ref(false)

type RunDetailLike = {
  events: RunNodeEvent[]
  record: RunRecord & { context?: unknown }
}

/**
 * 取该节点的产出：优先运行记录里的完整 nodeOutputs（循环体内节点是
 * `循环节点//内部节点` 复合键，按后缀匹配），退到 success 事件里的快照。
 */
function outputOfRun(detail: RunDetailLike, nodeId: string): { found: boolean; value: unknown } {
  const context = detail.record.context as { nodeOutputs?: Record<string, unknown> } | null
  const outputs = context?.nodeOutputs ?? {}
  if (nodeId in outputs) return { found: true, value: outputs[nodeId] }
  const composite = Object.keys(outputs).find((key) => key.endsWith(`//${nodeId}`))
  if (composite) return { found: true, value: outputs[composite] }
  for (let index = detail.events.length - 1; index >= 0; index -= 1) {
    const event = detail.events[index]
    if (event.nodeKey !== nodeId) continue
    if (event.event === 'success') return { found: true, value: event.payload }
  }
  return { found: false, value: null }
}

/**
 * 端口 → 字段行：`inputs` 的键是端口名（多为 input），路径按端口名重建。
 * 工作流内部节点间的端口数据用 `run` 根引用（本节点最近的数据）；
 * 画布上游传入的全局数据走 `input` 根（见上游数据面板与 template.ts 语义）。
 */
const ports = computed(() => {
  const rows: { port: string; fields: ReturnType<typeof flattenFields> }[] = []
  for (const [port, value] of Object.entries(inputs.value ?? {})) {
    rows.push({ port, fields: flattenFields(value, port === 'input' ? dataRoot.value : port) })
  }
  return rows
})

const fields = computed(() => ports.value.flatMap((row) => row.fields))

const fieldCount = computed(() => fields.value.length)

/**
 * 取「更近的一次运行」：该工作流自己的运行（编辑器里的测试运行 / 直接调用）
 * 与它所在项目的运行都可能命中同一个节点 —— 谁更近用谁，否则会出现
 * 「刚在编辑器里跑完，面板还显示上周项目那次」的错位。
 */
async function resolveRunIds(): Promise<string[]> {
  const candidates: RunRecord[] = []
  // isTest: null = 连测试运行一起查 —— 编辑器里点「测试运行」是这里最常用的数据来源，
  // 而 log:list 默认 isTest=false（排除测试运行），漏掉它这个面板会一直空着。
  const own = await api.log
    .list({ workflowId: props.workflowId, isTest: null, limit: 1 })
    .catch(() => null)
  if (own?.items?.[0]) candidates.push(own.items[0])
  if (props.projectId) {
    const projectRuns = await api.log
      .list({ projectId: props.projectId, isTest: null, limit: 1 })
      .catch(() => null)
    if (projectRuns?.items?.[0]) candidates.push(projectRuns.items[0])
  }
  return candidates.sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1)).map((item) => item.id)
}

async function load(): Promise<void> {
  inputs.value = null
  runLabel.value = ''
  output.value = null
  hasOutput.value = false
  if (!props.nodeId) {
    state.value = 'idle'
    return
  }
  state.value = 'loading'
  try {
    const runIds = await resolveRunIds()
    if (!runIds.length) {
      state.value = 'no-run'
      return
    }

    /**
     * 按「新 → 旧」逐个试：项目运行记录里不一定带内层工作流节点的事件
     * （编排层只落自己的节点），这时退到该工作流自己上一次运行，而不是报「没执行」。
     */
    for (const runId of runIds) {
      const detail = await api.log.detail(runId).catch(() => null)
      if (!detail) continue

      // 取最后一条 start：循环体会对同一节点反复 start，最后一轮比第一轮更有参考价值
      let hit: RunNodeEvent | null = null
      for (let index = detail.events.length - 1; index >= 0; index -= 1) {
        const event = detail.events[index]
        if (event.nodeKey === props.nodeId && event.event === 'start') {
          hit = event
          break
        }
      }
      if (!hit) continue

      runLabel.value = `${new Date(detail.record.startedAt).toLocaleString()}${
        detail.record.isTest ? t('editor.nodeInput.testRunTag') : ''
      }`
      const produced = outputOfRun(detail as unknown as RunDetailLike, props.nodeId)
      hasOutput.value = produced.found
      output.value = produced.value
      const payload = hit.payload as { inputs?: unknown } | null
      const snapshot = payload?.inputs
      if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
        inputs.value = {}
      } else {
        inputs.value = snapshot as Record<string, unknown>
      }
      state.value = fieldCount.value ? 'ready' : 'no-data'
      return
    }

    state.value = 'no-event'
  } finally {
    if (state.value === 'loading') state.value = 'idle'
  }
}

function onDragStart(event: DragEvent, path: string): void {
  const dt = event.dataTransfer
  if (!dt) return
  dt.setData('text/plain', `{{${path}}}`)
  dt.setData(EXPR_MIME, `{{${path}}}`)
  dt.setData(SCRIPT_EXPR_MIME, path)
  dt.effectAllowed = 'copy'
}

const ui = useUiStore()

/**
 * 字段行点击插入：插进编辑器里最近聚焦的输入框（拖拽之外的第二条路）。
 * 没有可插入目标时复制表达式并提示，保证点击总有结果。
 */
function onFieldClick(path: string): void {
  clickInsertOrCopy(path, (p) => ui.toast(t('editor.nodeInput.clickCopied', { path: p }), 'neutral'))
}

/* 完整数据 / 表格查看 */
const showRaw = ref(false)
const tableOpen = ref(false)
const tableTitle = ref('')
const tableData = ref<unknown>(null)

function openTable(): void {
  tableTitle.value = t('editor.nodeInput.receivedTitle', { name: props.nodeName || t('editor.nodeInput.thisNode') })
  tableData.value = inputs.value
  tableOpen.value = true
}

function openOutputTable(): void {
  tableTitle.value = t('editor.nodeInput.outputTitle', { name: props.nodeName || t('editor.nodeInput.thisNode') })
  tableData.value = output.value
  tableOpen.value = true
}

/**
 * 点卡片换节点就重读；跑完一次也重读（里程碑：运行结束后立刻能看到刚跑出来的数据）。
 * 只看 finished 长度而不是整条时间线，避免运行中每个节点事件都打一次日志查询。
 */
watch(
  () => [props.projectId, props.workflowId, props.nodeId],
  () => void load(),
  { immediate: true }
)

watch(
  () => useRunStore().finished.length,
  () => {
    // 收尾事件先于落库收尾，留一点余量再读
    if (props.nodeId) window.setTimeout(() => void load(), 300)
  }
)
</script>

<template>
  <aside class="flex flex-none flex-col min-h-0">
    <header
      class="flex h-[32px] flex-none items-center gap-[var(--pad-chip)] border-b border-hairline px-[var(--pad-panel-sm)] text-[11.5px] font-600 text-2"
    >
      <UiIcon name="inbox" />
      <span>{{ t('editor.nodeInput.title') }}</span>
      <span
        v-if="nodeName"
        class="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap text-[11px] font-400 text-3"
        :title="nodeName"
      >{{ nodeName }}</span>
      <div class="ml-auto flex flex-none items-center gap-[var(--pad-chip)]">
        <span v-if="state === 'loading'" class="font-[var(--font-mono)] text-[11px] font-400 text-3">{{ t('editor.nodeInput.reading') }}</span>
        <UiIconButton icon="refresh" size="xs" :title="t('editor.nodeInput.refresh')" @click="load" />
      </div>
    </header>

    <div class="flex-1 min-h-0 p-[var(--pad-panel-sm)] scroll-area">
      <i18n-t v-if="state === 'ready'" keypath="editor.nodeInput.readyIntro" tag="p" class="mb-[var(--pad-panel-sm)] text-[11px] leading-[1.55] text-3">
        <template #inputLabel>
          <strong class="text-2">{{ t('editor.nodeInput.currentInput', { hint: dataHint, desc: dataDesc }) }}</strong>
        </template>
        <template #notOutput>
          <strong class="text-2">{{ t('editor.nodeInput.notOutput') }}</strong>
        </template>
        <template #hintRef>
          <code class="font-[var(--font-mono)] text-[11px] text-2">{{ dataHint }}</code>
        </template>
        <template #globalLabel>{{ globalLabel }}</template>
        <template #globalRef>
          <code class="font-[var(--font-mono)] text-[11px] text-2">{{ globalHint }}</code>
        </template>
        <template #globalNote>
          <template v-if="dataRoot === 'run'">{{ t('editor.nodeInput.globalNote') }}</template>
        </template>
        <template #varsRef>
          <code class="font-[var(--font-mono)] text-[11px] text-2">{{ varsHint }}</code>
        </template>
      </i18n-t>

      <p v-if="state === 'loading'" class="m-0 text-[11px] text-3">{{ t('editor.nodeInput.loadingRun') }}</p>
      <UiEmpty
        v-else-if="state === 'idle'"
        compact
        icon="inbox"
        :title="t('editor.nodeInput.noSelectionTitle')"
        :description="t('editor.nodeInput.noSelectionDesc')"
      />
      <UiEmpty
        v-else-if="state === 'no-run'"
        compact
        icon="play-circle"
        :title="t('editor.nodeInput.noRunTitle')"
        :description="t('editor.nodeInput.noRunDesc')"
      />
      <UiEmpty
        v-else-if="state === 'no-event'"
        compact
        icon="ban"
        :title="t('editor.nodeInput.noEventTitle')"
        :description="t('editor.nodeInput.noEventDesc')"
      />
      <UiEmpty
        v-else-if="state === 'no-data' && !hasOutput"
        compact
        icon="inbox"
        :title="t('editor.nodeInput.noDataTitle')"
        :description="t('editor.nodeInput.noDataDesc')"
      />

      <template v-if="(state === 'ready' && inputs) || (state === 'no-data' && hasOutput)">
        <p v-if="state === 'no-data'" class="m-0 mb-[8px] text-[11px] text-3">
          {{ t('editor.nodeInput.noInputButOutput') }}
        </p>
        <template v-if="state === 'ready' && inputs">
          <div class="mb-[8px] flex items-center justify-between gap-[8px]">
            <span class="text-[11px] text-3">{{ t('editor.nodeInput.inputSection', { time: runLabel }) }}</span>
            <span class="flex-none rounded-[var(--r-xs)] bg-subtle px-[4px] py-[1px] text-[11px] font-600 leading-none text-3">
              {{ t('editor.nodeInput.fieldCount', { count: fieldCount }) }}
            </span>
          </div>

          <div
            v-for="field in fields"
            :key="field.path"
            class="flex cursor-pointer select-none items-center gap-[var(--pad-chip)] rounded-[var(--r-chip)] px-[var(--pad-chip)] py-[4px] text-[11px] hover:bg-subtle"
            draggable="true"
            tabindex="0"
            :title="t('editor.nodeInput.dragRefTitle', { path: field.path })"
            @click="onFieldClick(field.path)"
            @keydown.enter.prevent="onFieldClick(field.path)"
            @dragstart="onDragStart($event, field.path)"
          >
            <span class="max-w-[48%] flex-none overflow-hidden text-ellipsis whitespace-nowrap font-[var(--font-mono)] text-1">{{ field.path }}</span>
            <span class="flex-none text-[11px] text-3">{{ field.typeLabel }}</span>
            <span class="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap text-right text-[11px] text-3" :title="field.preview">{{ field.preview }}</span>
          </div>

          <div class="mt-[var(--pad-chip)] flex flex-wrap items-center gap-[var(--pad-chip)]">
            <UiButton variant="ghost" size="x-sm" @click="showRaw = !showRaw">
              {{ showRaw ? t('editor.nodeInput.collapseRaw') : t('editor.nodeInput.expandRaw') }}
            </UiButton>
            <UiButton v-if="hasTableData(inputs)" variant="ghost" size="x-sm" icon="grid-2" @click="openTable">
              {{ t('editor.nodeInput.tableView') }}
            </UiButton>
          </div>
          <div
            v-if="showRaw && inputs"
            class="mt-[var(--pad-chip)] max-h-[280px] overflow-auto border border-hairline rounded-[var(--r-card)] bg-[var(--surface-sunken)] px-[var(--pad-panel-sm)] py-[8px]"
          >
            <JsonTree :data="inputs" :expand-depth="2" />
          </div>
        </template>

        <!-- 本次产出：面板叫「收取」，用户很容易把输入当成结果（如提取节点的输入恰好是上一步的网址） -->
        <section class="mt-[var(--pad-row)] border-t pt-[var(--pad-panel-sm)] [border-color:var(--border-subtle)]">
          <div class="mb-[var(--pad-chip)] flex items-center justify-between gap-[8px]">
            <span class="text-[11px] font-600 text-1">{{ t('editor.nodeInput.outputSection') }}</span>
            <i18n-t keypath="editor.nodeInput.outputHint" tag="span" class="flex-none text-[11px] text-3">
              <template #ref>
                <code class="font-[var(--font-mono)] text-[11px] text-2">{{ dataHint }}</code>
              </template>
            </i18n-t>
          </div>
          <p v-if="!hasOutput" class="m-0 text-[11px] leading-[1.5] text-3">
            {{ t('editor.nodeInput.noOutput') }}
          </p>
          <template v-else>
            <div class="max-h-[240px] overflow-auto border border-hairline rounded-[var(--r-card)] bg-[var(--surface-sunken)] px-[var(--pad-panel-sm)] py-[8px]">
              <JsonTree :data="output" :expand-depth="2" />
            </div>
            <UiButton
              v-if="hasTableData(output)"
              class="mt-[var(--pad-chip)]"
              variant="ghost"
              size="x-sm"
              icon="grid-2"
              @click="openOutputTable"
            >
              {{ t('editor.nodeInput.tableView') }}
            </UiButton>
          </template>
        </section>
      </template>
    </div>

    <JsonTableDialog :open="tableOpen" :title="tableTitle" :data="tableData" @close="tableOpen = false" />
  </aside>
</template>
