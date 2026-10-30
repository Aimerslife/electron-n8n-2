<script setup lang="ts">
/**
 * 金属方向盘（D-Pad）。
 *
 * 视觉来自 `components/Buttons.vue` 的原型：外层渐变环 + 凹槽 + 可倾斜的旋钮 + 四向箭头。
 * 这里把它抽成可复用组件，主要做了三件事：
 *  1. 尺寸由一个 `--dp` 变量驱动（百分比 + calc），sm/md/lg 只改一个数；
 *  2. 四个方向是真按钮（可聚焦、可回车触发、带 aria-label），不再是纯装饰的 hover 热区；
 *  3. 悬停/聚焦哪个方向由 `data-dir` 驱动，旋钮倾斜与箭头点亮都在 CSS 里完成，不写死 :has 选择器。
 */
import { computed, ref } from 'vue'
import type { Direction } from './types'

const props = withDefaults(
  defineProps<{
    size?: 'sm' | 'md' | 'lg'
    /** 常亮的方向（受控）；悬停时会临时覆盖 */
    active?: Direction | null
    disabled?: boolean
    /** 中心旋钮的无障碍名称 */
    label?: string
  }>(),
  { size: 'md', active: null, disabled: false, label: '中心按钮' }
)

const emit = defineEmits<{
  /** 点击某个方向 */
  select: [direction: Direction]
  /** 点击中心旋钮 */
  press: []
}>()

const DIRECTIONS: Direction[] = ['up', 'right', 'down', 'left']

const hovered = ref<Direction | null>(null)

/** 悬停优先，其次受控的 active；两者都没有就不点亮任何箭头 */
const shown = computed<Direction | null>(() => hovered.value ?? props.active)

function pick(direction: Direction): void {
  if (props.disabled) return
  emit('select', direction)
}

function pressCenter(): void {
  if (props.disabled) return
  emit('press')
}
</script>

<template>
  <div
    class="dpad"
    :class="[`size-${size}`, { 'is-disabled': disabled }]"
    :data-dir="shown ?? ''"
  >
    <div class="dpad-ring">
      <div class="dpad-handle">
        <button
          type="button"
          class="dpad-knob"
          :disabled="disabled"
          :aria-label="label"
          @click="pressCenter"
        >
          <span class="dpad-inner">
            <span v-for="dot in 4" :key="dot" class="dpad-dot" />
          </span>
        </button>
      </div>
    </div>

    <!-- 四向箭头：只做显示，指针事件交给下面的热区 -->
    <span
      v-for="direction in DIRECTIONS"
      :key="direction"
      class="dpad-arrow"
      :class="[`pos-${direction}`, { 'is-active': shown === direction }]"
    >
      <svg viewBox="0 0 1024 1024" aria-hidden="true">
        <path
          d="M512 330.667c14.933 0 29.867 4.267 40.533 14.933l277.334 234.667c27.733 23.467 29.866 64 8.533 89.6-23.467 27.733-64 29.867-89.6 8.533L512 477.867l-236.8 200.533c-27.733 23.467-68.267 19.2-89.6-8.533-23.467-27.733-19.2-68.267 8.533-89.6l277.334-234.667c10.666-10.666 25.6-14.933 40.533-14.933Z"
        />
      </svg>
    </span>

    <!-- 四个方向的热区：旋转 45° 后刚好是「上右下左」四个象限 -->
    <div class="dpad-zones" role="group">
      <button
        v-for="direction in DIRECTIONS"
        :key="direction"
        type="button"
        class="dpad-zone"
        :disabled="disabled"
        :aria-label="direction"
        @click="pick(direction)"
        @pointerenter="hovered = direction"
        @pointerleave="hovered = null"
        @focus="hovered = direction"
        @blur="hovered = null"
      />
    </div>
  </div>
</template>

<style scoped>
.dpad {
  --dp: 200px;
  /*
   * 金属材质固定色板：本组件是「设备渲染物」，材质不随主题变化
   * （与 Monaco 主题内置 hex 同理），但集中在这里而不是散落各处。
   */
  --mat-hi: #f5f8fa;        /* 外环高光 */
  --mat-lo: #9da4a8;        /* 外环暗面 */
  --mat-face: #c5d1da;      /* 凹槽面 */
  --mat-shade: #86969c;     /* 旋钮暗侧 */
  --mat-glow: #eff1f1;      /* 旋钮亮侧 */
  --mat-inner-lo: #adb9bf;  /* 内盘暗侧 */
  --mat-inner-hi: #d4dbdd;  /* 内盘亮侧 */
  --mat-dot: #e7ecef;       /* 定位点 */
  --mat-arrow: #b4b9bd;     /* 箭头默认 */
  --mat-arrow-shadow: #f4f4f4;
  --mat-accent: #e3a560;    /* 点亮琥珀 */
  --mat-accent-glow: #e3a15b;
  position: relative;
  width: var(--dp);
  height: var(--dp);
  user-select: none;
  -webkit-tap-highlight-color: transparent;
}

.dpad.size-sm {
  --dp: 148px;
}

.dpad.size-lg {
  --dp: 260px;
}

.dpad.is-disabled {
  opacity: 0.45;
  pointer-events: none;
}

/* ---------- 三层金属 ---------- */
.dpad-ring {
  display: grid;
  place-items: center;
  width: 100%;
  height: 100%;
  border-radius: 50%;
  background-image: linear-gradient(0deg, var(--mat-hi), var(--mat-lo));
}

.dpad-handle {
  display: grid;
  place-items: center;
  width: 77.5%;
  height: 77.5%;
  border-radius: 50%;
  background: var(--mat-face);
  box-shadow:
    0 0 10px rgba(0, 0, 0, 0.5),
    0 10px 10px rgba(0, 0, 0, 0.2),
    inset 0 0 16px rgba(0, 0, 0, 0.85),
    inset 0 0 24px rgba(0, 0, 0, 0.75),
    inset 0 0 48px rgba(0, 0, 0, 0.2);
  perspective: 300px;
}

.dpad-knob {
  display: grid;
  place-items: center;
  width: 51%;
  height: 51%;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background-image: linear-gradient(0deg, var(--mat-shade), var(--mat-glow));
  box-shadow:
    0 9px 14px rgba(0, 0, 0, 0.5),
    0 19px 8px -2px rgba(0, 0, 0, 0.2),
    0 33px 8px rgba(0, 0, 0, 0.4),
    0 -12px 10px rgba(255, 255, 255, 0.5),
    inset 0 3px 3px rgba(255, 255, 255, 0.6),
    inset 0 -3px 3px rgba(89, 91, 92, 0.6);
  transition: transform 0.25s ease-out, box-shadow 0.25s ease-out;
  cursor: pointer;
}

.dpad-knob:active {
  transform: translateY(1px) scale(0.99);
}

.dpad-inner {
  position: relative;
  width: 83.3%;
  height: 83.3%;
  border-radius: 50%;
  background-image: linear-gradient(180deg, var(--mat-inner-lo), var(--mat-inner-hi));
  box-shadow:
    inset 0 3px 6px rgba(152, 160, 163, 0.4),
    inset 0 -3px 6px rgba(238, 244, 246, 0.4);
}

.dpad-dot {
  position: absolute;
  width: calc(var(--dp) * 0.04);
  height: calc(var(--dp) * 0.04);
  border-radius: 50%;
  background: var(--mat-dot);
  box-shadow:
    0 2px 2px rgba(0, 0, 0, 0.3),
    inset 0 -2px 2px rgba(0, 0, 0, 0.2);
  transform: translate(-50%, -50%);
}

.dpad-dot:nth-child(1) {
  left: 50%;
  top: 10%;
}

.dpad-dot:nth-child(2) {
  left: 90%;
  top: 50%;
}

.dpad-dot:nth-child(3) {
  left: 50%;
  top: 90%;
}

.dpad-dot:nth-child(4) {
  left: 10%;
  top: 50%;
}

/* ---------- 箭头 ---------- */
.dpad-arrow {
  position: absolute;
  width: calc(var(--dp) * 0.15);
  height: calc(var(--dp) * 0.15);
  transform: translate(-50%, -50%);
  pointer-events: none;
  transition: filter 0.2s ease;
}

.dpad-arrow svg {
  display: block;
  width: 100%;
  height: 100%;
  fill: var(--mat-arrow);
  filter: drop-shadow(1px 1px 1px var(--mat-arrow-shadow));
  transition: fill 0.2s ease, filter 0.2s ease;
}

.dpad-arrow.pos-up {
  top: -12%;
  left: 50%;
}

.dpad-arrow.pos-right {
  top: 50%;
  left: 112%;
}

.dpad-arrow.pos-right svg {
  transform: rotate(90deg);
}

.dpad-arrow.pos-down {
  top: 112%;
  left: 50%;
}

.dpad-arrow.pos-down svg {
  transform: rotate(180deg);
}

.dpad-arrow.pos-left {
  top: 50%;
  left: -12%;
}

.dpad-arrow.pos-left svg {
  transform: rotate(-90deg);
}

.dpad-arrow.is-active svg {
  fill: var(--mat-accent);
  filter: brightness(0.9) drop-shadow(0 0 2px var(--mat-accent-glow)) drop-shadow(0 0 1px #fff);
}

/* ---------- 方向热区 ---------- */
.dpad-zones {
  position: absolute;
  inset: 0;
  display: flex;
  flex-wrap: wrap;
  z-index: 3;
  transform: rotate(45deg);
}

.dpad-zone {
  width: 50%;
  height: 50%;
  padding: 0;
  border: 0;
  background: transparent;
  cursor: pointer;
}

.dpad-zone:focus-visible {
  outline: 1px solid var(--ring-border);
  outline-offset: -2px;
  border-radius: 24px;
}

/* ---------- 朝向：旋钮轻微倾斜（原型的 4 个 :has 分支） ---------- */
.dpad[data-dir='up'] .dpad-knob {
  transform: translateY(-5px) rotateX(8deg);
  box-shadow:
    0 7px 14px rgba(0, 0, 0, 0.5),
    0 14px 8px -5px rgba(0, 0, 0, 0.3),
    0 24px 8px rgba(0, 0, 0, 0.4),
    0 -6px 10px rgba(255, 255, 255, 0.5),
    inset 0 3px 3px rgba(255, 255, 255, 0.6),
    inset 0 -3px 3px rgba(89, 91, 92, 0.6);
}

.dpad[data-dir='down'] .dpad-knob {
  transform: translateY(5px) rotateX(-8deg);
  box-shadow:
    0 5px 14px rgba(0, 0, 0, 0.6),
    0 19px 8px -2px rgba(0, 0, 0, 0.3),
    0 34px 8px rgba(0, 0, 0, 0.4),
    0 -14px 10px rgba(255, 255, 255, 0.65),
    inset 0 3px 3px rgba(255, 255, 255, 0.6),
    inset 0 -3px 3px rgba(89, 91, 92, 0.6);
}

.dpad[data-dir='right'] .dpad-knob {
  transform: translateX(5px) rotateY(8deg);
  box-shadow:
    2px 9px 14px rgba(0, 0, 0, 0.4),
    2px 19px 8px -2px rgba(0, 0, 0, 0.2),
    2px 30px 8px rgba(0, 0, 0, 0.3),
    -6px -14px 10px rgba(255, 255, 255, 0.5),
    inset 0 3px 3px rgba(255, 255, 255, 0.6),
    inset 0 -3px 3px rgba(89, 91, 92, 0.6);
}

.dpad[data-dir='left'] .dpad-knob {
  transform: translateX(-5px) rotateY(-8deg);
  box-shadow:
    -2px 9px 14px rgba(0, 0, 0, 0.4),
    -2px 19px 8px -2px rgba(0, 0, 0, 0.2),
    -2px 30px 8px rgba(0, 0, 0, 0.3),
    6px -14px 10px rgba(255, 255, 255, 0.5),
    inset 0 3px 3px rgba(255, 255, 255, 0.6),
    inset 0 -3px 3px rgba(89, 91, 92, 0.6);
}
</style>
