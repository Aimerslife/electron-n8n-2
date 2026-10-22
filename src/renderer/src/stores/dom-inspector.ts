/**
 * DOM 结构图交互状态。
 *
 * 放在 store 而不是面板内部：面板是 `v-if` 挂载的，切到「配置」再切回来时
 * 展开状态、当前定位节点都必须还在；而且「点击页面 → 定位结构块」发生时
 * 面板可能压根没打开，需要先把请求暂存下来。
 */
import { defineStore } from 'pinia'
import type { DomLayoutMode } from '@/lib/dom-flow-layout'

export const useDomInspectorStore = defineStore('dom-inspector', () => {
  const expanded = ref<Set<string>>(new Set())
  const selected = ref<string | null>(null)
  const flash = ref<string | null>(null)
  const layoutMode = ref<DomLayoutMode>('layered')
  const filter = ref('')
  /** 待处理定位（面板未挂载时暂存，挂载后消费） */
  const pendingLocate = ref<string | null>(null)
  /** 面板未打开时点到了页面元素 → 轨道上打红点 */
  const hasUnseen = ref(false)
  const panelMounted = ref(false)

  let flashTimer: number | undefined

  function setExpanded(paths: Iterable<string>): void {
    expanded.value = new Set(paths)
  }

  function expand(paths: Iterable<string>): void {
    const next = new Set(expanded.value)
    let changed = false
    for (const path of paths) {
      if (!next.has(path)) {
        next.add(path)
        changed = true
      }
    }
    if (changed) expanded.value = next
  }

  function toggle(path: string): void {
    const next = new Set(expanded.value)
    if (next.has(path)) next.delete(path)
    else next.add(path)
    expanded.value = next
  }

  function collapseAll(): void {
    expanded.value = new Set()
  }

  function reset(): void {
    expanded.value = new Set()
    selected.value = null
    flash.value = null
    pendingLocate.value = null
    hasUnseen.value = false
  }

  function select(path: string | null): void {
    selected.value = path
    if (path) hasUnseen.value = false
  }

  function flashNode(path: string): void {
    flash.value = path
    if (flashTimer) window.clearTimeout(flashTimer)
    flashTimer = window.setTimeout(() => {
      if (flash.value === path) flash.value = null
    }, 2200)
  }

  /**
   * 请求定位某个结构节点。
   * 面板已挂载：立刻消费；未挂载：暂存并标记红点，避免强行把用户的面板切走。
   */
  function requestLocate(path: string): void {
    selected.value = path
    pendingLocate.value = path
    if (!panelMounted.value) hasUnseen.value = true
  }

  function consumeLocate(): string | null {
    const path = pendingLocate.value
    pendingLocate.value = null
    return path
  }

  function markSeen(): void {
    hasUnseen.value = false
  }

  function setPanelMounted(value: boolean): void {
    panelMounted.value = value
  }

  return {
    expanded,
    selected,
    flash,
    layoutMode,
    filter,
    pendingLocate,
    hasUnseen,
    panelMounted,
    setExpanded,
    expand,
    toggle,
    collapseAll,
    reset,
    select,
    flashNode,
    requestLocate,
    consumeLocate,
    markSeen,
    setPanelMounted
  }
})
