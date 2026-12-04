<script setup lang="ts">
/**
 * 独立浏览器窗口视图（单例 detached 窗口直落 /browser?detached=1）。
 *
 * 解决的问题：进入循环体编辑后主窗口画布被 v-show 隐藏，拾取与观看运行没有落点——
 * 独立窗口让这两件事在哪个编辑层级都可用。
 *
 * 会话零复制：主进程会话池的事件广播遍历所有窗口（App.vue 已统一 bindEvents），
 * 这里只做两件事：
 *  1. 接收主窗口推来的会话快照（EVENT_CH.browserWindowSync），把本地镜像指向
 *     同一个预览会话（可交互拾取）或投屏运行（只读画面），帧流按 id 自动跟上；
 *  2. 画布动作回传主窗口（api.app.relayBrowserPick → 主窗口生成 / 反查节点）。
 */
import { onBeforeUnmount, onMounted, ref } from 'vue'
import type { BrowserWindowSync } from '@shared/api'
import type { PickedElement } from '@shared/browser'
import BrowserCanvas from '@/components/editor/BrowserCanvas.vue'
import { api, ev, onEvent } from '@/lib/api'
import { useBrowserStore } from '@/stores/browser'

const browser = useBrowserStore()
/** 投屏中的运行 id（镜像运行画面时非空），透传给画布筛运行快照 */
const runId = ref<string | null>(null)
/** 去重键：同值快照不重放（attachRun 会清帧，重放会让画面闪一下） */
let lastSyncKey = ''

function applySync(payload: BrowserWindowSync): void {
  const key = `${payload.sessionId ?? ''}|${payload.runId ?? ''}`
  if (key === lastSyncKey) return
  lastSyncKey = key
  runId.value = payload.runId
  if (payload.runId) {
    browser.attachRun(payload.runId)
    return
  }
  if (payload.sessionId) {
    // 不重连、只改镜像指向：帧流按 sessionId 过滤，切会话后新帧自动跟上
    browser.adoptSession(payload.sessionId)
    return
  }
  // 双空 = 预览已关且无投屏：清镜像态，画面由 closed 事件收尾
  browser.detachRun()
}

/** 拾取动作条 → 回传主窗口生成节点 */
function onCanvasAction(payload: { kind: string; element: PickedElement }): void {
  void api.app.relayBrowserPick({ type: 'action', ...payload }).catch(() => undefined)
}

/** 非拾取点击 → 回传主窗口反查命中的流程节点 */
function onCanvasLocate(point: { x: number; y: number }): void {
  void api.app.relayBrowserPick({ type: 'locate', ...point }).catch(() => undefined)
}

let offSync: (() => void) | null = null

onMounted(() => {
  offSync = onEvent(ev.browserWindowSync, applySync)
  // 挂载拉一次初始快照：did-finish-load 的补推可能早于本组件订阅，主动兜底
  void api.app
    .browserWindowState()
    .then((state) => applySync(state.sync))
    .catch(() => undefined)
})

onBeforeUnmount(() => {
  offSync?.()
  offSync = null
})
</script>

<template>
  <!-- 独立窗口唯一职责：铺满窗口的浏览器画布（工具条 / 拾取 / 动作条都在组件内）。
       外壳底色与主窗口工作区同源（--surface-app 纸白），窗口四周不再是黑底。 -->
  <div class="detached-browser bg-[var(--surface-app)]">
    <BrowserCanvas workflow-id="" target-url="" :run-id="runId" :running-node="null"
      @action="onCanvasAction" @locate="onCanvasLocate" />
  </div>
</template>

<style scoped>
.detached-browser {
  display: flex;
  flex: 1;
  min-height: 0;
  overflow: hidden;
}

/* 画布组件在编辑器里按栅格限宽，独立窗口里放开铺满 */
.detached-browser > :deep(*) {
  flex: 1;
  min-width: 0;
}

/* 去掉浏览器画面的白色 hairline 描边（共享组件的边框只在本窗口摘除，编辑器不受影响） */
.detached-browser :deep(.board-frame-border) {
  border: none;
  border-radius: 0;
}
</style>
