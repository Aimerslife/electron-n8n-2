<template>
  <Teleport to="body">
    <Transition name="ai-slide">
      <aside
        v-if="open"
        class="fixed inset-y-0 right-0 z-[var(--z-aside)] flex w-[460px] flex-col border-l border-hairline bg-surface shadow-[var(--shadow-float)]"
      >
        <!-- 头部：标题 + 关闭 -->
        <header class="flex flex-none items-center gap-2 border-b border-hairline px-4 py-3">
          <UiIcon name="sparkles" class="text-2" />
          <div class="min-w-0 flex-1">
            <p class="text-1 m-0 text-sm font-600">{{ t('aiWorkflow.title') }}</p>
            <p v-if="isEditor" class="text-2 m-0 truncate text-[11px]">
              {{ t('aiWorkflow.editorSubtitle', { name: workflowName ?? '' }) }}
            </p>
            <p v-else class="text-2 m-0 truncate text-[11px]">{{ t('aiWorkflow.description') }}</p>
          </div>
          <!-- 模型快速选择：临时覆盖本次面板请求的模型（独立于聊天页的选择）；空 = 跟随设置默认 -->
          <div class="relative flex-none">
            <button
              class="panel-model-btn"
              :class="{ 'panel-model-btn--on': panelModelId }"
              type="button"
              :aria-label="t('aiWorkflow.modelTitle')"
              :title="t('aiWorkflow.modelTitle')"
              :disabled="pending"
              @click="panelMenuOpen = !panelMenuOpen"
            >
              <UiIcon name="microchip" size="13" />
              <span class="panel-model-btn__text">{{ panelModelLabel }}</span>
            </button>
            <div v-if="panelMenuOpen" class="panel-menu-mask" @click="panelMenuOpen = false" />
            <div v-if="panelMenuOpen" class="panel-menu" role="listbox">
              <p class="panel-menu__title m-0">{{ t('aiWorkflow.modelTitle') }}</p>
              <button
                v-for="m in panelModelItems"
                :key="m.id || '__default'"
                class="panel-menu__item"
                :class="{ 'panel-menu__item--on': panelModelId === m.id }"
                type="button"
                role="option"
                :aria-selected="panelModelId === m.id"
                @click="pickPanelModel(m.id)"
              >
                <span class="panel-menu__icon flex-none">
                  <UiIcon :name="m.id ? 'microchip' : 'sliders-h'" size="13" />
                </span>
                <span class="min-w-0">
                  <span class="panel-menu__label">{{ m.label }}</span>
                  <span v-if="m.sub" class="text-2 mt-0.5 block text-[11px] leading-snug">{{ m.sub }}</span>
                </span>
                <UiIcon
                  v-if="panelModelId === m.id"
                  name="check"
                  size="12"
                  class="panel-menu__check flex-none"
                />
              </button>
              <button class="panel-menu__item" type="button" @click="goSettings">
                <span class="panel-menu__icon flex-none"><UiIcon name="sliders-h" size="13" /></span>
                <span class="min-w-0">
                  <span class="panel-menu__label">{{ t('aiWorkflow.modelManage') }}</span>
                </span>
              </button>
            </div>
          </div>
          <UiIconButton icon="times" size="sm" :aria-label="t('common.close')" @click="emit('close')" />
        </header>

        <!-- 编辑器模式：画布上下文 + 模式切换 + 诊断入口 -->
        <div v-if="isEditor" class="flex flex-none flex-col gap-2 border-b border-hairline bg-subtle px-4 py-2">
          <div class="flex items-center gap-2">
            <span class="text-2 text-[11px]">
              {{
                t('aiWorkflow.contextLabel', {
                  count: getGraph?.()?.nodes.length ?? 0
                })
              }}
            </span>
            <span class="flex-1" />
            <UiButton
              variant="secondary"
              size="sm"
              :disabled="pending"
              @click="diagnose"
            >
              {{ pending && diagnosing ? t('aiWorkflow.diagnosing') : t('aiWorkflow.diagnose') }}
            </UiButton>
            <UiButton
              variant="secondary"
              size="sm"
              :disabled="pending"
              @click="repair"
            >
              {{ pending && repairing ? t('aiWorkflow.repairing') : t('aiWorkflow.repair') }}
            </UiButton>
          </div>
          <UiSegmented v-model="sendMode" size="sm" :items="modeItems" />
        </div>

        <!-- 未配置 AI：引导去设置页，而不是留一个必然报错的输入框 -->
        <div
          v-if="configured === false"
          class="mx-4 mt-3 flex flex-none items-center justify-between gap-3 rounded-[var(--r-card)] border border-hairline bg-subtle px-3 py-2.5"
        >
          <div class="min-w-0">
            <p class="text-1 m-0 text-xs font-500">{{ t('aiWorkflow.notConfigured') }}</p>
            <p class="text-2 m-0 mt-0.5 text-[11px] leading-relaxed">{{ t('aiWorkflow.notConfiguredHint') }}</p>
          </div>
          <UiButton variant="primary" size="sm" @click="goSettings">{{ t('aiWorkflow.goToSettings') }}</UiButton>
        </div>

        <template v-else>
          <!-- 对话流 -->
          <div ref="bodyRef" class="flex flex-1 flex-col gap-3 overflow-y-auto px-4 py-3">
            <p v-if="!turns.length" class="text-2 m-auto px-2 text-center text-xs leading-relaxed">
              {{ isEditor ? t('aiWorkflow.editorEmptyHint') : t('aiWorkflow.emptyHint') }}
            </p>

            <template v-for="turn in turns" :key="turn.id">
              <!-- 用户指令：右对齐气泡 -->
              <div
                v-if="turn.role === 'user'"
                class="text-1 max-w-[86%] self-end rounded-xl rounded-br-sm border border-hairline bg-subtle px-3 py-1.5 text-xs leading-relaxed whitespace-pre-wrap"
              >
                {{ turn.content }}
              </div>

              <!-- AI 回复：结果卡片或文本 -->
              <div v-else class="max-w-[94%] self-start">
                <!-- 生成/修改结果卡片 -->
                <div
                  v-if="turn.result"
                  class="rounded-[var(--r-card)] border border-hairline bg-subtle px-3 py-2.5"
                >
                  <div class="flex items-center gap-2">
                    <span class="text-1 text-sm font-500">{{ turn.result.name }}</span>
                    <span
                      class="rounded-full border border-hairline px-1.5 py-px text-[11px] text-2 uppercase"
                      >{{ turn.result.type }}</span
                    >
                    <span class="text-2 text-[11px]">{{
                      t('aiWorkflow.nodeCount', { count: turn.result.graph.nodes.length })
                    }}</span>
                  </div>
                  <div class="mt-1.5 flex items-start gap-2">
                    <p class="text-2 m-0 min-w-0 flex-1 text-xs leading-relaxed whitespace-pre-wrap">
                      {{ turn.result.summary }}
                    </p>
                    <UiIconButton
                      icon="copy"
                      size="sm"
                      :aria-label="t('aiWorkflow.copyOutput')"
                      :title="t('aiWorkflow.copyOutput')"
                      @click="copyOutput(turn.result.summary)"
                    />
                  </div>

                  <!-- 编辑器模式：与当前画布的变更摘要 -->
                  <template v-if="isEditor && turn.diff">
                    <div class="mt-2 flex flex-wrap items-center gap-1.5 text-[11px]">
                      <span v-if="turn.diff.added.length" class="text-[var(--state-success)]">
                        {{ t('aiWorkflow.diffAdded', { count: turn.diff.added.length }) }}
                      </span>
                      <span v-if="turn.diff.modified.length" class="text-[var(--state-warning)]">
                        {{ t('aiWorkflow.diffModified', { count: turn.diff.modified.length }) }}
                      </span>
                      <span v-if="turn.diff.removed.length" class="text-[var(--state-danger)]">
                        {{ t('aiWorkflow.diffRemoved', { count: turn.diff.removed.length }) }}
                      </span>
                      <span v-if="turn.diff.keptCount" class="text-2">
                        {{ t('aiWorkflow.diffKept', { count: turn.diff.keptCount }) }}
                      </span>
                      <span v-if="turn.diff.edgeChanged" class="text-2">{{ t('aiWorkflow.diffEdges') }}</span>
                    </div>
                    <ul class="text-2 m-0 mt-1 list-inside list-disc pl-1 text-[11px] leading-relaxed">
                      <li v-for="name in turn.diff.added.slice(0, 6)" :key="`a-${name}`">+ {{ name }}</li>
                      <li v-for="name in turn.diff.modified.slice(0, 6)" :key="`m-${name}`">~ {{ name }}</li>
                      <li v-for="name in turn.diff.removed.slice(0, 6)" :key="`r-${name}`">- {{ name }}</li>
                    </ul>
                    <UiButton
                      class="mt-2"
                      variant="primary"
                      size="sm"
                      :disabled="turn.applied || applying"
                      @click="confirmTurn = turn"
                    >
                      {{ turn.applied ? t('aiWorkflow.applied') : t('aiWorkflow.applyCanvas') }}
                    </UiButton>
                  </template>

                  <!-- 新建模式：一键创建 -->
                  <template v-else>
                    <p class="text-2 m-0 mt-1.5 text-[11px] leading-relaxed">
                      {{ turn.result.graph.nodes.map((n) => n.name).join(' → ') }}
                    </p>
                    <UiButton
                      class="mt-2"
                      variant="primary"
                      size="sm"
                      :disabled="turn.applied || applying"
                      @click="createWorkflow(turn)"
                    >
                      {{ turn.applied ? t('aiWorkflow.createdToast') : applying ? t('aiWorkflow.creating') : t('aiWorkflow.apply') }}
                    </UiButton>
                  </template>
                </div>

                <!-- 文本回复（问答/诊断/错误） -->
                <div v-else class="flex items-start gap-1">
                  <p
                    class="min-w-0 flex-1 rounded-xl rounded-bl-sm px-3 py-1.5 text-xs leading-relaxed whitespace-pre-wrap"
                    :class="turn.failed ? 'text-[var(--state-danger)]' : 'text-1'"
                    >{{ turn.content }}</p
                  >
                  <div class="flex flex-none flex-col gap-1 pt-1">
                    <UiIconButton
                      icon="copy"
                      size="sm"
                      :aria-label="t('aiWorkflow.copyOutput')"
                      :title="t('aiWorkflow.copyOutput')"
                      @click="copyOutput(turn.content)"
                    />
                    <UiButton
                      v-if="canApplyCode && !turn.failed && outputCode(turn.content)"
                      variant="secondary"
                      size="x-sm"
                      :disabled="turn.codeApplied"
                      :title="t('aiWorkflow.applyCodeHint')"
                      @click="applyCodeToSource(turn)"
                    >
                      {{ turn.codeApplied ? t('aiWorkflow.applied') : t('aiWorkflow.applyCode') }}
                    </UiButton>
                  </div>
                </div>
              </div>
            </template>

            <!-- 生成中：流式预览（思考过程 + 正文尾部）；问答/诊断非流式，保持 thinking 提示 -->
            <div v-if="pending && streaming" class="max-w-[94%] self-start">
              <div class="flex items-center gap-2">
                <span class="animate-pulse rounded-full bg-[var(--state-running,#3b82f6)] w-2 h-2" />
                <span class="text-2 text-xs">{{ t('aiWorkflow.generatingStream') }}</span>
                <span v-if="streaming.content" class="text-2 text-[11px]">
                  {{ t('aiWorkflow.streamChars', { n: streaming.content.length }) }}
                </span>
                <span class="flex-1" />
                <UiIconButton
                  icon="stop"
                  size="sm"
                  :aria-label="t('aiWorkflow.stopGenerating')"
                  @click="stopGenerating"
                />
              </div>
              <pre
                v-if="streaming.reasoning"
                class="text-2 bg-subtle m-0 mt-1.5 max-h-[110px] overflow-y-auto rounded-xl border border-hairline px-3 py-2 text-[11px] leading-relaxed whitespace-pre-wrap break-words"
                >{{ streaming.reasoning }}</pre
              >
              <pre
                v-if="streaming.content"
                class="text-1 bg-subtle m-0 mt-1.5 max-h-[170px] overflow-y-auto rounded-xl border border-hairline px-3 py-2 text-[11px] leading-relaxed whitespace-pre-wrap break-words"
                >{{ streamTail }}</pre
              >
            </div>
            <p v-else-if="pending" class="text-2 animate-pulse self-start text-xs">
              {{ t('aiWorkflow.thinking') }}
            </p>
          </div>

          <!-- 输入区：Enter 发送、Shift+Enter 换行；中文输入法选词不误触 -->
          <div class="flex flex-none items-end gap-2 border-t border-hairline bg-surface px-3 py-2.5">
            <textarea
              v-model="input"
              rows="2"
              class="text-1 bg-subtle placeholder:text-2 min-w-0 flex-1 resize-none rounded-[var(--r-card)] border border-hairline px-3 py-2 text-xs leading-relaxed outline-none"
              :placeholder="inputPlaceholder"
              :disabled="pending"
              @compositionstart="composing = true"
              @compositionend="composing = false"
              @keydown.enter.exact.prevent="send"
            />
            <UiIconButton
              icon="sparkles"
              size="sm"
              :disabled="pending || enhancing || !input.trim()"
              :aria-label="t('editor.enhance')"
              :title="t('editor.enhance')"
              @click="enhanceInput"
            />
            <UiButton
              variant="primary"
              size="sm"
              icon="send"
              :disabled="pending || !input.trim()"
              @click="send"
            >
              {{ t('aiWorkflow.send') }}
            </UiButton>
          </div>
        </template>
      </aside>
    </Transition>

    <!-- 应用到画布：覆盖确认（编辑器模式） -->
    <ConfirmDialog
      :open="!!confirmTurn"
      :title="t('aiWorkflow.applyConfirmTitle')"
      :description="t('aiWorkflow.applyConfirmDesc', { count: confirmTurn?.result?.graph.nodes.length ?? 0 })"
      :confirm-text="t('aiWorkflow.applyCanvas')"
      @cancel="confirmTurn = null"
      @confirm="confirmApply"
    />
  </Teleport>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import type {
  AiGenerateWorkflowPayload,
  AiWorkflowTurn
} from '@shared/api'
import { EVENT_CH } from '@shared/channels'
import type { WorkflowGraph, WorkflowNode, WorkflowType } from '@shared/types'
import { api, onEvent } from '@/lib/api'
import { buildHistory, extractCodeBlock, toIpcMessage } from '@/lib/ai-chat'
import { diffGraphs, graphDiffHasChanges } from '@/lib/ai-diff'
import { useUiStore } from '@/stores/ui'
import { useAiPanelStore, type AiPanelTurn } from '@/stores/ai-panel'
import UiButton from '@/ui/UiButton.vue'
import UiIcon from '@/ui/UiIcon.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiSegmented from '@/ui/UiSegmented.vue'
import ConfirmDialog from '@/components/common/ConfirmDialog.vue'

/**
 * AI 工作流助手侧边面板（替代早期的对话框形态）。
 *
 * 两种模式：
 * - create（空间面板）：自然语言 → 新工作流，确认后一键创建并跳转编辑器；
 * - editor（编辑器内）：挂在工作流编辑器右侧，四种能力 ——
 *   ①「对话」：围绕当前画布/选中节点问答（不改动数据）；
 *   ②「修改画布」：带现有配置的完整图上下文 → 生成新图 → diff 摘要 → 覆盖确认后由宿主落库；
 *   ③「诊断最近失败」：主进程取最近一次失败运行 + 当前图，输出根因与修复建议。
 *   ④「AI 修复」：同 ③ 的失败上下文，主进程直接产出修复后的完整图（校验通过），
 *     走与 ② 相同的 diff 摘要 + 应用确认链路。
 *
 * 信任边界与对话框时期一致：生成、规范化、校验、重试全部在主进程，
 * 本面板只做对话编排与「确认创建 / 确认应用」——应用走 emit('apply')，
 * 图的替换与保存由宿主编辑器执行（含撤销栈与自动保存）。
 */
const props = defineProps<{
  open: boolean
  /** create = 空间面板新建；editor = 编辑器内（问答 / 改图 / 诊断） */
  mode?: 'create' | 'editor'
  workflowId?: string | null
  workflowType?: WorkflowType | null
  workflowName?: string | null
  /** editor 模式：取当前画布图（发送与应用时各取一次，宿主负责响应式） */
  getGraph?: () => WorkflowGraph | null
  /** editor 模式：当前选中的节点（问答焦点，可为空） */
  getSelectedNode?: () => WorkflowNode | null
  /**
   * 是否禁用「修改画布」（默认开放；HttpEditor 这类表单编辑器传 true 只保留问答）。
   * 注意不做成 canModify?: boolean —— Vue 的 boolean prop 未传时默认 false，语义会反转。
   */
  disableModify?: boolean
  /**
   * 宿主是否支持「应用代码块到脚本源码」（当前只有脚本编辑器提供可编辑的 script.js 节点）。
   * 未开启时只显示复制按钮，避免出现点了没反应的应用按钮。
   */
  canApplyCode?: boolean
}>()

const emit = defineEmits<{
  close: []
  /** editor 模式：用户确认用新图覆盖画布；宿主负责替换 draft、保存与撤销栈 */
  apply: [graph: WorkflowGraph]
  /** create 模式：新工作流已创建（组件内部自行跳转编辑器） */
  created: [id: string]
  /** editor 模式：把 AI 文本回答里的代码块应用到当前脚本源码；宿主负责写入与保存 */
  applyCode: [code: string]
}>()

const { t } = useI18n()
const router = useRouter()
const route = useRoute()
const ui = useUiStore()
const panel = useAiPanelStore()

const isEditor = computed(() => props.mode === 'editor')

/** 会话键 = 工作流 id（create 模式无 id，store 内部归到统一键），历史按 id 分段保留 */
const sessionKey = computed(() => props.workflowId)
/** 历史存 store（跨页面切换保留、按工作流隔离防串线）；面板只持有引用做只读渲染 */
const turns = computed(() => panel.turnsOf(sessionKey.value))
const input = ref('')
const pending = ref(false)
const applying = ref(false)
const diagnosing = ref(false)
const repairing = ref(false)
const sendMode = ref<'ask' | 'modify'>('ask')
const confirmTurn = ref<AiPanelTurn | null>(null)
/** null = 还没查过设置（打开时才查，避免面板常驻时做无谓 IPC） */
const configured = ref<boolean | null>(null)
const composing = ref(false)
const bodyRef = ref<HTMLElement>()
/** 面板临时选择的模型（localStorage 持久化，与聊天页各自独立）；空串 = 跟随设置页默认 */
const PANEL_MODEL_KEY = 'flowpilot.ai.panel.model.v1'
const panelModelId = ref(localStorage.getItem(PANEL_MODEL_KEY) ?? '')
const panelMenuOpen = ref(false)
/** 设置页 AI 配置镜像：默认模型 + 候选清单（胶囊显示与菜单项来源） */
const aiModels = ref<{ current: string; list: string[] }>({ current: '', list: [] })
/** 生成/修改画布的流式增量（按 requestId 累积）；问答/诊断走非流式，保持 thinking 提示 */
const streaming = ref<{ requestId: string; reasoning: string; content: string } | null>(null)
const enhancing = ref(false)

const modeItems = computed(() => {
  const items: Array<{ value: string; label: string }> = [
    { value: 'ask', label: t('aiWorkflow.modeAsk') }
  ]
  if (!props.disableModify) items.push({ value: 'modify', label: t('aiWorkflow.modeModify') })
  return items
})
const inputPlaceholder = computed(() =>
  isEditor.value
    ? sendMode.value === 'modify'
      ? t('aiWorkflow.placeholderModify')
      : t('aiWorkflow.placeholderAsk')
    : t('aiWorkflow.placeholder')
)

/** 菜单项：首项 = 跟随设置默认（副文本显示当前默认模型名），其后为候选清单（去重默认项） */
const panelModelItems = computed(() => [
  { id: '', label: t('aiWorkflow.modelDefault'), sub: aiModels.value.current },
  ...aiModels.value.list
    .filter((m) => m !== aiModels.value.current)
    .map((m) => ({ id: m, label: m, sub: '' }))
])

/** 胶囊文案：选中模型名优先；未选时显示当前默认模型名，都没有则「默认」 */
const panelModelLabel = computed(
  () => panelModelId.value || aiModels.value.current || t('aiWorkflow.modelDefault')
)

function pickPanelModel(id: string): void {
  panelModelId.value = id
  if (id) localStorage.setItem(PANEL_MODEL_KEY, id)
  else localStorage.removeItem(PANEL_MODEL_KEY)
  panelMenuOpen.value = false
}

watch(
  () => props.open,
  async (open) => {
    if (!open) return
    // 每次打开都刷新模型镜像（设置页可能改过默认/候选清单）；首次顺带判定 configured
    try {
      const settings = await api.setting.get()
      aiModels.value = {
        current: settings.ai?.model?.trim() ?? '',
        list: (settings.ai?.models ?? []).map((m) => m.trim()).filter(Boolean)
      }
      if (configured.value === null) {
        configured.value = Boolean(
          settings.ai.baseUrl?.trim() && settings.ai.model?.trim() && settings.ai.apiKeyEnc
        )
      }
    } catch {
      /* 读不到设置时保持现状 */
    }
  }
)

// 页面切换（路由 path 变化）时自动收起右侧栏；查询参数变化（如编辑器内选中节点
// ?node=）不算页面切换，刻意只监听 path。emit close 后由宿主置 aiOpen=false。
watch(
  () => route.path,
  () => {
    if (props.open) emit('close')
  }
)

// 切到另一份工作流（宿主复用同一面板实例）：历史按 id 分组各自保留、不清空；
// 只清本地临时态 —— 旧工作流的确认弹窗/流式预览不能串进新工作流。
watch(
  () => props.workflowId,
  () => {
    confirmTurn.value = null
    streaming.value = null
    pending.value = false
    diagnosing.value = false
    repairing.value = false
  }
)

// 聊天流式增量（思考过程 + 正文预览）：按 requestId 过滤，只累积当前这次生成
let unbindAiDelta: (() => void) | undefined
onMounted(() => {
  unbindAiDelta = onEvent(EVENT_CH.aiChatDelta, (delta) => {
    const s = streaming.value
    if (!s || delta.requestId !== s.requestId) return
    // 校验重试轮开始：清空上一轮正文预览，重新累积（思考过程保留连贯历史）
    if (delta.contentReset) {
      s.content = ''
      return
    }
    if (delta.reasoning) s.reasoning += delta.reasoning
    if (delta.content) s.content += delta.content
  })
})
onUnmounted(() => unbindAiDelta?.())

// 新消息（含 thinking 出现）后滚到最底
watch(
  () => [turns.value.length, pending.value],
  () =>
    nextTick(() => {
      const el = bodyRef.value
      if (el) el.scrollTop = el.scrollHeight
    })
)

/* ---------------- 发送 / 诊断 / 应用 / 创建 ---------------- */

/** 组对话历史（共享层实现；失败轮次不进，结果轮序列化回紧凑 JSON） */
function historyTurns(): AiWorkflowTurn[] {
  return buildHistory(turns.value)
}

/** 当前画布 → generate/ask 共用的 payload 形状 */
function currentGraphPayload(): AiGenerateWorkflowPayload['currentGraph'] | undefined {
  const graph = props.getGraph?.()
  if (!graph) return undefined
  return {
    nodes: graph.nodes.map((n) => ({ id: n.id, type: n.type, name: n.name, config: n.config })),
    edges: graph.edges.map((e) => ({ source: e.source, target: e.target }))
  }
}

async function send(): Promise<void> {
  const text = input.value.trim()
  // composing：中文输入法选词中的 Enter 只是在确认拼音
  if (!text || pending.value || composing.value || configured.value === false) return
  const snapshot = isEditor.value ? (props.getGraph?.() ?? null) : null
  panel.recordTurn(sessionKey.value, { role: 'user', kind: 'text', content: text })
  input.value = ''
  pending.value = true
  // 生成/修改走流式（requestId 对齐主进程广播）；问答/诊断是非流式单发，不置 streaming
  const requestId = `panel-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  try {
    if (isEditor.value && sendMode.value === 'modify' && snapshot) {
      // 修改画布：带现有配置的完整图上下文 → 新图 → diff
      streaming.value = { requestId, reasoning: '', content: '' }
      const reply = await api.ai.generateWorkflow({
        history: historyTurns(),
        currentGraph: currentGraphPayload(),
        requestId,
        ...(panelModelId.value ? { model: panelModelId.value } : {})
      })
      const result = reply.result
      panel.recordTurn(sessionKey.value, {
        role: 'assistant',
        kind: 'result',
        content: result.summary,
        result,
        diff: diffGraphs(snapshot, result.graph)
      })
    } else if (isEditor.value) {
      // 画布问答：围绕当前图与选中节点，不改动数据
      const graph = props.getGraph?.()
      if (!graph) throw new Error(t('aiWorkflow.canvasNotReady'))
      const answer = await api.ai.askContext({
        question: text,
        workflowName: props.workflowName ?? '',
        // 有 id 则主进程反查所属项目，知识块聚焦展开（id 缺省回落平铺）
        ...(props.workflowId ? { workflowId: props.workflowId } : {}),
        graph: {
          nodes: graph.nodes.map((n) => ({ id: n.id, type: n.type, name: n.name, config: n.config })),
          edges: graph.edges.map((e) => ({ source: e.source, target: e.target }))
        },
        selectedNode: props.getSelectedNode?.() ?? null,
        ...(panelModelId.value ? { model: panelModelId.value } : {})
      })
      panel.recordTurn(sessionKey.value, { role: 'assistant', kind: 'text', content: answer })
    } else {
      streaming.value = { requestId, reasoning: '', content: '' }
      const result = (
        await api.ai.generateWorkflow({
          history: historyTurns(),
          requestId,
          ...(panelModelId.value ? { model: panelModelId.value } : {})
        })
      ).result
      panel.recordTurn(sessionKey.value, {
        role: 'assistant',
        kind: 'result',
        content: result.summary,
        result
      })
    }
  } catch (error) {
    panel.recordTurn(sessionKey.value, {
      role: 'assistant',
      kind: 'text',
      content: toIpcMessage(error),
      failed: true
    })
  } finally {
    pending.value = false
    streaming.value = null
  }
}

/** 失败诊断：主进程自查最近失败运行 + 当前图 */
async function diagnose(): Promise<void> {
  if (pending.value || !props.workflowId || configured.value === false) return
  pending.value = true
  diagnosing.value = true
  try {
    const answer = await api.ai.diagnoseRun({
      workflowId: props.workflowId,
      ...(panelModelId.value ? { model: panelModelId.value } : {})
    })
    panel.recordTurn(sessionKey.value, { role: 'assistant', kind: 'text', content: answer })
  } catch (error) {
    panel.recordTurn(sessionKey.value, {
      role: 'assistant',
      kind: 'text',
      content: toIpcMessage(error),
      failed: true
    })
  } finally {
    pending.value = false
    diagnosing.value = false
  }
}

/** 失败自愈：主进程产出修复后的完整图 → diff 摘要 → 复用「应用到画布」确认链路（不直接落库） */
async function repair(): Promise<void> {
  if (pending.value || !props.workflowId || configured.value === false) return
  const snapshot = props.getGraph?.() ?? null
  if (!snapshot) {
    ui.toast(t('aiWorkflow.canvasNotReady'), 'warning')
    return
  }
  pending.value = true
  repairing.value = true
  try {
    const result = await api.ai.repairWorkflow({
      workflowId: props.workflowId,
      ...(panelModelId.value ? { model: panelModelId.value } : {})
    })
    const diff = diffGraphs(snapshot, result.graph)
    if (!graphDiffHasChanges(diff)) {
      panel.recordTurn(sessionKey.value, {
        role: 'assistant',
        kind: 'text',
        content: t('aiWorkflow.repairNoChange')
      })
      return
    }
    panel.recordTurn(sessionKey.value, {
      role: 'assistant',
      kind: 'result',
      content: result.summary,
      result,
      diff
    })
  } catch (error) {
    panel.recordTurn(sessionKey.value, {
      role: 'assistant',
      kind: 'text',
      content: toIpcMessage(error),
      failed: true
    })
  } finally {
    pending.value = false
    repairing.value = false
  }
}

/** 用户确认覆盖画布：宿主负责替换 draft、撤销栈与保存；面板只标已应用 */
function confirmApply(): void {
  const turn = confirmTurn.value
  confirmTurn.value = null
  if (!turn?.result) return
  emit('apply', turn.result.graph)
  turn.applied = true
  ui.toast(t('aiWorkflow.applied'), 'success')
}

async function createWorkflow(turn: AiPanelTurn): Promise<void> {
  const result = turn.result
  if (!result || turn.applied) return
  applying.value = true
  try {
    const created = await api.workflow.create({ name: result.name, type: result.type })
    await api.workflow.saveGraph(created.id, result.graph)
    turn.applied = true
    ui.toast(t('aiWorkflow.createdToast'), 'success')
    emit('close')
    emit('created', created.id)
    await router.push(`/workflow/${created.id}`)
  } catch (error) {
    ui.toast(t('aiWorkflow.applyFailed'), 'danger', toIpcMessage(error))
  } finally {
    applying.value = false
  }
}

function goSettings(): void {
  emit('close')
  void router.push('/settings')
}

/** 复制 AI 输出：结果卡复制摘要，文本回复复制原文；剪贴板走主进程通道 */
function copyOutput(text: string): void {
  void api.clipboard.writeText(text).then(
    () => ui.toast(t('aiWorkflow.outputCopied'), 'success'),
    () => ui.toast(t('aiWorkflow.copyFailed'), 'danger')
  )
}

/** 文本回答里是否有可应用的脚本代码块（模板只给有代码块的回答显示应用按钮） */
function outputCode(content: string): string | null {
  return extractCodeBlock(content)
}

/** 提取代码块交给宿主写入当前脚本源码；没有代码块时不弹按钮，函数里仍兜底防误触 */
function applyCodeToSource(turn: AiPanelTurn): void {
  if (turn.codeApplied || turn.failed) return
  const code = extractCodeBlock(turn.content)
  if (!code) {
    ui.toast(t('aiWorkflow.noCodeBlock'), 'warning')
    return
  }
  emit('applyCode', code)
  turn.codeApplied = true
}

/** 停止正在进行的生成（与 ChatView 同一主进程通道；停止失败静默，等待自然结束/报错） */
async function stopGenerating(): Promise<void> {
  const s = streaming.value
  if (!s) return
  try {
    await api.ai.stopChat(s.requestId)
  } catch {
    /* 忽略 */
  }
}

/** 增强指令：把口语化描述改写成结构化工作流需求，直接回填输入框 */
async function enhanceInput(): Promise<void> {
  const text = input.value.trim()
  if (!text || pending.value || enhancing.value || configured.value === false) return
  enhancing.value = true
  try {
    input.value = await api.ai.enhancePrompt({
      text,
      ...(panelModelId.value ? { model: panelModelId.value } : {})
    })
  } catch (error) {
    ui.toast(t('editor.enhanceFailed', { msg: toIpcMessage(error) }), 'warning')
  } finally {
    enhancing.value = false
  }
}

/** 流式正文预览只显示尾部（对齐 ChatView 的长正文截断策略） */
const streamTail = computed(() => (streaming.value?.content ?? '').slice(-4000))
</script>

<style scoped>
.ai-slide-enter-active,
.ai-slide-leave-active {
  transition:
    transform var(--t-slow) ease,
    opacity var(--t-slow) ease;
}
.ai-slide-enter-from,
.ai-slide-leave-to {
  transform: translateX(100%);
  opacity: 0.6;
}

/* 模型胶囊：头部迷你版（与聊天页 composer-btn--model 同风格） */
.panel-model-btn {
  display: flex;
  align-items: center;
  gap: 5px;
  max-width: 150px;
  height: 26px;
  padding-inline: 8px;
  border: 1px solid var(--border-default);
  border-radius: 999px;
  background: transparent;
  color: var(--text-tertiary);
  font-size: 11px;
  cursor: pointer;
}
.panel-model-btn--on {
  color: var(--text-body);
}
.panel-model-btn__text {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.panel-model-btn:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}

/* 模型下拉菜单：头部往下弹，点遮罩关闭 */
.panel-menu-mask {
  position: fixed;
  inset: 0;
  z-index: 30;
}
.panel-menu {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 31;
  width: 260px;
  padding: 6px;
  border: 1px solid var(--border-default);
  border-radius: 14px;
  background: var(--surface-panel);
  box-shadow: var(--shadow-float);
}
.panel-menu__title {
  padding: 4px 8px 6px;
  color: var(--text-tertiary);
  font-size: 11px;
  font-weight: 600;
}
.panel-menu__item {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  width: 100%;
  padding: 7px 8px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text-body);
  text-align: left;
  cursor: pointer;
  outline: none;
}
.panel-menu__item:hover {
  background: var(--surface-hover);
}
.panel-menu__item:focus-visible {
  outline: 1px solid var(--ring-border);
  box-shadow: 0 0 0 3px var(--ring-color);
}
.panel-menu__item--on {
  background: var(--surface-selected);
}
.panel-menu__icon {
  display: inline-flex;
  margin-top: 1px;
  color: var(--text-tertiary);
}
.panel-menu__item--on .panel-menu__icon {
  color: var(--text-primary);
}
.panel-menu__label {
  display: block;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-size: 12px;
  font-weight: 500;
}
.panel-menu__check {
  margin-top: 2px;
  color: var(--text-primary);
}
</style>
