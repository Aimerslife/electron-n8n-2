<script setup lang="ts">
/**
 * 机器人照射背光（全局，挂在 App 根层覆盖所有页面）。
 *
 * Lab 页启动机器人后：
 *  - 一团橙色光晕在窗口内缓慢漂移：透明度直接消费全局 robot store 的灯光强度（0~1），
 *    与机器人动画同节奏渐亮渐暗，鼠标移动时以小幅视差缓动；
 *  - 其他页面（非 Lab，Lab 自带整套灯光场景）左上角额外亮起一块橙色模糊背景，
 *    让「机器人开着灯」在任意页面都有可感知的在场感；
 *  - fixed + pointer-events:none，纯视觉层，不挡任何交互、不参与布局。
 * 机器人电源关闭（Lab 页开关 / 兜底归零）后光晕与背景块一同消失。
 */
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import { useRobotStore } from '@/stores/robot'

const robot = useRobotStore()
const route = useRoute()

/** Lab 页有机器人本体的完整灯光场景，角落背景块只给其他页面 */
const cornerGlowOn = computed(() => route.name !== 'lab')

/** 静息位置（视口百分比）：偏左上角 */
const GLOW_BASE = { x: 30, y: 26 }
/** 鼠标视差幅度：光晕只在静息点附近小幅漂移 */
const GLOW_PARALLAX = 0.12
/** 缓动系数：每帧只向目标靠近 4%，形成迟滞的漂移感 */
const GLOW_EASE = 0.04

const glowPos = ref({ ...GLOW_BASE })
let glowTarget = { ...GLOW_BASE }
let glowRaf = 0

function onGlowMouse(event: MouseEvent): void {
  const nx = (event.clientX / window.innerWidth) * 100
  const ny = (event.clientY / window.innerHeight) * 100
  glowTarget = {
    x: GLOW_BASE.x + (nx - 50) * GLOW_PARALLAX,
    y: GLOW_BASE.y + (ny - 50) * GLOW_PARALLAX
  }
}

function tickGlow(): void {
  glowRaf = requestAnimationFrame(tickGlow)
  // 灯灭时不更新，避免无意义的逐帧重渲染
  if (robot.light <= 0.001) return
  glowPos.value = {
    x: glowPos.value.x + (glowTarget.x - glowPos.value.x) * GLOW_EASE,
    y: glowPos.value.y + (glowTarget.y - glowPos.value.y) * GLOW_EASE
  }
}

onMounted(() => {
  window.addEventListener('mousemove', onGlowMouse, { passive: true })
  glowRaf = requestAnimationFrame(tickGlow)
})

onUnmounted(() => {
  window.removeEventListener('mousemove', onGlowMouse)
  cancelAnimationFrame(glowRaf)
})
</script>

<template>
  <div
    class="robot-glow"
    :style="{ opacity: robot.light, '--gx': `${glowPos.x}%`, '--gy': `${glowPos.y}%` }"
    aria-hidden="true"
  />
  <div
    class="robot-corner-glow"
    :style="{ opacity: cornerGlowOn ? robot.light : 0 }"
    aria-hidden="true"
  />
</template>

<style scoped>
/*
 * 光团样式：中心位置由 --gx/--gy 提供，径向渐变向四周柔和发散后归于透明；
 * 透明度由内联 style 绑定（= 机器人灯光强度），这里只管形状与配色。
 */
.robot-glow {
  position: fixed;
  inset: 0;
  z-index: 30;
  pointer-events: none;
  background: radial-gradient(42% 46% at var(--gx, 30%) var(--gy, 26%),
      rgba(255, 156, 60, 0.09),
      rgba(255, 140, 40, 0.035) 50%,
      rgba(255, 140, 40, 0) 78%);
}

/* 暗黑主题：与 .ig-grid 同一套「加色点亮」规则 —— 暗底上低透明度橙的普通
   叠色不可见，screen 混合 + 加浓渐变让漂移光团在暗色页面可感知。 */
html[data-theme='dark'] .robot-glow {
  mix-blend-mode: screen;
  background: radial-gradient(42% 46% at var(--gx, 30%) var(--gy, 26%),
      rgba(255, 156, 60, 0.22),
      rgba(255, 140, 40, 0.1) 50%,
      rgba(255, 140, 40, 0) 78%);
}

/*
 * 左上角模糊背景块（仅非 Lab 页）：一大团橙色光斑悬在左上~页面中心之间，
 * 径向渐变长尾发散（等效大半径模糊，比 filter:blur 省 GPU），边缘无痕融入页面；
 * 透明度由内联 style 绑定（= 机器人灯光强度），路由切换时平滑淡入淡出。
 */
.robot-corner-glow {
  position: fixed;
  top: -80px;
  left: -50px;
  width: 420px;
  height: 380px;
  z-index: 30;
  pointer-events: none;
  background: radial-gradient(closest-side at 52% 52%,
      rgba(255, 156, 60, 0.045),
      rgba(255, 150, 50, 0.02) 45%,
      rgba(255, 140, 40, 0.01) 72%,
      rgba(255, 140, 40, 0) 100%);
  transition: opacity 0.45s ease;
}

/* 暗黑主题：角落光斑同样走「加色点亮」（screen + 加浓），非 Lab 页的
   「机器人开着灯」在场感在暗色下依然成立。 */
html[data-theme='dark'] .robot-corner-glow {
  mix-blend-mode: screen;
  background: radial-gradient(closest-side at 52% 52%,
      rgba(255, 156, 60, 0.13),
      rgba(255, 150, 50, 0.06) 45%,
      rgba(255, 140, 40, 0.03) 72%,
      rgba(255, 140, 40, 0) 100%);
}
</style>
