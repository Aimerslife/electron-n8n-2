<script setup lang="ts">
/**
 * 数据分析 Agent 聊天（ChatView 的第二个 tab）。
 *
 * 与工作流助手的关键差别：
 *  - 只读：Agent 只能读「设置授权 ∩ 本轮引用」的数据源，权限判定全在主进程；
 *  - 引用显式化：上方 rail 勾选哪些数据源参与本轮分析（不勾选 = Agent 无数据可查）；
 *  - 产物可信：表格/图表数据由主进程工具算好下发，模型不手写数字。
 *
 * 会话持久化复用 ai_session 表，id 用 `d_` 前缀与工作流助手会话区分（不改表结构）。
 */
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'
import type { AiToolStep, AiWorkflowTurn, DataAgentArtifact } from '@shared/api'
import type { DataSource } from '@shared/types'
import { api, onEvent } from '@/lib/api'
import { ev } from '@/lib/api'
import { renderMarkdown } from '@/lib/simple-md'
import { formatDuration } from '@/lib/format'
import { useSettingsStore } from '@/stores/settings'
import { useUiStore } from '@/stores/ui'
import { chartOption, readBoardTheme, useEcharts } from '@/components/board/echartsAdapter'
import type { BoardResultSet } from '@shared/board-data'
import type { BoardWidget } from '@shared/types'
import UiButton from '@/ui/UiButton.vue'
import UiIcon from '@/ui/UiIcon.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiBadge from '@/ui/UiBadge.vue'

const { t } = useI18n()
const router = useRouter()
const ui = useUiStore()
const settings = useSettingsStore()

/* ---------------- 会话（d_ 前缀，与工作流助手会话隔离） ---------------- */

interface AgentTurn {
  id: string
  role: 'user' | 'assistant'
  content: string
  /** 本轮引用的数据源 id（user 轮记录当时勾选，assistant 轮冗余存一份便于回看） */
  dataSourceIds?: string[]
  artifacts?: DataAgentArtifact[]
  toolCalls?: AiToolStep[]
  failed?: boolean
  stats?: { totalTokens: number; elapsedMs: number }
}

interface AgentSession {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  turns: AgentTurn[]
  loaded?: boolean
}

const SESSION_PREFIX = 'd_'
const MAX_TURNS = 60
const MAX_SESSIONS = 20
/** 协议单次最多 30 轮：留一轮余量给本轮 user 消息 */
const HISTORY_WINDOW = 29

let turnSeq = 0
function newTurnId(): string {
  turnSeq += 1
  return `dt_${Date.now().toString(36)}_${turnSeq.toString(36)}`
}

function genSessionId(): string {
  return `${SESSION_PREFIX}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
}

function sanitizeTurns(value: unknown): AgentTurn[] {
  if (!Array.isArray(value)) return []
  return value
    .filter(
      (item): item is AgentTurn =>
        !!item &&
        typeof item === 'object' &&
        (item.role === 'user' || item.role === 'assistant') &&
        typeof item.content === 'string'
    )
    .map((item) => (item.id ? item : { ...item, id: newTurnId() }))
    .slice(-MAX_TURNS)
}

const sessions = ref<AgentSession[]>([])
const activeId = ref('')
const turns = ref<AgentTurn[]>([])
const hydrated = ref(false)
let suppressPersist = false
const historyOpen = ref(localStorage.getItem('flowpilot.dataAgent.historyOpen') !== '0')

const activeSession = computed(() => sessions.value.find((s) => s.id === activeId.value) ?? null)
const sortedSessions = computed(() => [...sessions.value].sort((a, b) => b.updatedAt - a.updatedAt))

function makeBlankSession(): AgentSession {
  return {
    id: genSessionId(),
    title: t('dataAgent.taskUntitled'),
    createdAt: Date.now(),
    updatedAt: Date.now(),
    turns: [],
    loaded: true
  }
}

function touchSession(): void {
  const session = activeSession.value
  if (!session) return
  session.turns = turns.value
  const first = turns.value.find((item) => item.role === 'user')
  session.title = first ? first.content.trim().slice(0, 24) : t('dataAgent.taskUntitled')
  session.updatedAt = Date.now()
}

let persistTimer: ReturnType<typeof setTimeout> | undefined

function schedulePersist(): void {
  if (persistTimer) clearTimeout(persistTimer)
  persistTimer = setTimeout(() => {
    persistTimer = undefined
    void persistActiveSession()
  }, 400)
}

async function persistActiveSession(): Promise<void> {
  const session = activeSession.value
  if (!session || !hydrated.value) return
  try {
    await api.ai.chatSession.save({
      id: session.id,
      title: session.title,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      turnsJson: JSON.stringify(session.turns.slice(-MAX_TURNS))
    })
  } catch {
    // 写库失败放弃持久化，不影响聊天本身
  }
}

function flushPersist(): void {
  if (!persistTimer) return
  clearTimeout(persistTimer)
  persistTimer = undefined
  void persistActiveSession()
}

watch([() => turns.value.length, () => turns.value], () => {
  if (!hydrated.value || suppressPersist) return
  touchSession()
  schedulePersist()
})

async function showSession(target: AgentSession): Promise<void> {
  if (!target.loaded) {
    suppressPersist = true
    try {
      const full = await api.ai.chatSession.get(target.id)
      target.turns = full ? sanitizeTurns(JSON.parse(full.turnsJson)) : []
    } catch {
      target.turns = []
    }
    target.loaded = true
    turns.value = target.turns
    await nextTick()
    suppressPersist = false
    return
  }
  turns.value = target.turns
}

async function switchSession(id: string): Promise<void> {
  if (pending.value || id === activeId.value || !hydrated.value) return
  const target = sessions.value.find((s) => s.id === id)
  if (!target) return
  touchSession()
  flushPersist()
  activeId.value = id
  await showSession(target)
}

function newSession(): void {
  if (pending.value || !hydrated.value) return
  const current = activeSession.value
  if (current && current.turns.length === 0) return
  const blank = makeBlankSession()
  sessions.value = [blank, ...sessions.value]
  activeId.value = blank.id
  turns.value = blank.turns
  const overflow = sessions.value.splice(MAX_SESSIONS)
  for (const session of overflow) void api.ai.chatSession.remove(session.id).catch(() => undefined)
}

function removeSession(id: string): void {
  if (pending.value || !hydrated.value) return
  const index = sessions.value.findIndex((s) => s.id === id)
  if (index < 0) return
  sessions.value.splice(index, 1)
  void api.ai.chatSession.remove(id).catch(() => undefined)
  if (!sessions.value.length) {
    const blank = makeBlankSession()
    sessions.value = [blank]
    activeId.value = blank.id
    turns.value = blank.turns
    return
  }
  if (id === activeId.value) {
    const next = sortedSessions.value[0]
    activeId.value = next.id
    void showSession(next)
  }
}

function toggleHistory(): void {
  historyOpen.value = !historyOpen.value
  localStorage.setItem('flowpilot.dataAgent.historyOpen', historyOpen.value ? '1' : '0')
}

function sessionTime(ts: number): string {
  const date = new Date(ts)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/* ---------------- 数据源引用（仅显示设置已授权的） ---------------- */

const allSources = ref<DataSource[]>([])
const selectedIds = ref<string[]>([])

const allowAll = computed(() => settings.settings?.dataAgent?.allowAll ?? false)
const allowedIds = computed(() => settings.settings?.dataAgent?.dataSourceIds ?? [])

/** 可引用清单：allowAll 时全部，否则只白名单 —— 与主进程闸门同口径 */
const referenceable = computed(() =>
  allSources.value.filter((source) => allowAll.value || allowedIds.value.includes(source.id))
)

async function refreshSources(): Promise<void> {
  try {
    allSources.value = await api.datasource.list()
  } catch {
    allSources.value = []
  }
  // 授权被收回的数据源自动退出引用（否则会把越权引用带进请求）
  const usable = new Set(referenceable.value.map((source) => source.id))
  selectedIds.value = selectedIds.value.filter((id) => usable.has(id))
}

function toggleSource(id: string): void {
  if (pending.value) return
  selectedIds.value = selectedIds.value.includes(id)
    ? selectedIds.value.filter((item) => item !== id)
    : [...selectedIds.value, id]
}

function sourceName(id: string): string {
  return allSources.value.find((source) => source.id === id)?.name ?? id
}

/* ---------------- 发送 / 流式 ---------------- */

const input = ref('')
const pending = ref(false)
const composing = ref(false)
const configured = ref<boolean | null>(null)
const bodyRef = ref<HTMLElement>()
const inputRef = ref<HTMLTextAreaElement>()

interface StreamState {
  requestId: string
  reasoning: string
  toolCalls: AiToolStep[]
}
const streaming = ref<StreamState | null>(null)
const thinkingOpen = ref(true)
const streamingReasoning = computed(() => streaming.value?.reasoning ?? '')

let unbindDelta: (() => void) | undefined

function buildHistory(): AiWorkflowTurn[] {
  return turns.value
    .filter((turn) => !turn.failed)
    .slice(-HISTORY_WINDOW)
    .map((turn) => ({ role: turn.role, content: turn.content.slice(0, 16_000) }))
}

function scrollToBottom(): void {
  void nextTick(() => {
    const el = bodyRef.value
    if (el) el.scrollTop = el.scrollHeight
  })
}

watch(() => turns.value.length, scrollToBottom)
watch(streamingReasoning, scrollToBottom)

async function send(): Promise<void> {
  const text = input.value.trim()
  if (!text || pending.value) return
  if (configured.value === false) {
    ui.toast(t('dataAgent.notConfigured'), 'warning')
    return
  }
  input.value = ''
  const ids = [...selectedIds.value]
  turns.value.push({ id: newTurnId(), role: 'user', content: text, dataSourceIds: ids })
  const requestId = `agent-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  streaming.value = { requestId, reasoning: '', toolCalls: [] }
  thinkingOpen.value = true
  pending.value = true
  scrollToBottom()
  try {
    const reply = await api.ai.dataAgent({
      requestId,
      history: buildHistory(),
      dataSourceIds: ids
    })
    turns.value.push({
      id: newTurnId(),
      role: 'assistant',
      content: reply.reply,
      dataSourceIds: ids,
      artifacts: reply.artifacts,
      toolCalls: reply.toolCalls,
      ...(reply.usage
        ? { stats: { totalTokens: reply.usage.totalTokens, elapsedMs: reply.usage.elapsedMs } }
        : {})
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    turns.value.push({ id: newTurnId(), role: 'assistant', content: message, failed: true })
  } finally {
    streaming.value = null
    pending.value = false
    scrollToBottom()
  }
}

async function stopGeneration(): Promise<void> {
  const id = streaming.value?.requestId
  if (!id) return
  await api.ai.stopDataAgent(id).catch(() => undefined)
}

function autoGrow(): void {
  const el = inputRef.value
  if (!el) return
  el.style.height = 'auto'
  el.style.height = `${Math.min(200, el.scrollHeight)}px`
}

watch(input, () => void nextTick(autoGrow))

const chatStats = computed(() => {
  const done = turns.value.filter((turn) => turn.stats)
  if (!done.length) return null
  return {
    tokens: done.reduce((sum, turn) => sum + (turn.stats?.totalTokens ?? 0), 0),
    ms: done.reduce((sum, turn) => sum + (turn.stats?.elapsedMs ?? 0), 0),
    rounds: done.length
  }
})

/* ---------------- 产物渲染（表格 / 图表） ---------------- */

function tableRows(artifact: DataAgentArtifact): Record<string, unknown>[] {
  return artifact.rows.slice(0, 100)
}

const chartEls = new Map<string, HTMLDivElement>()
const charts = new Map<string, ReturnType<ReturnType<typeof useEcharts>['init']>>()

function setChartRef(id: string, el: unknown): void {
  if (el instanceof HTMLDivElement) chartEls.set(id, el)
  else chartEls.delete(id)
}

/** 产物 → 看板卡片形状：chartOption 只读 bind / style / chartKind，够用即可 */
function widgetOf(artifact: DataAgentArtifact): BoardWidget {
  const chart = artifact.chart
  return {
    id: artifact.id,
    type: 'chart',
    chartKind: chart?.chartKind ?? 'bar',
    title: artifact.title,
    grid: { x: 0, y: 0, w: 12, h: 4 },
    query: { kind: 'inline', rows: [] },
    bind: {
      ...(chart?.category ? { category: chart.category } : {}),
      ...(chart?.values?.length ? { value: chart.values } : {}),
      agg: 'none'
    },
    style: {}
  } as unknown as BoardWidget
}

function resultSetOf(artifact: DataAgentArtifact): BoardResultSet {
  return { columns: artifact.columns, rows: artifact.rows, total: artifact.total }
}

function renderChart(artifact: DataAgentArtifact): void {
  const el = chartEls.get(artifact.id)
  if (!el || !artifact.chart || !artifact.rows.length) return
  const echarts = useEcharts()
  let chart = charts.get(artifact.id)
  if (!chart) {
    chart = echarts.init(el)
    charts.set(artifact.id, chart)
  }
  chart.setOption(
    chartOption(widgetOf(artifact), resultSetOf(artifact), artifact.chart.chartKind, readBoardTheme()),
    true
  )
}

function disposeCharts(): void {
  for (const chart of charts.values()) chart.dispose()
  charts.clear()
  chartEls.clear()
}

watch(
  () => turns.value.map((turn) => turn.artifacts?.length ?? 0).join(','),
  () => {
    void nextTick(() => {
      for (const turn of turns.value) {
        for (const artifact of turn.artifacts ?? []) {
          if (artifact.kind === 'chart') renderChart(artifact)
        }
      }
    })
  }
)

/* ---------------- 生命周期 ---------------- */

async function refreshConfigured(): Promise<void> {
  const ai = settings.settings?.ai
  configured.value = Boolean(ai?.baseUrl?.trim() && ai?.model?.trim() && ai?.apiKeyEnc)
}

onMounted(async () => {
  unbindDelta = onEvent(ev.aiChatDelta, (delta) => {
    const state = streaming.value
    if (!state || delta.requestId !== state.requestId) return
    if (delta.toolStep) {
      state.toolCalls.push(delta.toolStep)
      return
    }
    if (delta.reasoning) state.reasoning += delta.reasoning
  })

  if (!settings.settings) await settings.load().catch(() => undefined)
  await refreshConfigured()
  await refreshSources()

  try {
    const all = await api.ai.chatSession.list()
    sessions.value = all
      .filter((meta) => meta.id.startsWith(SESSION_PREFIX))
      .slice(0, MAX_SESSIONS)
      .map((meta) => ({
        id: meta.id,
        title: meta.title || t('dataAgent.taskUntitled'),
        createdAt: meta.createdAt,
        updatedAt: meta.updatedAt,
        turns: [],
        loaded: false
      }))
  } catch {
    sessions.value = []
  }
  if (!sessions.value.length) sessions.value = [makeBlankSession()]
  activeId.value = sessions.value[0].id
  await showSession(sessions.value[0])
  hydrated.value = true
})

onUnmounted(() => {
  unbindDelta?.()
  unbindDelta = undefined
  flushPersist()
  disposeCharts()
  const id = streaming.value?.requestId
  if (id) void api.ai.stopDataAgent(id).catch(() => undefined)
})
</script>

<template>
  <div class="flex min-h-0 flex-1">
    <!-- 左侧：历史任务（与工作流助手同一套会话表，d_ 前缀隔离） -->
    <aside v-if="historyOpen" class="flex w-[252px] flex-none flex-col border-r border-hairline bg-surface">
      <div class="flex flex-none items-center justify-between pl-4 pr-2 pt-3">
        <span class="text-2 text-[12px] font-600">{{ t('dataAgent.historyTitle') }}</span>
        <UiIconButton
          icon="chevron-left"
          size="sm"
          :aria-label="t('dataAgent.historyCollapse')"
          @click="toggleHistory"
        />
      </div>
      <div class="flex-none px-2 pt-2">
        <button class="session-new" :disabled="pending" type="button" @click="newSession">
          <UiIcon name="plus" size="13" />
          <span>{{ t('dataAgent.taskNew') }}</span>
        </button>
      </div>
      <div class="mt-1 min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        <div
          v-for="session in sortedSessions"
          :key="session.id"
          class="session-item focus-ring"
          :class="{ 'session-item--on': session.id === activeId }"
          role="button"
          tabindex="0"
          @click="switchSession(session.id)"
          @keydown.enter="switchSession(session.id)"
        >
          <span class="min-w-0 flex-1 truncate">{{ session.title }}</span>
          <span class="session-item__time flex-none">{{ sessionTime(session.updatedAt) }}</span>
          <span
            class="session-item__x flex-none"
            role="button"
            tabindex="0"
            :title="t('dataAgent.taskRemove')"
            @click.stop="removeSession(session.id)"
            @keydown.enter.stop="removeSession(session.id)"
          >
            <UiIcon name="times" size="11" />
          </span>
        </div>
      </div>
    </aside>

    <div class="flex min-w-0 flex-1 flex-col">
      <header class="flex flex-none items-center gap-3 px-6 py-3">
        <UiIconButton
          v-if="!historyOpen"
          icon="chevron-right"
          size="sm"
          :aria-label="t('dataAgent.historyExpand')"
          @click="toggleHistory"
        />
        <h1 class="text-1 m-0 text-[15px] font-600">{{ t('dataAgent.title') }}</h1>
        <UiBadge tone="neutral" size="sm">{{ t('dataAgent.readonlyBadge') }}</UiBadge>
        <div class="min-w-0 flex-1" />
        <UiButton variant="secondary" size="sm" icon="refresh" :disabled="pending" @click="refreshSources">
          {{ t('dataAgent.refreshSources') }}
        </UiButton>
      </header>

      <!-- 数据源引用 rail：只有设置已授权的数据源出现；勾选即本轮可访问 -->
      <div class="flex-none border-b border-hairline px-6 py-2">
        <div class="mx-auto flex w-full max-w-[780px] flex-col gap-1.5">
          <div class="flex items-center gap-2">
            <span class="text-2 text-[11px] font-600">{{ t('dataAgent.referenceLabel') }}</span>
            <span class="text-3 text-[11px]">{{ t('dataAgent.referenceHint') }}</span>
          </div>
          <div v-if="referenceable.length" class="flex flex-wrap items-center gap-1.5">
            <button
              v-for="source in referenceable"
              :key="source.id"
              class="source-chip focus-ring"
              :class="{ 'source-chip--on': selectedIds.includes(source.id) }"
              type="button"
              :disabled="pending"
              @click="toggleSource(source.id)"
            >
              <UiIcon :name="selectedIds.includes(source.id) ? 'check' : 'database'" size="11" />
              <span class="max-w-[180px] truncate">{{ source.name }}</span>
              <span class="text-3 text-[10px]">{{ source.type }}</span>
            </button>
          </div>
          <div v-else class="flex items-center gap-2">
            <span class="text-3 text-[11px]">{{ t('dataAgent.noAuthorized') }}</span>
            <UiButton variant="secondary" size="sm" @click="router.push('/settings')">
              {{ t('dataAgent.goToSettings') }}
            </UiButton>
          </div>
        </div>
      </div>

      <!-- 未配置 AI：引导去设置页 -->
      <div
        v-if="configured === false"
        class="mx-auto mt-4 flex w-full max-w-[780px] items-center justify-between gap-3 rounded-[var(--r-card)] border border-hairline bg-subtle px-4 py-2.5"
      >
        <div class="min-w-0">
          <p class="text-1 m-0 text-xs font-500">{{ t('dataAgent.notConfigured') }}</p>
          <p class="text-2 m-0 mt-0.5 text-[11px] leading-relaxed">{{ t('dataAgent.notConfiguredHint') }}</p>
        </div>
        <UiButton variant="primary" size="sm" @click="router.push('/settings')">
          {{ t('dataAgent.goToSettings') }}
        </UiButton>
      </div>

      <!-- 消息流 -->
      <div ref="bodyRef" class="chat-msg-area min-h-0 flex-1 overflow-y-auto">
        <div class="mx-auto flex w-full max-w-[780px] flex-col gap-6 px-6 py-6">
          <div v-if="!turns.length" class="flex flex-col items-center gap-2 pt-[12vh] text-center">
            <div
              class="flex h-[56px] w-[56px] items-center justify-center rounded-2xl border border-hairline bg-subtle text-2"
            >
              <UiIcon name="database" size="24" />
            </div>
            <p class="text-1 m-0 mt-3 text-[19px] font-600">{{ t('dataAgent.emptyTitle') }}</p>
            <p class="text-2 m-0 max-w-[420px] text-[13px] leading-relaxed">{{ t('dataAgent.emptyHint') }}</p>
          </div>

          <template v-for="turn in turns" :key="turn.id">
            <!-- 用户提问 -->
            <div v-if="turn.role === 'user'" class="flex max-w-[72%] flex-col items-end self-end">
              <div
                class="text-1 w-fit rounded-[var(--r-feature)] rounded-tr-[var(--r-chip)] bg-[var(--surface-chip)] px-4 py-2.5 text-[13px] leading-relaxed whitespace-pre-wrap"
              >
                {{ turn.content }}
              </div>
              <div v-if="turn.dataSourceIds?.length" class="mt-1 flex flex-wrap justify-end gap-1">
                <span v-for="id in turn.dataSourceIds" :key="id" class="ref-tag">
                  <UiIcon name="database" size="10" />
                  {{ sourceName(id) }}
                </span>
              </div>
            </div>

            <!-- Agent 回复：工具轨迹 + markdown 正文 + 产物 -->
            <div v-else class="min-w-0 max-w-full self-start">
              <div v-if="turn.toolCalls?.length" class="tool-steps tool-steps--history">
                <span class="tool-steps__title">{{ t('dataAgent.toolLookup') }}</span>
                <div v-for="(step, i) in turn.toolCalls" :key="i" class="tool-steps__item">
                  <UiIcon name="search" size="11" class="flex-none" />
                  <span class="min-w-0 flex-1 truncate">{{ step.name }} · {{ step.summary }}</span>
                </div>
              </div>
              <div
                class="ai-prose"
                :class="{ 'ai-prose--failed': turn.failed }"
                v-html="renderMarkdown(turn.content)"
              />
              <div v-for="artifact in turn.artifacts ?? []" :key="artifact.id" class="artifact">
                <div class="artifact__head">
                  <UiIcon :name="artifact.kind === 'chart' ? 'chart-line' : 'objects-column'" size="12" />
                  <span class="min-w-0 flex-1 truncate">{{ artifact.title }}</span>
                  <span class="text-3 flex-none text-[11px]">
                    {{ t('dataAgent.artifactRows', { n: artifact.total }) }}
                  </span>
                </div>
                <div
                  v-if="artifact.kind === 'chart'"
                  :ref="(el) => setChartRef(artifact.id, el)"
                  class="artifact__chart"
                />
                <div v-else class="artifact__table-wrap">
                  <table class="artifact__table">
                    <thead>
                      <tr>
                        <th v-for="column in artifact.columns" :key="column">{{ column }}</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr v-for="(row, rowIndex) in tableRows(artifact)" :key="rowIndex">
                        <td v-for="column in artifact.columns" :key="column">{{ row[column] ?? '' }}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>
              <div v-if="turn.stats" class="wf-line">
                <span class="wf-line__meta">
                  {{ t('dataAgent.turnStats', { n: turn.stats.totalTokens.toLocaleString(), ms: formatDuration(turn.stats.elapsedMs) }) }}
                </span>
              </div>
            </div>
          </template>

          <!-- 进行中：思考过程 + 工具步骤 -->
          <div v-if="pending" class="min-w-0 max-w-full self-start">
            <div class="thinking-card">
              <button class="thinking-head focus-ring" type="button" @click="thinkingOpen = !thinkingOpen">
                <UiIcon name="sparkles" size="12" class="animate-pulse flex-none" />
                <span class="min-w-0 flex-1 text-left">{{
                  streamingReasoning ? t('dataAgent.thinkingProcess') : t('dataAgent.thinking')
                }}</span>
                <UiIcon
                  v-if="streamingReasoning"
                  :name="thinkingOpen ? 'chevron-down' : 'chevron-up'"
                  size="12"
                  class="flex-none opacity-60"
                />
              </button>
              <div v-if="thinkingOpen && streamingReasoning" class="thinking-body">{{ streamingReasoning }}</div>
            </div>
            <div v-if="streaming?.toolCalls.length" class="tool-steps">
              <span class="tool-steps__title">{{ t('dataAgent.toolLookup') }}</span>
              <div v-for="(step, i) in streaming.toolCalls" :key="i" class="tool-steps__item">
                <UiIcon name="search" size="11" class="flex-none" />
                <span class="min-w-0 flex-1 truncate">{{ step.name }} · {{ step.summary }}</span>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- 统计条 -->
      <div v-if="chatStats" class="mx-auto mb-1 flex w-full max-w-[780px] flex-none items-center gap-2">
        <span class="chat-stat">
          <UiIcon name="microchip" size="10" />
          Tokens: {{ chatStats.tokens.toLocaleString() }}
        </span>
        <span class="chat-stat">
          <UiIcon name="clock" size="10" />
          {{ t('dataAgent.statsElapsed') }}: {{ formatDuration(chatStats.ms) }}
        </span>
        <span class="text-2 text-[11px]">{{ t('dataAgent.statsRounds', { n: chatStats.rounds }) }}</span>
      </div>

      <!-- 输入区 -->
      <div class="flex-none px-6 py-4">
        <div class="composer-shell mx-auto w-full max-w-[780px]">
          <textarea
            ref="inputRef"
            v-model="input"
            rows="1"
            class="text-1 placeholder:text-2 composer-input min-w-0 w-full resize-none bg-transparent text-[13px] leading-relaxed outline-none"
            :placeholder="t('dataAgent.placeholder')"
            :disabled="pending"
            @compositionstart="composing = true"
            @compositionend="composing = false"
            @keydown.enter.exact.prevent="send()"
          />
          <div class="flex items-center justify-between px-2 pb-2">
            <span class="text-3 px-1 text-[11px]">
              {{ selectedIds.length ? t('dataAgent.selectedCount', { n: selectedIds.length }) : t('dataAgent.noSelection') }}
            </span>
            <div class="flex items-center gap-1">
              <button
                v-if="pending"
                class="composer-btn composer-btn--stop"
                type="button"
                :aria-label="t('dataAgent.stopGenerating')"
                :title="t('dataAgent.stopGenerating')"
                @click="stopGeneration"
              >
                <UiIcon name="stop" size="13" />
              </button>
              <button
                v-else
                class="composer-btn composer-btn--send"
                type="button"
                :aria-label="t('dataAgent.send')"
                :title="t('dataAgent.send')"
                :disabled="!input.trim()"
                @click="send()"
              >
                <UiIcon name="send" size="14" />
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* 正文可框选复制；按钮类交互件保持不可选（与 ChatView 同款口径） */
.chat-msg-area {
  user-select: text;
}
.chat-msg-area button {
  user-select: none;
}

/* AI 平铺排版（v-html 产物无 scoped 属性，须 :deep 穿透） */
.ai-prose {
  color: var(--text-body);
  font-size: 14px;
  line-height: 1.75;
  word-break: break-word;
}
.ai-prose :deep(p) {
  margin: 0 0 10px;
}
.ai-prose :deep(p:last-child) {
  margin-bottom: 0;
}
.ai-prose :deep(h3),
.ai-prose :deep(h4),
.ai-prose :deep(h5) {
  margin: 14px 0 6px;
  color: var(--text-primary);
  font-weight: 600;
  line-height: 1.4;
}
.ai-prose :deep(:first-child) {
  margin-top: 0;
}
.ai-prose :deep(ul),
.ai-prose :deep(ol) {
  margin: 6px 0 10px;
  padding-left: 22px;
}
.ai-prose :deep(ul) {
  list-style: disc;
}
.ai-prose :deep(ol) {
  list-style: decimal;
}
.ai-prose :deep(li) {
  margin: 3px 0;
}
.ai-prose :deep(strong) {
  color: var(--text-primary);
  font-weight: 600;
}
.ai-prose :deep(a) {
  color: var(--text-primary);
  text-decoration: underline;
  text-underline-offset: 2px;
}
.ai-prose :deep(.md-code) {
  padding: 1px 5px;
  border: 1px solid var(--border-default);
  border-radius: 5px;
  background: var(--surface-chip);
  color: var(--text-primary);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 12px;
}
.ai-prose :deep(.md-pre) {
  margin: 10px 0;
  padding: 12px 14px;
  overflow-x: auto;
  border: 1px solid var(--border-default);
  border-radius: 12px;
  background: var(--surface-chip);
}
.ai-prose :deep(.md-pre code) {
  padding: 0;
  border: none;
  background: transparent;
  color: var(--text-body);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 12px;
  line-height: 1.6;
  white-space: pre;
}
.ai-prose.ai-prose--failed {
  color: var(--state-danger-text);
}

.session-new {
  display: flex;
  width: 100%;
  align-items: center;
  gap: 6px;
  border: 1px dashed var(--border-default);
  border-radius: var(--r-field);
  background: transparent;
  padding: 7px 10px;
  font-size: 12px;
  color: var(--text-secondary);
  cursor: pointer;
  transition: border-color var(--t-fast), color var(--t-fast);
}
.session-new:hover:not(:disabled) {
  border-color: var(--ring-border);
  color: var(--text-primary);
}
.session-new:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}
.session-item {
  display: flex;
  align-items: center;
  gap: 6px;
  border-radius: var(--r-field);
  padding: 6px 8px;
  font-size: 12px;
  color: var(--text-secondary);
  cursor: pointer;
}
.session-item:hover {
  background: var(--surface-hover);
  color: var(--text-primary);
}
.session-item--on {
  background: var(--surface-subtle, var(--surface-hover));
  color: var(--text-primary);
  font-weight: 600;
}
.session-item__time {
  font-size: 10px;
  color: var(--text-tertiary);
}
.session-item__x {
  display: inline-flex;
  color: var(--text-tertiary);
  opacity: 0;
}
.session-item:hover .session-item__x {
  opacity: 1;
}
.session-item__x:hover {
  color: var(--state-danger);
}

.source-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  border: 1px solid var(--border-default);
  border-radius: 999px;
  background: var(--surface-panel);
  padding: 4px 10px;
  font-size: 12px;
  line-height: 1;
  color: var(--text-secondary);
  cursor: pointer;
  transition: border-color var(--t-fast), background var(--t-fast), color var(--t-fast);
}
.source-chip:hover:not(:disabled) {
  background: var(--surface-hover);
}
.source-chip--on {
  border-color: color-mix(in srgb, var(--state-success) 45%, transparent);
  background: var(--state-success-tint);
  color: var(--state-success-text);
}
.source-chip:disabled {
  cursor: not-allowed;
  opacity: 0.6;
}

.ref-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  border-radius: 999px;
  background: var(--surface-chip);
  padding: 2px 8px;
  font-size: 11px;
  color: var(--text-secondary);
}

.artifact {
  margin-top: 10px;
  overflow: hidden;
  border: 1px solid var(--border-hairline, var(--border-default));
  border-radius: var(--r-card);
  background: var(--surface-panel);
}
.artifact__head {
  display: flex;
  align-items: center;
  gap: 6px;
  border-bottom: 1px solid var(--border-hairline, var(--border-default));
  padding: 7px 10px;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-primary);
}
.artifact__chart {
  height: 240px;
  width: 100%;
}
.artifact__table-wrap {
  max-height: 280px;
  overflow: auto;
}
.artifact__table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}
.artifact__table th,
.artifact__table td {
  border-bottom: 1px solid var(--border-hairline, var(--border-default));
  padding: 5px 10px;
  text-align: left;
  white-space: nowrap;
}
.artifact__table th {
  position: sticky;
  top: 0;
  background: var(--surface-panel);
  color: var(--text-secondary);
  font-weight: 600;
}

.tool-steps {
  display: flex;
  flex-direction: column;
  gap: 3px;
  margin-bottom: 6px;
  border-radius: var(--r-card);
  background: var(--surface-chip);
  padding: 6px 10px;
}
.tool-steps__title {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-tertiary);
}
.tool-steps__item {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  color: var(--text-secondary);
}

.thinking-card {
  border-radius: var(--r-card);
  background: var(--surface-chip);
  padding: 6px 10px;
}
.thinking-head {
  display: flex;
  width: 100%;
  align-items: center;
  gap: 6px;
  background: transparent;
  border: none;
  padding: 0;
  font-size: 12px;
  color: var(--text-secondary);
  cursor: pointer;
}
.thinking-body {
  margin-top: 6px;
  max-height: 200px;
  overflow-y: auto;
  font-size: 11px;
  line-height: 1.6;
  color: var(--text-tertiary);
  white-space: pre-wrap;
}

/* 输入壳：无边框 + 轻阴影，聚焦反馈同样落在聊天框本体（去描边、加深 box-shadow，
   与 ChatView 工作流助手 tab 的 composer 视觉口径一致） */
.composer-shell {
  border-radius: var(--r-feature);
  background: var(--surface-panel);
  padding: 10px 4px 2px;
  box-shadow:
    0 0 0 1px var(--border-default),
    var(--shadow-1);
}
.composer-shell:focus-within {
  box-shadow:
    0 0 0 1px var(--border-default),
    var(--shadow-1),
    0 0 0 1px var(--ring-color),
    0 0 0 3px var(--ring-color);
}
.composer-input:focus-visible {
  outline: none;
  box-shadow: none;
}
.composer-input {
  padding: 0 10px;
}
.composer-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: var(--r-field);
  background: transparent;
  padding: 6px;
  color: var(--text-secondary);
  cursor: pointer;
}
.composer-btn:hover:not(:disabled) {
  background: var(--surface-hover);
  color: var(--text-primary);
}
.composer-btn:disabled {
  cursor: not-allowed;
  opacity: 0.4;
}
.composer-btn--send {
  color: var(--text-primary);
}
.composer-btn--stop {
  color: var(--state-danger);
}

.chat-stat {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--text-tertiary);
}
.wf-line {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 6px;
}
.wf-line__meta {
  font-size: 11px;
  color: var(--text-tertiary);
}
</style>
