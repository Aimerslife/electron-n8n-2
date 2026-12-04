<script setup lang="ts">
/**
 * 内嵌浏览器画布（CDP 截图流方案）。
 *
 * 坐标契约：渲染层负责把「显示坐标」换算成「视口坐标」，主进程只做转发。
 * 这样 devicePixelRatio 与容器缩放的换算只发生在这一处。
 */
import type { PickedElement } from '@shared/browser'
import type { RunNodeShot } from '@shared/types'
import { useBrowserStore, VIEWPORT_PRESETS } from '@/stores/browser'
import { useRunStore } from '@/stores/run'
import InputText from 'primevue/inputtext'
import UiButton from '@/ui/UiButton.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiSelect from '@/ui/UiSelect.vue'
import UiStatusDot from '@/ui/UiStatusDot.vue'
import UiEmpty from '@/ui/UiEmpty.vue'
import UiIcon from '@/ui/UiIcon.vue'

const props = defineProps<{
  workflowId: string
  targetUrl: string
  /** 运行投屏时正在执行的节点名：让「画面 + 在做什么」能对上 */
  runningNode?: string | null
  /** 当前运行 id：用于筛出本次运行的节点快照 */
  runId?: string | null
}>()
const emit = defineEmits<{
  action: [payload: { kind: 'click' | 'fill' | 'extract' | 'hover' | 'wait' | 'exists'; element: PickedElement }]
  /** 普通点击（非拾取模式）后上报视口坐标：父层用它反查命中的流程节点 */
  locate: [point: { x: number; y: number }]
}>()

const store = useBrowserStore()
const run = useRunStore()

/* ---------------- 运行过程快照 ---------------- */
const shotsOpen = ref(false)
/** 正在回看的节点快照：非 null 时舞台显示它，而不是实时画面 */
const activeShot = ref<RunNodeShot | null>(null)

const runShots = computed(() =>
  props.runId ? run.shots.filter((shot) => shot.runId === props.runId) : []
)
const shownFrame = computed(() => activeShot.value?.dataUrl ?? store.frame)

/** 点过程卡片：切回浏览器视图，把该节点的画面放到舞台上 */
function openShot(shot: RunNodeShot): void {
  activeShot.value = shot
  shotsOpen.value = false
}

/** 当前回看的是第几张：角标计数与左右切换都用它 */
const shotIndex = computed(() => {
  const current = activeShot.value
  if (!current) return -1
  return runShots.value.findIndex((shot) => shot.ts === current.ts)
})

/** 左右切换回看：首尾循环，连看几张不用回过程面板重新点卡片 */
function stepShot(delta: 1 | -1): void {
  const list = runShots.value
  if (!list.length) return
  const index = shotIndex.value
  if (index < 0) {
    activeShot.value = delta === 1 ? list[0] : list[list.length - 1]
    return
  }
  activeShot.value = list[(index + delta + list.length) % list.length]
}

// 换了运行 / 重新开跑后，旧快照会被清掉，此时回看态必须一起退出，否则舞台停在幽灵画面上
watch(runShots, (next) => {
  const current = activeShot.value
  if (current && !next.some((shot) => shot.ts === current.ts)) activeShot.value = null
})

const stage = ref<HTMLElement | null>(null)
const frameEl = ref<HTMLImageElement | null>(null)
const stageSize = ref({ width: 0, height: 0 })
const preset = ref('desktop')
const urlDraft = ref('')
/**
 * 默认不跟随舞台宽度：进入时就是 1440×900 的桌面视口。
 * 跟随舞台会把视口压到中间栏的宽度（~1000），页面命中窄屏断点、布局和真实桌面浏览器不一致；
 * 需要贴合舞台时点工具条上的「适应宽度」即可。
 */
const fitWidth = ref(false)

let observer: ResizeObserver | null = null

function bindResize(): void {
  if (!stage.value) return
  observer?.disconnect()
  observer = new ResizeObserver((entries) => {
    const rect = entries[0]?.contentRect
    if (!rect) return
    stageSize.value = { width: Math.round(rect.width), height: Math.round(rect.height) }
    // 视口随容器联动：容器宽度变化时同步 setViewportSize，保证画面不拉伸
    void syncViewportToStage()
  })
  observer.observe(stage.value)
}

async function syncViewportToStage(): Promise<void> {
  if (!store.connected || !fitWidth.value || !stage.value) return
  const rect = stage.value.getBoundingClientRect()
  const width = Math.max(320, Math.round(rect.width))
  const height = Math.max(240, Math.round(rect.height))
  if (Math.abs(width - store.viewport.width) < 8 && Math.abs(height - store.viewport.height) < 8) {
    return
  }
  await store.applyViewport({ width, height })
}

watch(
  () => store.connected,
  (connected) => {
    if (connected) {
      urlDraft.value = store.url
      window.setTimeout(bindResize, 60)
    }
  }
)

watch(
  () => store.url,
  (next) => {
    if (next) urlDraft.value = next
  }
)

onBeforeUnmount(() => {
  observer?.disconnect()
})

/* ---------------- 拾取 ---------------- */
/**
 * 顶部只保留「拾取元素」。
 * 测试运行失败/停止时 run:end 可能还没到、编辑器会话尚未建立：
 * 先把最近一次运行会话转成可交互预览，再进入拾取，而不是让用户先手动启动浏览器。
 */
async function togglePick(): Promise<void> {
  if (!store.connected && !(await store.adoptLastRunSession())) {
    ui.toast(t('editor.browser.notStartedTitle'), 'danger', t('editor.browser.startFirst'))
    return
  }
  await store.setPicking(!store.picking)
}

async function close(): Promise<void> {
  await store.close()
}

async function applyPreset(value: string): Promise<void> {
  preset.value = value
  const found = VIEWPORT_PRESETS.find((p) => p.value === value)
  if (!found) return
  fitWidth.value = false
  await store.applyViewport({ width: found.width, height: found.height })
}

function backToFit(): void {
  fitWidth.value = true
  void syncViewportToStage()
}

/* ---------------- 输入事件反转发 ---------------- */
function toViewport(event: MouseEvent): { x: number; y: number } {
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  const x = ((event.clientX - rect.left) / rect.width) * store.viewport.width
  const y = ((event.clientY - rect.top) / rect.height) * store.viewport.height
  return { x: Math.round(x), y: Math.round(y) }
}

let hoverRaf = 0

function onMouseMove(event: MouseEvent): void {
  if (!store.sessionId) return
  const point = toViewport(event)
  // 节流到每帧一次，避免 15fps 画面配 120Hz 鼠标事件把 IPC 打满
  if (hoverRaf) return
  hoverRaf = window.requestAnimationFrame(() => {
    hoverRaf = 0
    void store.sendMouseMove(point.x, point.y)
  })
}

function onMouseDown(event: MouseEvent): void {
  if (!store.sessionId) return
  const point = toViewport(event)
  void store.sendMouse('down', point.x, point.y, { button: mapButton(event.button), clickCount: event.detail })
}

/** 定位联动的节流：连点/双击只探测一次 */
const LOCATE_THROTTLE_MS = 150
let lastLocateAt = 0

function onMouseUp(event: MouseEvent): void {
  if (!store.sessionId) return
  const point = toViewport(event)
  void store.sendMouse('up', point.x, point.y, { button: mapButton(event.button), clickCount: event.detail })

  // 拾取模式下点击被页面脚本拦截，联动走 picked 事件，这里不重复探测
  if (event.button !== 0 || store.picking) return
  const now = Date.now()
  if (now - lastLocateAt < LOCATE_THROTTLE_MS) return
  lastLocateAt = now
  emit('locate', point)
}

function onWheel(event: WheelEvent): void {
  if (!store.sessionId) return
  event.preventDefault()
  const point = toViewport(event)
  void store.sendWheel(point.x, point.y, event.deltaX, event.deltaY)
}

function onContextMenu(event: MouseEvent): void {
  event.preventDefault()
}

const SPECIAL_KEYS = new Set([
  'Enter',
  'Tab',
  'Backspace',
  'Delete',
  'Escape',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown'
])

/**
 * 输入代理：一个透明 textarea。
 *
 * 为什么需要它：IME（拼音、日文、手写）的组合过程只发生在**可编辑元素**上，而
 * `keydown` 在组合期间拿到的是 `Process` / `Unidentified`，真正的汉字永远拿不到；
 * 浏览器的 `paste` 事件同样只在可编辑元素上触发。所以把焦点放在这个 1×1 的代理上，
 * 由它收字符和剪贴板，再转成 `insertText` 发给页面。
 */
const imeProxy = ref<HTMLTextAreaElement | null>(null)
/** 组合中：拼音中途的 input 不是最终文本，必须等 compositionend */
let composing = false

function focusProxy(event: MouseEvent): void {
  // 过程视图不需要键盘转发：它是回看界面，代理抢焦点反而会让卡片按钮无法获得焦点
  if (!store.connected || shotsOpen.value) return
  const el = imeProxy.value
  const host = event.currentTarget as HTMLElement | null
  if (!el || !host) return
  // 阻止默认聚焦：stage 自己也是 tabindex=0，不拦的话焦点会被它抢走，代理随即失焦
  event.preventDefault()
  // 代理跟着光标走：输入法候选框才会出现在用户正在看的位置
  const rect = host.getBoundingClientRect()
  el.style.left = `${Math.round(event.clientX - rect.left)}px`
  el.style.top = `${Math.round(event.clientY - rect.top)}px`
  el.focus({ preventScroll: true })
}

/** 把代理里攒下的文本一次性送给页面，然后清空 —— 代理本身绝不留内容 */
function flushProxy(): void {
  const el = imeProxy.value
  if (!el || !el.value) return
  const value = el.value
  el.value = ''
  store.sendText(value)
}

function onProxyInput(event: InputEvent): void {
  if (composing || event.isComposing) return
  flushProxy()
}

function onCompositionStart(): void {
  composing = true
}

function onCompositionEnd(): void {
  composing = false
  // Chromium 在 compositionend 后还会补一个 input（此时 value 已被清空），不会重复发送
  flushProxy()
}

function onProxyPaste(event: ClipboardEvent): void {
  const text = event.clipboardData?.getData('text/plain') ?? ''
  if (!text) return
  // 阻止 textarea 自己插入：否则 input 事件会把同一段文本再发一遍
  event.preventDefault()
  store.sendText(text)
}

function onKeyDown(event: KeyboardEvent): void {
  // 回看态不转发按键：否则方向键/字符会打到后台运行页面上
  if (activeShot.value) return
  if (!store.sessionId) return
  // 组合中的按键属于输入法，转发拼音会变成在页面里打一串无关字母
  if (event.isComposing || composing) return

  if (event.ctrlKey || event.metaKey) {
    // 粘贴交给 paste 事件：只发 Ctrl+V 按键带不过剪贴板内容
    if (event.key.toLowerCase() === 'v') return
    // 其余组合键必须 preventDefault，否则 Ctrl+W 之类会先被宿主窗口吃掉
    if (event.key.length === 1) {
      event.preventDefault()
      const modifier = event.ctrlKey ? 'Control' : 'Meta'
      void store.sendPress(`${modifier}+${event.key.toLowerCase()}`)
    }
    return
  }
  if (event.altKey) return

  // 普通字符（含中文）不再逐键发送：统一走代理的 input / compositionend，避免重复
  if (SPECIAL_KEYS.has(event.key)) {
    event.preventDefault()
    void store.sendPress(event.key)
  }
}

function mapButton(button: number): 'left' | 'middle' | 'right' {
  if (button === 1) return 'middle'
  if (button === 2) return 'right'
  return 'left'
}

/* ---------------- 拾取结果 → 浮出动作条 ---------------- */
const actionBarStyle = computed(() => {
  const element = store.picked
  const image = frameEl.value
  const stageBox = stage.value
  // 依赖 stageSize 以便容器尺寸变化时重新计算位置
  void stageSize.value
  if (!element || !image || !stageBox) return { display: 'none' }

  const imageRect = image.getBoundingClientRect()
  const stageRect = stageBox.getBoundingClientRect()
  const sourceWidth = store.frameSize.width || store.viewport.width
  const sourceHeight = store.frameSize.height || store.viewport.height
  const ratioX = imageRect.width / sourceWidth
  const ratioY = imageRect.height / sourceHeight

  const x = imageRect.left - stageRect.left + element.boundingBox.x * ratioX
  const y = imageRect.top - stageRect.top + (element.boundingBox.y + element.boundingBox.height) * ratioY

  return {
    left: `${Math.min(Math.max(8, x), Math.max(8, stageRect.width - 320))}px`,
    top: `${Math.min(Math.max(8, y + 6), Math.max(8, stageRect.height - 46))}px`
  }
})

const confidenceTone = computed(() => {
  const value = store.picked?.confidence ?? 0
  if (value >= 0.8) return 'success'
  if (value >= 0.5) return 'warning'
  return 'danger'
})
import { useI18n } from 'vue-i18n'
import { useUiStore } from '@/stores/ui'

const { t } = useI18n()
const ui = useUiStore()
</script>

<template>
  <section class="flex flex-1 min-w-0 min-h-0 flex-col">
    <!-- 工具条 -->
    <header class="flex h-[40px] flex-none items-center gap-[var(--pad-chip)] border-b border-hairline bg-surface px-[var(--pad-panel-sm)]">
      <UiIconButton
        icon="arrow-left"
        size="sm"
        :title="t('editor.browser.back')"
        :disabled="!store.connected"
        @click="store.goBack()"
      />
      <UiIconButton
        icon="sync"
        size="sm"
        :title="t('editor.browser.reload')"
        :disabled="!store.connected"
        @click="store.reload()"
      />

      <InputText
        v-model="urlDraft"
        class="!h-[var(--h-input-sm)] w-full max-w-[420px] !flex-1 !rounded-[var(--r-input)] !border !border-hairline !bg-[var(--surface-sunken)] !px-[var(--pad-panel-sm)] !font-[var(--font-mono)] !text-[var(--fs-control-sm)] !text-1"
        spellcheck="false"
        placeholder="https://"
        :disabled="!store.connected"
        @keydown.enter="store.navigate(urlDraft)"
      />

      <!-- 视图切换：内嵌浏览器 ↔ 运行过程。两个是同一块舞台的两种内容，不是叠加层 -->
      <UiButton
        size="sm"
        :variant="shotsOpen ? 'primary' : 'secondary'"
        :icon="shotsOpen ? 'desktop' : 'camera'"
        :title="t('editor.browser.shotsHint')"
        @click="shotsOpen = !shotsOpen"
      >
        {{ shotsOpen ? t('editor.browser.liveView') : t('editor.browser.shots') }}
        <span v-if="!shotsOpen && runShots.length" class="ml-[4px] font-[var(--font-mono)] text-[11px] text-3">{{ runShots.length }}</span>
      </UiButton>

      <span class="flex-1" />

      <!-- 运行投屏：测试运行时把正式运行的浏览器画面接到这块舞台上，只读不可操作 -->
      <span
        v-if="store.mirroring"
        class="inline-flex flex-none items-center gap-[5px] whitespace-nowrap rounded-[var(--r-chip)] px-[8px] py-[2px] text-[11px] text-[var(--state-running)] [background:color-mix(in_srgb,var(--state-running)_12%,transparent)] [border:1px_solid_color-mix(in_srgb,var(--state-running)_40%,transparent)]"
      >
        <UiStatusDot status="running" :size="6" />
        <span class="max-w-[150px] overflow-hidden text-ellipsis">{{ runningNode || t('editor.browser.runMirror') }}</span>
      </span>

      <UiSelect
        v-if="store.connected"
        size="sm"
        :model-value="preset"
        :options="VIEWPORT_PRESETS.map((p) => ({ value: p.value, label: p.label }))"
        @update:model-value="applyPreset"
      />
      <UiButton
        v-if="store.connected && !fitWidth"
        variant="ghost"
        size="sm"
        icon="expand"
        :title="t('editor.browser.fitWidth')"
        @click="backToFit"
      >
        {{ t('editor.browser.fit') }}
      </UiButton>

      <span v-if="store.connected || store.mirroring" class="whitespace-nowrap font-[var(--font-mono)] text-[11px] text-3">
        {{ store.viewport.width }}×{{ store.viewport.height }} · {{ store.fps }}fps
      </span>

      <UiButton
        v-if="!store.mirroring"
        :variant="store.picking ? 'primary' : 'secondary'"
        size="sm"
        :icon="store.picking ? 'stop-circle' : 'bullseye'"
        @click="togglePick"
      >
        {{ store.picking ? t('editor.browser.exitPick') : t('editor.browser.enterPick') }}
      </UiButton>
      <UiIconButton
        v-if="store.connected"
        icon="power-off"
        size="sm"
        :title="t('editor.browser.close')"
        @click="close"
      />
    </header>

    <!-- 舞台：内嵌浏览器 / 运行过程 是同一块区域的两种视图，互斥切换 -->
    <div
      ref="stage"
      class="relative flex flex-1 min-h-0 items-center justify-center overflow-hidden outline-none"
      :class="[
        store.picking && 'cursor-crosshair',
        shotsOpen && 'items-stretch justify-start'
      ]"
      tabindex="0"
      @keydown="onKeyDown"
      @mousedown.capture="focusProxy"
    >
      <!-- 视图②：运行过程。点一张卡片 = 回到浏览器视图并展示该节点的画面 -->
      <div v-if="shotsOpen" class="grid w-full content-start gap-[var(--pad-panel-md)] overflow-auto p-[16px] grid-cols-[repeat(auto-fill,minmax(190px,1fr))]">
        <p v-if="!runShots.length" class="col-span-full m-0 px-0 py-[24px] text-center text-[11px] text-3">{{ t('editor.browser.shotsEmpty') }}</p>
        <UiButton
          v-for="shot in runShots"
          :key="`${shot.nodeKey}-${shot.ts}`"
          variant="bare"
          class="relative w-full cursor-pointer border border-hairline rounded-[var(--r-card)] bg-surface p-[5px] text-left transition-[border-color,box-shadow] duration-[var(--t-fast)] hover:border-[var(--border-strong)]"
          :class="activeShot?.ts === shot.ts && '!border-[var(--ring-border)] [box-shadow:0_0_0_2px_var(--ring-color)]'"
          :title="`${shot.nodeName} · ${shot.durationMs}ms`"
          @click="openShot(shot)"
        >
          <img :src="shot.dataUrl" alt="" class="block h-[108px] w-full rounded-[var(--r-field)] bg-[var(--surface-sunken)] object-cover [object-position:top_left]" draggable="false" />
          <span class="mt-[3px] flex items-center justify-between gap-[4px]">
            <span class="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-[11px] text-2">{{ shot.nodeName }}</span>
            <span class="flex-none font-[var(--font-mono)] text-[11px] text-3">{{ shot.durationMs }}ms</span>
          </span>
          <span
            class="absolute right-[6px] top-[6px] h-[6px] w-[6px] rounded-full [box-shadow:0_0_0_1px_var(--surface-panel)]"
            :class="shot.status === 'failed' ? 'bg-[var(--state-danger)]' : 'bg-[var(--state-success)]'"
          />
        </UiButton>
      </div>

      <!-- 视图①：内嵌浏览器（实时画面 / 回看中的快照） -->
      <template v-else>
        <img
          v-if="shownFrame"
          ref="frameEl"
          class="board-frame-border block max-h-full max-w-full select-none border border-hairline rounded-[var(--r-card)] bg-surface object-contain"
          :class="store.mirroring && !activeShot && 'pointer-events-none cursor-default'"
          :src="shownFrame"
          draggable="false"
          :alt="t('editor.browser.alt')"
          @mousemove="onMouseMove"
          @mousedown="onMouseDown"
          @mouseup="onMouseUp"
          @wheel="onWheel"
          @contextmenu="onContextMenu"
        />

        <!-- 运行中但还没有浏览器节点开页面：不能显示「未启动」，否则用户以为投屏坏了 -->
        <div v-else-if="store.mirroring" class="flex items-center gap-[8px] text-[11px] text-3">
          <UiStatusDot status="running" :size="8" />
          <span>{{ t('editor.browser.runMirrorWaiting') }}</span>
        </div>

        <!-- opening 也走等待态：否则点击启动后、会话就绪前那几百毫秒会闪一下「未启动」 -->
        <div v-else-if="store.connected || store.opening" class="flex items-center gap-[8px] text-[11px] text-3">
          <UiStatusDot status="running" :size="8" />
          <span>{{ t('editor.browser.waitingFirstFrame') }}</span>
        </div>

        <!-- 只有「没启动过浏览器」才显示空态：它属于这条分支链的最后一档 -->
        <UiEmpty
          v-else
          icon="play-circle"
          :title="t('editor.browser.notStartedTitle')"
          :description="t('editor.browser.notStartedDesc')"
        />
      </template>

      <!-- 回看角标：独立于上面的分支链，明确「现在看的不是实时画面」 -->
      <div
        v-if="activeShot && !shotsOpen"
        class="absolute left-[10px] top-[10px] inline-flex max-w-[calc(100%-20px)] items-center gap-[var(--pad-chip)] rounded-[var(--r-chip)] border border-hairline bg-surface px-[var(--pad-chip)] py-[3px] pl-[8px] text-[11px] text-2 shadow-[var(--shadow-2)]"
      >
        <UiIcon name="camera" />
        <span class="max-w-[160px] overflow-hidden text-ellipsis whitespace-nowrap font-500 text-1">{{ activeShot.nodeName }}</span>
        <span
          class="font-[var(--font-mono)]"
          :class="activeShot.status === 'failed' ? 'text-[var(--state-danger)]' : 'text-[var(--state-success)]'"
        >
          {{ activeShot.status === 'failed' ? t('project.status.failed') : t('project.status.success') }}
        </span>
        <UiButton
          variant="bare"
          class="inline-flex cursor-pointer p-[2px] text-3 hover:text-1"
          :title="t('editor.browser.shotLive')"
          @click="activeShot = null"
        >
          <UiIcon name="times" />
        </UiButton>
      </div>

      <!-- 快照翻页：左右逐张看，浮在画布底部中间 -->
      <div
        v-if="activeShot && !shotsOpen"
        class="absolute bottom-[12px] left-1/2 z-[var(--z-popover)] inline-flex -translate-x-1/2 select-none items-center gap-[2px] rounded-[var(--r-chip)] border border-hairline bg-surface px-[4px] py-[2px] text-2 shadow-[var(--shadow-2)]"
      >
        <UiButton
          variant="bare"
          class="inline-flex cursor-pointer p-[5px] text-2 transition-colors duration-[var(--t-fast)] hover:text-1"
          :title="t('editor.browser.shotPrev')"
          @click="stepShot(-1)"
        >
          <UiIcon name="chevron-left" />
        </UiButton>
        <span class="min-w-[46px] text-center font-[var(--font-mono)] tabular text-[11px]">
          {{ shotIndex + 1 }} / {{ runShots.length }}
        </span>
        <UiButton
          variant="bare"
          class="inline-flex cursor-pointer p-[5px] text-2 transition-colors duration-[var(--t-fast)] hover:text-1"
          :title="t('editor.browser.shotNext')"
          @click="stepShot(1)"
        >
          <UiIcon name="chevron-right" />
        </UiButton>
      </div>

      <!-- 浮出动作条：点选元素后不再需要跑到右侧面板 -->
      <Transition name="slide-up">
        <div
          v-if="store.picked && store.picking"
          class="absolute z-[var(--z-popover)] flex items-center gap-[4px] rounded-[var(--r-inner)] bg-[var(--surface-inverse)] px-[var(--pad-chip)] py-[4px] text-[var(--text-inverse)] shadow-[var(--shadow-float)]"
          :style="actionBarStyle"
        >
          <span class="max-w-[140px] overflow-hidden text-ellipsis whitespace-nowrap font-[var(--font-mono)] text-[11px] opacity-80">{{
            store.picked.id ? `#${store.picked.id}` : `<${store.picked.tag}>`
          }}</span>
          <span
            class="text-[11px] tabular"
            :class="confidenceTone === 'success'
              ? 'text-[var(--state-success)]'
              : confidenceTone === 'warning'
                ? 'text-[var(--state-warning)]'
                : 'text-[var(--state-danger)]'"
          >
            {{ (store.picked.confidence * 100).toFixed(0) }}%
          </span>
          <span
            v-if="store.picked.framePath.length"
            class="rounded-full bg-white/16 px-[var(--pad-chip)] py-[1px] font-[var(--font-mono)] text-[11px] tracking-[0.02em]"
            :title="`iframe: ${store.picked.framePath.join(' >> ')}`"
          >
            iframe
          </span>
          <span class="mx-[3px] h-[14px] w-px bg-current opacity-25" />
          <UiButton variant="bare" class="h-[24px] cursor-pointer rounded-[var(--r-btn)] px-[9px] text-[11px] font-500 text-inherit transition-colors duration-[var(--t-fast)] hover:[background:color-mix(in_srgb,currentColor_22%,transparent)]" @click="emit('action', { kind: 'click', element: store.picked! })">
            {{ t('editor.browser.actions.click') }}
          </UiButton>
          <UiButton variant="bare" class="h-[24px] cursor-pointer rounded-[var(--r-btn)] px-[9px] text-[11px] font-500 text-inherit transition-colors duration-[var(--t-fast)] hover:[background:color-mix(in_srgb,currentColor_22%,transparent)]" @click="emit('action', { kind: 'fill', element: store.picked! })">
            {{ t('editor.browser.actions.fill') }}
          </UiButton>
          <UiButton variant="bare" class="h-[24px] cursor-pointer rounded-[var(--r-btn)] px-[9px] text-[11px] font-500 text-inherit transition-colors duration-[var(--t-fast)] hover:[background:color-mix(in_srgb,currentColor_22%,transparent)]" @click="emit('action', { kind: 'extract', element: store.picked! })">
            {{ t('editor.browser.actions.extract') }}
          </UiButton>
          <UiButton variant="bare" class="h-[24px] cursor-pointer rounded-[var(--r-btn)] px-[9px] text-[11px] font-500 text-inherit transition-colors duration-[var(--t-fast)] hover:[background:color-mix(in_srgb,currentColor_22%,transparent)]" @click="emit('action', { kind: 'hover', element: store.picked! })">
            {{ t('editor.browser.actions.hover') }}
          </UiButton>
          <UiButton variant="bare" class="h-[24px] cursor-pointer rounded-[var(--r-btn)] px-[9px] text-[11px] font-500 text-inherit transition-colors duration-[var(--t-fast)] hover:[background:color-mix(in_srgb,currentColor_22%,transparent)]" @click="emit('action', { kind: 'wait', element: store.picked! })">
            {{ t('editor.browser.actions.wait') }}
          </UiButton>
          <UiButton variant="bare" class="h-[24px] cursor-pointer rounded-[var(--r-btn)] px-[9px] text-[11px] font-500 text-inherit transition-colors duration-[var(--t-fast)] hover:[background:color-mix(in_srgb,currentColor_22%,transparent)]" @click="emit('action', { kind: 'exists', element: store.picked! })">
            {{ t('editor.browser.actions.exists') }}
          </UiButton>
        </div>
      </Transition>

      <!-- 拾取提示条 -->
      <div
        v-if="store.picking"
        class="absolute bottom-[12px] left-1/2 flex -translate-x-1/2 items-center gap-[var(--pad-chip)] whitespace-nowrap rounded-[var(--r-card)] bg-[var(--surface-inverse)] px-[var(--pad-panel-md)] py-[var(--pad-chip)] text-[11px] text-[var(--text-inverse)] shadow-[var(--shadow-float)]"
      >
        <UiIcon name="bullseye" />
        <span>{{ t('editor.browser.pickHint') }}</span>
      </div>

      <!-- 输入代理：只负责接住 IME 组合与粘贴，内容转发后立即清空（见 focusProxy 的说明） -->
      <textarea
        ref="imeProxy"
        class="pointer-events-none absolute left-0 top-0 h-px w-px resize-none overflow-hidden border-0 p-0 opacity-0 outline-none"
        aria-hidden="true"
        tabindex="-1"
        autocomplete="off"
        @input="onProxyInput"
        @compositionstart="onCompositionStart"
        @compositionend="onCompositionEnd"
        @paste="onProxyPaste"
      />
    </div>

    <!-- 状态行 -->
    <footer v-if="store.statuses.length" class="flex h-[26px] flex-none items-center gap-[var(--pad-panel-sm)] border-t border-hairline bg-surface px-[var(--pad-panel-sm)] text-[11px]">
      <span
        v-for="(line, index) in store.statuses.slice(-1)"
        :key="index"
        class="inline-flex min-w-0 items-center gap-[5px] overflow-hidden text-ellipsis whitespace-nowrap"
        :class="line.level === 'warn'
          ? 'text-[var(--state-warning)]'
          : line.level === 'error'
            ? 'text-[var(--state-danger)]'
            : 'text-3'"
      >
        <UiIcon name="info" />
        {{ line.message }}
      </span>
      <span class="flex-1" />
      <span class="max-w-[320px] overflow-hidden text-ellipsis whitespace-nowrap font-[var(--font-mono)] text-3">{{ store.title || '—' }}</span>
    </footer>
  </section>
</template>
