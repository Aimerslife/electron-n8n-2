<script setup lang="ts">
/**
 * 滑杆（0–100 百分比）。
 *
 * 用原生 input[type=range] 而不是引入第三方 Slider：键盘（方向键 / Home / End）、
 * 无障碍语义与拖动手感都由浏览器承担，我们只负责按 Aura 规范收细轨道与拇指。
 * 轨道 = --surface-chip，已填充段与拇指 = --surface-inverse（Ink = 激活信号）。
 */
import { computed } from 'vue'

const props = withDefaults(
  defineProps<{
    modelValue?: number
    min?: number
    max?: number
    step?: number
    disabled?: boolean
    /** 右侧读数后缀（百分比场景用 %） */
    suffix?: string
    /** 是否显示右侧读数 */
    showValue?: boolean
  }>(),
  { modelValue: 0, min: 0, max: 100, step: 1, suffix: '%', showValue: true }
)

const emit = defineEmits<{ 'update:modelValue': [value: number] }>()

/** 收敛到 [min, max]，避免外部传进越界值导致滑块位置与读数不一致 */
const value = computed(() => {
  const v = Number.isFinite(props.modelValue) ? props.modelValue : props.min
  return Math.min(props.max, Math.max(props.min, v))
})

const pct = computed(() => {
  const span = props.max - props.min
  return span > 0 ? ((value.value - props.min) / span) * 100 : 0
})

function onInput(event: Event): void {
  const next = Number((event.target as HTMLInputElement).value)
  if (Number.isFinite(next)) emit('update:modelValue', next)
}
</script>

<template>
  <div class="flex items-center gap-3">
    <input
      type="range"
      class="ui-slider min-w-0 flex-1"
      :min="min"
      :max="max"
      :step="step"
      :value="value"
      :disabled="disabled"
      :style="{ '--ui-slider-pct': `${pct}%` }"
      @input="onInput"
    />
    <span
      v-if="showValue"
      class="w-10 flex-none text-right text-[11px] tabular-nums"
      style="color: var(--text-secondary)"
    >{{ Math.round(value) }}{{ suffix }}</span>
  </div>
</template>

<style scoped>
/* 轨道：4px 胶囊；已填充段用 linear-gradient 直接画在 track 上（无需额外节点） */
.ui-slider {
  -webkit-appearance: none;
  appearance: none;
  height: 16px;
  background: transparent;
  cursor: pointer;
}
.ui-slider:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}
.ui-slider::-webkit-slider-runnable-track {
  height: 4px;
  border-radius: var(--r-pill);
  background: linear-gradient(
    to right,
    var(--surface-inverse) 0 var(--ui-slider-pct, 0%),
    var(--surface-chip) var(--ui-slider-pct, 0%) 100%
  );
}
.ui-slider::-webkit-slider-thumb {
  -webkit-appearance: none;
  appearance: none;
  width: 12px;
  height: 12px;
  /* (轨道 4px - 拇指 12px) / 2；Chromium 的 thumb 默认贴轨道顶部 */
  margin-top: -4px;
  border-radius: var(--r-pill);
  background: var(--surface-panel);
  border: 1px solid var(--border-strong);
  box-shadow: var(--shadow-1);
}
.ui-slider:focus-visible {
  outline: none;
}
.ui-slider:focus-visible::-webkit-slider-thumb {
  box-shadow: 0 0 0 3px var(--ring-color);
}
</style>
