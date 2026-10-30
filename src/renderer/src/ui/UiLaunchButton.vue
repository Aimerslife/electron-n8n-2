<script setup lang="ts">
/**
 * 金属发光按钮（从 Lab 页那颗 LAUNCH 圆钮提炼出来的通用组件）。
 *
 * 两种形态共用同一套「金属面板 + 内阴影 + 霓虹扫光」视觉：
 *  - `shape="circle"`：大号圆形主按钮（默认），文案按字母做波浪呼吸；
 *  - `shape="pill"`：常规高度胶囊按钮，可以直接替换工具栏里的普通按钮。
 *
 * 尺寸不是写死的像素，而是 `--lb` 一个变量驱动整棵子树（百分比 + calc），
 * 所以 sm/md/lg 只改一个数，内部所有层级、字号、光斑都等比缩放。
 *
 * 状态：
 *  - `v-model:active`：点亮态（扫光旋转 + 文字波浪），点击时自动切换；
 *  - `loading`：禁用交互并显示跳动圆点；
 *  - `disabled`：禁用态（降透明、去光效）。
 */
import { computed } from 'vue'

type Shape = 'circle' | 'pill'
type Size = 'sm' | 'md' | 'lg'

const props = withDefaults(
  defineProps<{
    /** 主文案；圆形形态会按字母逐字做波浪动画，建议 4–8 个字符 */
    label?: string
    /** 副文案（未点亮时显示的提示，例如 START） */
    hint?: string
    shape?: Shape
    size?: Size
    disabled?: boolean
    loading?: boolean
  }>(),
  {
    label: 'LAUNCH',
    hint: 'START',
    shape: 'circle',
    size: 'md',
    disabled: false,
    loading: false
  }
)

/** 点亮态：由外部控制时传 v-model:active，不传则组件内部自己切换 */
const active = defineModel<boolean>('active', { default: false })

const emit = defineEmits<{ click: [event: MouseEvent] }>()

/** 逐字母渲染，`--i` 用来做波浪延迟 */
const letters = computed(() => Array.from(props.label))

const interactive = computed(() => !props.disabled && !props.loading)

function handleClick(event: MouseEvent): void {
  if (!interactive.value) return
  active.value = !active.value
  emit('click', event)
}
</script>

<template>
  <button
    v-if="shape === 'circle'"
    type="button"
    class="launch-btn"
    :class="[`size-${size}`, { 'is-active': active || loading, 'is-disabled': disabled }]"
    :disabled="disabled || loading"
    :aria-pressed="active"
    @click="handleClick"
  >
    <span class="back">
      <span class="spot-shadow" />
      <span class="mid">
        <span class="spot-main" />
        <span class="btn">
          <span class="spot-light" />
          <span class="center">
            <span class="icon">
              <slot name="icon">
                <svg viewBox="0 0 43 43" fill="none" xmlns="http://www.w3.org/2000/svg">
                  <rect x="10" y="10" width="23" height="23" rx="2" stroke="#BBE7E9" stroke-width="4"
                    shape-rendering="crispEdges" />
                  <rect x="17" y="17" width="9" height="9" rx="2" fill="#BBE7E9" />
                </svg>
              </slot>
            </span>
            <span class="launch">
              <span v-for="(letter, index) in letters" :key="index" :style="{ '--i': index + 1 }">
                {{ letter }}
              </span>
            </span>
            <span class="start">
              <span class="text1">{{ loading ? '…' : hint }}</span>
              <span class="text2">
                <span v-for="dot in 3" :key="dot" :style="{ '--n': dot }">.</span>
              </span>
            </span>
          </span>
        </span>
      </span>
    </span>
  </button>

  <button
    v-else
    type="button"
    class="pill-btn"
    :class="[`size-${size}`, { 'is-active': active || loading, 'is-disabled': disabled }]"
    :disabled="disabled || loading"
    :aria-pressed="active"
    @click="handleClick"
  >
    <span class="pill-face">
      <span class="pill-glow" />
      <span class="pill-content">
        <span class="pill-icon">
          <slot name="icon" />
        </span>
        <span class="pill-label">{{ loading ? '…' : label }}</span>
      </span>
    </span>
  </button>
</template>

<style scoped>
/* ---------- 设备材质色板 ----------
   两种形态共用：拟物渲染（金属面板/霓虹光斑）不随主题变化，
   与 Monaco 主题内置 hex 同理；集中定义，不散落各处。 */
.launch-btn,
.pill-btn {
  --dev-back-hi: #5e5e61;     /* 外环金属亮面 */
  --dev-back-lo: #212123;     /* 外环金属暗面 */
  --dev-edge: #7c7c7c;        /* 外缘投影 */
  --dev-black: #000;          /* 深井 */
  --dev-spot: #66a7fb;        /* 蓝色扫光 */
  --dev-face: #424242;        /* 按钮面 */
  --dev-face-deep: #232323;   /* 按钮芯 */
  --dev-text: #595959;        /* 未点亮文字 */
  --dev-text-active: #333;    /* 点亮文字 */
  --dev-text-hint: #737373;   /* 副文案 */
  --dev-pill-hi: #4a4a4d;     /* 胶囊亮面 */
  --dev-pill-mid: #232325;    /* 胶囊中部 */
  --dev-pill-lo: #2e2e31;     /* 胶囊底 */
  --dev-pill-text: #d8d8d8;   /* 胶囊文字 */
  --dev-wave: #c6c6c6;        /* 波浪峰色 */
}

/* ---------- 圆形态 ---------- */
.launch-btn {
  --lb: 140px;
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: var(--lb);
  height: var(--lb);
  padding: 0;
  border: 0;
  background: transparent;
  cursor: pointer;
  user-select: none;
  -webkit-tap-highlight-color: transparent;
  transition: transform 0.2s var(--ease, ease);
}

.launch-btn.size-sm {
  --lb: 96px;
}

.launch-btn.size-lg {
  --lb: 188px;
}

.launch-btn.is-disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.back {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;
  border-radius: 50%;
  background-image: linear-gradient(0deg, var(--dev-back-hi) 20%, var(--dev-back-lo));
  box-shadow:
    inset 0 1px 1px rgba(255, 255, 255, 0.3),
    inset 0 3px 5px rgba(255, 255, 255, 0.6),
    inset 0 -6px 2px rgba(255, 255, 255, 0.05),
    inset 0 -3px 0 rgba(0, 0, 0, 0.15),
    inset -2px 5px 0 rgba(0, 0, 0, 0.3),
    inset 2px 5px 0 rgba(0, 0, 0, 0.3),
    0 -11px 22px 2px rgba(255, 255, 255, 0.39),
    0 6px 22px 2px rgba(0, 0, 0, 0.5),
    0 2px 6px var(--dev-edge);
}

.spot-shadow {
  position: absolute;
  width: 74%;
  height: 21%;
  background: rgba(71, 164, 239, 0.9);
  opacity: 0;
  filter: blur(20px) brightness(1.1);
}

.mid {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  width: 82.4%;
  height: 82.4%;
  border-radius: 50%;
  background: var(--dev-black);
  box-shadow:
    0 0 5px var(--dev-black),
    0 1px 2px rgba(255, 255, 255, 0.8);
}

.mid::before {
  content: '';
  position: absolute;
  z-index: 5;
  width: 100%;
  height: 100%;
  border-radius: 50%;
  box-shadow: inset 0 -18px 27px rgba(0, 0, 0, 0.8);
  pointer-events: none;
}

.spot-main {
  position: absolute;
  width: 103%;
  height: 19%;
  background: var(--dev-spot);
  opacity: 0;
  filter: blur(15px) brightness(1.5);
}

.btn {
  z-index: 3;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 94.2%;
  height: 94.2%;
  border-radius: 50%;
  background: var(--dev-face);
  box-shadow:
    0 -1px 2px rgba(255, 255, 255, 0.5),
    inset 0 -13px 26px rgba(0, 0, 0, 0.8);
  transition: transform 0.2s ease, box-shadow 0.2s ease;
}

.spot-light {
  position: absolute;
  width: 110%;
  height: 20%;
  opacity: 0;
  background: rgba(104, 151, 255, 0.6);
  filter: blur(20px) brightness(1.1);
}

.center {
  z-index: 4;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  /* 三行（图标 / LAUNCH / START）之间的竖向间距：随直径缩放，约 4px@188 */
  gap: calc(var(--lb) * 0.026);
  width: 85.6%;
  height: 85.6%;
  border-radius: 50%;
  background: var(--dev-face-deep);
}

.icon svg {
  display: block;
  width: calc(var(--lb) * 0.138);
  height: auto;
  filter: brightness(1) grayscale(1);
  transition: filter 1.5s ease;
}

.launch {
  display: flex;
  font-size: calc(var(--lb) * 0.101);
  line-height: 1.1;
  color: var(--dev-text);
  letter-spacing: 0.01em;
}

/*
 * START 与「...」这两行是绝对定位的叠层（做交叉淡入），
 * 所以 .start 必须自己撑出高度，否则高度为 0、文字会压到上面的 LAUNCH 上。
 */
.start {
  position: relative;
  display: block;
  min-width: calc(var(--lb) * 0.34);
  height: calc(var(--lb) * 0.105);
  font-size: calc(var(--lb) * 0.064);
  line-height: calc(var(--lb) * 0.105);
  color: var(--dev-text-hint);
  text-align: center;
}

.start > .text1,
.start > .text2 {
  position: absolute;
  top: 0;
  left: 50%;
  transform: translateX(-50%);
  white-space: nowrap;
}

.text1 {
  transition: transform 0.5s ease, opacity 0.5s ease;
}

.text2 {
  opacity: 0;
}

/* ---------- 点亮态 ---------- */
.is-active .spot-shadow,
.is-active .spot-main,
.is-active .spot-light {
  opacity: 0.9;
  animation: lb-spot 1.9s linear infinite;
}

.is-active .icon svg {
  filter: brightness(1.15);
}

.is-active .launch {
  color: var(--dev-text-active);
}

.is-active .launch > span {
  animation: lb-wave 1.8s calc(var(--i) * -0.13s) infinite;
}

.is-active .text1 {
  transform: translateX(calc(-50% + 10px));
  opacity: 0;
}

.is-active .text2 {
  opacity: 1;
  animation: lb-dots 0.5s forwards;
}

.is-active .text2 > span {
  animation: lb-wave 1.8s calc(var(--n) * -0.13s) infinite;
}

.launch-btn:active:not(.is-disabled) .btn {
  transform: scale(0.94);
  box-shadow:
    0 -1px 2px rgba(255, 255, 255, 0.3),
    inset 0 0 10px rgba(0, 0, 0, 0.24),
    inset 0 -13px 26px rgba(0, 0, 0, 0.8);
}

/* ---------- 胶囊形态 ---------- */
.pill-btn {
  --lb: 32px;
  display: inline-flex;
  padding: 0;
  border: 0;
  background: transparent;
  cursor: pointer;
  user-select: none;
}

.pill-btn.size-sm {
  --lb: 26px;
}

.pill-btn.size-lg {
  --lb: 40px;
}

.pill-btn.is-disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.pill-face {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  height: var(--lb);
  padding: 0 calc(var(--lb) * 0.45);
  border-radius: 999px;
  background-image: linear-gradient(0deg, var(--dev-pill-hi) 0%, var(--dev-pill-mid) 60%, var(--dev-pill-lo) 100%);
  box-shadow:
    inset 0 1px 1px rgba(255, 255, 255, 0.28),
    inset 0 -2px 3px rgba(0, 0, 0, 0.55),
    0 2px 6px rgba(0, 0, 0, 0.35);
  transition: transform 0.2s ease, box-shadow 0.2s ease;
}

.pill-glow {
  position: absolute;
  inset: -60% -20%;
  background: radial-gradient(closest-side, rgba(102, 167, 251, 0.55), transparent 70%);
  opacity: 0;
  transition: opacity 0.3s ease;
  pointer-events: none;
}

.pill-content {
  position: relative;
  z-index: 1;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  /* 字号跟着高度走，但不低于 11px：sm 尺寸下仍要能读清中文 */
  font-size: max(11px, calc(var(--lb) * 0.36));
  font-weight: 500;
  line-height: 1;
  color: var(--dev-pill-text);
  letter-spacing: 0.02em;
  white-space: nowrap;
}

.pill-icon :deep(svg) {
  width: calc(var(--lb) * 0.42);
  height: calc(var(--lb) * 0.42);
}

.pill-btn:hover:not(.is-disabled) .pill-glow,
.pill-btn.is-active .pill-glow {
  opacity: 1;
}

.pill-btn.is-active .pill-content {
  color: var(--text-inverse);
}

.pill-btn:active:not(.is-disabled) .pill-face {
  transform: scale(0.97);
  box-shadow:
    inset 0 2px 6px rgba(0, 0, 0, 0.6),
    0 1px 2px rgba(0, 0, 0, 0.3);
}

/* ---------- 动画 ---------- */
@keyframes lb-spot {
  0% {
    transform: rotate(0deg);
  }

  100% {
    transform: rotate(360deg);
  }
}

@keyframes lb-wave {
  0% {
    opacity: 0.7;
  }

  50% {
    color: var(--dev-wave);
    opacity: 1;
  }

  100% {
    opacity: 0.7;
  }
}

@keyframes lb-dots {
  0% {
    transform: translateX(-80%);
  }

  100% {
    transform: translateX(-50%);
  }
}

@media (prefers-reduced-motion: reduce) {
  .is-active .spot-shadow,
  .is-active .spot-main,
  .is-active .spot-light,
  .is-active .launch > span,
  .is-active .text2 > span {
    animation: none;
  }
}
</style>
