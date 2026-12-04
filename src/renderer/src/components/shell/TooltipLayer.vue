<script setup lang="ts">
/**
 * 原生 title 气泡的替代层（全局，挂在 App 根层）。
 *
 * 为什么必须有这一层：Chromium 的 title 气泡是浏览器自绘的灰白小窗 ——
 *  - 无法跟随主题（亮/暗色里都是一块灰白），和本项目的 Aura 语言不兼容；
 *  - 文本里有换行或一长串不可断行字符（路由、URL、JSON 值）时，会被撑成
 *    一大片灰白方块，盖住下面的界面（路由芯片、响应 JSON、引用预览都踩过）。
 *
 * 接管方式：指针进入带 title 的元素时先把 title 摘掉（原生气泡因此永不触发），
 * 由这枚自制小浮层显示；离开时把 title 还回去，DOM/可访问性信息不丢。
 * 文本做了归一化：换行 → 间隔点，超长截断，因此不会再出现大面积遮挡。
 */
import { onBeforeUnmount, onMounted, ref } from 'vue'

/** 超过这个长度就截断：气泡只负责「提示」，细节留给原界面 */
const MAX_TEXT = 140
/** 悬浮多久后出现：太短会随鼠标满天飞 */
const SHOW_DELAY = 360
/** 光标与气泡之间的间隙 */
const GAP = 6
/** 气泡离视口左右边缘的最小距离 */
const EDGE = 88

const visible = ref(false)
const label = ref('')
const above = ref(true)
const pos = ref({ x: 0, y: 0 })

let timer: ReturnType<typeof setTimeout> | undefined
/** 当前接管中的元素与其原始 title（离开时原样还回去） */
let host: HTMLElement | null = null
let savedTitle = ''
/** 最近一次的指针位置：气泡贴光标显示 */
const pointer = { x: 0, y: 0 }

function normalize(raw: string): string {
  const text = raw.replace(/\s*\n+\s*/g, ' · ').replace(/\s{2,}/g, ' ').trim()
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text
}

/**
 * 贴着光标定位（而不是元素中心）：像路由芯片这种横跨整个标题栏的元素，
 * 按元素居中会把气泡甩到离光标很远的地方。
 */
function place(): void {
  above.value = pointer.y > 56
  pos.value = {
    x: Math.min(Math.max(pointer.x, EDGE), window.innerWidth - EDGE),
    y: above.value ? pointer.y - GAP - 6 : pointer.y + GAP + 12
  }
}

/** 只收起气泡：title 仍保持摘除状态，避免光标还在元素上时原生气泡二次弹出 */
function hide(): void {
  clearTimeout(timer)
  visible.value = false
}

/** 彻底释放：把 title 还回去，交还控制权 */
function release(): void {
  hide()
  // 只在宿主没有 title 时才还回接管时的旧值：若 Vue 在接管期间更新过 :title
  // （如主题按钮的提示跟随主题状态变化），DOM 上已是最新文案，不能拿旧值覆盖 ——
  // 否则 Vue 的 diff 认为属性已是新值不再重写，提示会永久停留在旧文案（落后一拍）。
  if (host && savedTitle && !host.hasAttribute('title')) host.setAttribute('title', savedTitle)
  host = null
  savedTitle = ''
}

/**
 * 接管期间宿主的 :title 若被 Vue 更新（DOM 上重新出现 title），同步新文案并再次摘除：
 * 气泡内容与 savedTitle 都跟着走，避免「点完按钮提示还是上一个主题」的错位。
 */
function syncHostTitle(): void {
  if (!host) return
  const current = host.getAttribute('title')
  if (!current) return
  savedTitle = current
  label.value = normalize(current)
  host.removeAttribute('title')
  place()
}

function onMouseOver(event: MouseEvent): void {
  pointer.x = event.clientX
  pointer.y = event.clientY

  const target = event.target as HTMLElement | null
  // 光标还在接管中的元素内部：检查 :title 是否被 Vue 更新过，同步后沿用当前气泡
  if (host && target && host.contains(target)) {
    syncHostTitle()
    return
  }

  const el = target?.closest?.('[title]') as HTMLElement | null
  if (!el) {
    release()
    return
  }

  // 换目标：先把上一个还回去，再接管这一个
  release()
  const title = el.getAttribute('title') ?? ''
  if (!title.trim()) return

  host = el
  savedTitle = title
  // 摘掉 title：这一步是「原生灰白块不再出现」的关键
  el.removeAttribute('title')
  label.value = normalize(title)
  place()
  timer = setTimeout(() => (visible.value = true), SHOW_DELAY)
}

function onMouseOut(event: MouseEvent): void {
  if (!host) return
  const next = event.relatedTarget as Node | null
  // 在接管的元素内部移动（子元素之间）不算离开
  if (next && host.contains(next)) return
  release()
}

/** 交互 / 滚动时只收起气泡，title 留在接管状态（光标可能仍停在同一元素上） */
function onInteract(): void {
  hide()
}

onMounted(() => {
  document.addEventListener('mouseover', onMouseOver, true)
  document.addEventListener('mouseout', onMouseOut, true)
  document.addEventListener('mousedown', onInteract, true)
  document.addEventListener('keydown', onInteract, true)
  window.addEventListener('scroll', onInteract, true)
  window.addEventListener('blur', onInteract)
})

onBeforeUnmount(() => {
  document.removeEventListener('mouseover', onMouseOver, true)
  document.removeEventListener('mouseout', onMouseOut, true)
  document.removeEventListener('mousedown', onInteract, true)
  document.removeEventListener('keydown', onInteract, true)
  window.removeEventListener('scroll', onInteract, true)
  window.removeEventListener('blur', onInteract)
  release()
})
</script>

<template>
  <div
    v-if="visible"
    class="pointer-events-none fixed z-[var(--z-tooltip)] max-w-[280px] rounded-[var(--r-chip)] px-[8px] py-[5px] text-[11px] leading-[1.45] shadow-[var(--shadow-2)]"
    :class="above ? '-translate-x-1/2 -translate-y-full' : '-translate-x-1/2'"
    :style="{
      left: `${pos.x}px`,
      top: `${pos.y}px`,
      background: 'var(--surface-inverse)',
      color: 'var(--text-inverse)'
    }"
    role="tooltip"
  >
    {{ label }}
  </div>
</template>
