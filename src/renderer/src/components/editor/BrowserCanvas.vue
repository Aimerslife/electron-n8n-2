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
  action: [payload: { kind: 'click' | 'fill' | 'extract' | 'hover' | 'wait'; element: PickedElement }]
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
/** 顶部只保留「拾取元素」：浏览器由页面编辑器启动，未启动时点击给出报错提示 */
function togglePick(): void {
  if (!store.connected) {
    ui.toast(t('editor.browser.notStartedTitle'), 'danger', t('editor.browser.startFirst'))
    return
  }
  store.setPicking(!store.picking)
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
  <section class="canvas">
    <!-- 工具条 -->
    <header class="toolbar">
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

      <input
        v-model="urlDraft"
        class="url-input"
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
        <span v-if="!shotsOpen && runShots.length" class="mono shot-count">{{ runShots.length }}</span>
      </UiButton>

      <span class="spacer" />

      <!-- 运行投屏：测试运行时把正式运行的浏览器画面接到这块舞台上，只读不可操作 -->
      <span v-if="store.mirroring" class="mirror-badge">
        <UiStatusDot status="running" :size="6" />
        <span class="mirror-text">{{ runningNode || t('editor.browser.runMirror') }}</span>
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

      <span v-if="store.connected || store.mirroring" class="meta mono">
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
      class="stage"
      :class="{ picking: store.picking, 'shots-mode': shotsOpen }"
      tabindex="0"
      @keydown="onKeyDown"
      @mousedown.capture="focusProxy"
    >
      <!-- 视图②：运行过程。点一张卡片 = 回到浏览器视图并展示该节点的画面 -->
      <div v-if="shotsOpen" class="shots-grid">
        <p v-if="!runShots.length" class="shots-empty">{{ t('editor.browser.shotsEmpty') }}</p>
        <button
          v-for="shot in runShots"
          :key="`${shot.nodeKey}-${shot.ts}`"
          type="button"
          class="shot-card"
          :class="{ active: activeShot?.ts === shot.ts }"
          :title="`${shot.nodeName} · ${shot.durationMs}ms`"
          @click="openShot(shot)"
        >
          <img :src="shot.dataUrl" alt="" class="shot-thumb" draggable="false" />
          <span class="shot-foot">
            <span class="shot-name">{{ shot.nodeName }}</span>
            <span class="shot-ms mono">{{ shot.durationMs }}ms</span>
          </span>
          <span class="shot-state" :class="`st-${shot.status}`" />
        </button>
      </div>

      <!-- 视图①：内嵌浏览器（实时画面 / 回看中的快照） -->
      <template v-else>
        <img
          v-if="shownFrame"
          ref="frameEl"
          class="frame"
          :class="{ mirror: store.mirroring && !activeShot }"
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
        <div v-else-if="store.mirroring" class="waiting">
          <UiStatusDot status="running" :size="8" />
          <span>{{ t('editor.browser.runMirrorWaiting') }}</span>
        </div>

        <!-- opening 也走等待态：否则点击启动后、会话就绪前那几百毫秒会闪一下「未启动」 -->
        <div v-else-if="store.connected || store.opening" class="waiting">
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
      <div v-if="activeShot && !shotsOpen" class="shot-badge">
        <UiIcon name="camera" />
        <span class="shot-badge-name">{{ activeShot.nodeName }}</span>
        <span class="shot-badge-state mono" :class="`s-${activeShot.status}`">
          {{ activeShot.status === 'failed' ? t('project.status.failed') : t('project.status.success') }}
        </span>
        <button type="button" class="shot-badge-x" :title="t('editor.browser.shotLive')" @click="activeShot = null">
          <UiIcon name="times" />
        </button>
      </div>

      <!-- 浮出动作条：点选元素后不再需要跑到右侧面板 -->
      <Transition name="slide-up">
        <div v-if="store.picked && store.picking" class="action-bar shadow-2" :style="actionBarStyle">
          <span class="picked-tag mono">{{
            store.picked.id ? `#${store.picked.id}` : `<${store.picked.tag}>`
          }}</span>
          <span class="confidence" :class="`t-${confidenceTone}`">
            {{ (store.picked.confidence * 100).toFixed(0) }}%
          </span>
          <span
            v-if="store.picked.framePath.length"
            class="frame-tag mono"
            :title="`iframe: ${store.picked.framePath.join(' >> ')}`"
          >
            iframe
          </span>
          <span class="divider" />
          <button class="act" @click="emit('action', { kind: 'click', element: store.picked! })">
            {{ t('editor.browser.actions.click') }}
          </button>
          <button class="act" @click="emit('action', { kind: 'fill', element: store.picked! })">
            {{ t('editor.browser.actions.fill') }}
          </button>
          <button class="act" @click="emit('action', { kind: 'extract', element: store.picked! })">
            {{ t('editor.browser.actions.extract') }}
          </button>
          <button class="act" @click="emit('action', { kind: 'hover', element: store.picked! })">
            {{ t('editor.browser.actions.hover') }}
          </button>
          <button class="act" @click="emit('action', { kind: 'wait', element: store.picked! })">
            {{ t('editor.browser.actions.wait') }}
          </button>
        </div>
      </Transition>

      <!-- 拾取提示条 -->
      <div v-if="store.picking" class="pick-hint">
        <UiIcon name="bullseye" />
        <span>{{ t('editor.browser.pickHint') }}</span>
      </div>

      <!-- 输入代理：只负责接住 IME 组合与粘贴，内容转发后立即清空（见 focusProxy 的说明） -->
      <textarea
        ref="imeProxy"
        class="ime-proxy"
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
    <footer v-if="store.statuses.length" class="status-line">
      <span
        v-for="(line, index) in store.statuses.slice(-1)"
        :key="index"
        class="status-item"
        :class="`l-${line.level}`"
      >
        <UiIcon name="info" />
        {{ line.message }}
      </span>
      <span class="spacer" />
      <span class="mono dim">{{ store.title || '—' }}</span>
    </footer>
  </section>
</template>

<style scoped>
.canvas {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  min-height: 0;
  background: var(--surface-sunken);
}

.toolbar {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: none;
  height: 40px;
  padding: 0 10px;
  border-bottom: 1px solid var(--border-default);
  background: var(--surface-panel);
}

.spacer {
  flex: 1;
}

.url-input {
  flex: 1;
  min-width: 0;
  max-width: 420px;
  height: var(--h-input-sm);
  padding: 0 10px;
  border: 1px solid var(--border-default);
  /* Aura：输入框 8px 圆角 */
  border-radius: var(--r-field);
  background: var(--surface-sunken);
  color: var(--text-primary);
  font-family: var(--font-mono);
  font-size: var(--fs-control-sm);
  outline: none;
  transition: border-color var(--t-fast) var(--ease);
}

.url-input:focus {
  border-color: var(--border-strong);
}

.url-input::placeholder {
  color: var(--text-tertiary);
}

.meta {
  font-size: 11px;
  color: var(--text-tertiary);
  white-space: nowrap;
}

.shot-count {
  margin-left: 4px;
  font-size: 10.5px;
  color: var(--text-tertiary);
}

/* ---------------- 运行过程视图 ---------------- */
.stage.shots-mode {
  align-items: stretch;
  justify-content: flex-start;
}

.shots-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(190px, 1fr));
  align-content: start;
  gap: 12px;
  width: 100%;
  padding: 16px;
  overflow: auto;
}

.shots-empty {
  grid-column: 1 / -1;
  margin: 0;
  padding: 24px 0;
  text-align: center;
  font-size: 11px;
  color: var(--text-tertiary);
}

.shot-card {
  position: relative;
  width: 100%;
  padding: 5px;
  border: 1px solid var(--border-default);
  border-radius: var(--r-card);
  background: var(--surface-panel);
  font-family: inherit;
  text-align: left;
  cursor: pointer;
  transition: border-color var(--t-fast) var(--ease), box-shadow var(--t-fast) var(--ease);
}

.shot-card:hover {
  border-color: var(--border-strong);
}

.shot-card.active {
  border-color: var(--ring-border);
  box-shadow: 0 0 0 2px var(--ring-color);
}

.shot-thumb {
  display: block;
  width: 100%;
  height: 108px;
  object-fit: cover;
  object-position: top left;
  border-radius: var(--r-field);
  background: var(--surface-sunken);
}

.shot-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  margin-top: 3px;
}

.shot-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
  color: var(--text-secondary);
}

.shot-ms {
  flex: none;
  font-size: 10px;
  color: var(--text-tertiary);
}

/* 状态点复用运行状态色：绿=成功、红=失败 */
.shot-state {
  position: absolute;
  top: 6px;
  right: 6px;
  width: 6px;
  height: 6px;
  border-radius: var(--r-circle);
  box-shadow: 0 0 0 1px var(--surface-panel);
}
.shot-state.st-success {
  background: var(--state-success);
}
.shot-state.st-failed {
  background: var(--state-danger);
}

/* 回看角标：浮在舞台左上角，明确「不是实时画面」 */
.shot-badge {
  position: absolute;
  top: 10px;
  left: 10px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: calc(100% - 20px);
  padding: 3px 6px 3px 8px;
  border: 1px solid var(--border-default);
  border-radius: var(--r-chip);
  background: var(--surface-panel);
  box-shadow: var(--shadow-2);
  font-size: 11px;
  color: var(--text-secondary);
}

.shot-badge-name {
  max-width: 160px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 500;
  color: var(--text-primary);
}

.shot-badge-state.s-success {
  color: var(--state-success);
}
.shot-badge-state.s-failed {
  color: var(--state-danger);
}

.shot-badge-x {
  display: inline-flex;
  padding: 2px;
  border: none;
  background: transparent;
  color: var(--text-tertiary);
  cursor: pointer;
}

.shot-badge-x:hover {
  color: var(--text-primary);
}

.stage {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  flex: 1;
  min-height: 0;
  overflow: hidden;
  outline: none;
}

.stage.picking {
  cursor: crosshair;
}

/**
 * 输入代理：1×1 透明 textarea。
 * 不能用 display:none / visibility:hidden —— 那样拿不到焦点，IME 组合和 paste 都会失效；
 * pointer-events:none 是为了不挡住舞台上的鼠标转发，聚焦由 focusProxy 显式完成。
 */
.ime-proxy {
  position: absolute;
  left: 0;
  top: 0;
  width: 1px;
  height: 1px;
  padding: 0;
  border: 0;
  outline: none;
  opacity: 0;
  overflow: hidden;
  resize: none;
  pointer-events: none;
}

.frame {
  display: block;
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
  border: 1px solid var(--border-default);
  border-radius: var(--r-card);
  background: var(--surface-panel);
  user-select: none;
}

/* 运行投屏：画面只读。运行浏览器由引擎驱动，这里再转发鼠标会变成「人机抢同一个页面」 */
.frame.mirror {
  pointer-events: none;
  cursor: default;
}

.mirror-badge {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border: 1px solid color-mix(in srgb, var(--state-running) 40%, transparent);
  border-radius: var(--r-chip);
  background: color-mix(in srgb, var(--state-running) 12%, transparent);
  color: var(--state-running);
  font-size: 11px;
  white-space: nowrap;
}

/* 节点名可能很长（选择器命名的节点），工具条不能被撑爆 */
.mirror-text {
  max-width: 150px;
  overflow: hidden;
  text-overflow: ellipsis;
}

.waiting {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 11px;
  color: var(--text-tertiary);
}

.action-bar {
  position: absolute;
  z-index: var(--z-popover);
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 4px 6px;
  /* 浮层：Aura 的浮层圆角 10–12px，并允许用 shadow-float 抬到平面之上 */
  border-radius: var(--r-inner);
  background: var(--surface-inverse);
  color: var(--text-inverse);
  box-shadow: var(--shadow-float);
}

.picked-tag {
  max-width: 140px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
  opacity: 0.8;
}

/* iframe 归属标记：让「这个元素是在 iframe 里拾到的」在动作条上一眼可见 */
.frame-tag {
  padding: 1px 6px;
  border-radius: var(--r-pill);
  background: rgba(255, 255, 255, 0.16);
  font-size: 10px;
  letter-spacing: 0.02em;
}

.confidence {
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

.confidence.t-success {
  color: var(--state-success);
}
.confidence.t-warning {
  color: var(--state-warning);
}
.confidence.t-danger {
  color: var(--state-danger);
}

.divider {
  width: 1px;
  height: 14px;
  margin: 0 3px;
  background: currentColor;
  opacity: 0.25;
}

.act {
  height: 24px;
  padding: 0 9px;
  border: none;
  /* Aura：按钮恒为 12px 圆角，绝不使用胶囊按钮 */
  border-radius: var(--r-btn);
  background: transparent;
  color: inherit;
  font-family: inherit;
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
  transition: background var(--t-fast) var(--ease);
}

.act:hover {
  background: color-mix(in srgb, currentColor 22%, transparent);
}

.pick-hint {
  position: absolute;
  left: 50%;
  bottom: 12px;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: var(--r-card);
  background: var(--surface-inverse);
  color: var(--text-inverse);
  font-size: 11px;
  white-space: nowrap;
  box-shadow: var(--shadow-float);
}

.status-line {
  display: flex;
  align-items: center;
  gap: 10px;
  flex: none;
  height: 26px;
  padding: 0 10px;
  border-top: 1px solid var(--border-default);
  background: var(--surface-panel);
  font-size: 11px;
}

.status-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.status-item.l-warn {
  color: var(--state-warning);
}
.status-item.l-error {
  color: var(--state-danger);
}
.status-item.l-info {
  color: var(--text-tertiary);
}

.dim {
  color: var(--text-tertiary);
  max-width: 320px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
