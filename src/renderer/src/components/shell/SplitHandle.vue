<script setup lang="ts">
/**
 * 可拖拽分隔把手：hover 出 1px 描边，拖拽时 2px Ink。
 *
 * reverse 用于「右停靠 / 下停靠面板」：这类面板向**负方向**生长
 * （右侧面板往左拖变宽、底部面板往上拖变高），
 * 而指针位移是正方向，因此必须取反。漏掉 reverse 会表现为「方向反了」。
 */
const props = withDefaults(
  defineProps<{
    modelValue: number
    orientation?: 'vertical' | 'horizontal'
    min?: number
    max?: number
    reverse?: boolean
    step?: number
  }>(),
  { orientation: 'vertical', min: 160, max: 1200, step: 1 }
)

const emit = defineEmits<{ 'update:modelValue': [value: number]; 'drag-end': [] }>()

const active = ref(false)
let startPos = 0
let startValue = 0

function onPointerDown(event: PointerEvent): void {
  active.value = true
  startPos = props.orientation === 'vertical' ? event.clientX : event.clientY
  startValue = props.modelValue
  window.addEventListener('pointermove', onPointerMove)
  window.addEventListener('pointerup', onPointerUp)
}

function onPointerMove(event: PointerEvent): void {
  if (!active.value) return
  const current = props.orientation === 'vertical' ? event.clientX : event.clientY
  const delta = (current - startPos) * (props.reverse ? -1 : 1)
  const next = startValue + delta
  const clamped = Math.min(props.max, Math.max(props.min, next))
  emit('update:modelValue', Math.round(clamped))
}

function onPointerUp(): void {
  active.value = false
  window.removeEventListener('pointermove', onPointerMove)
  window.removeEventListener('pointerup', onPointerUp)
  emit('drag-end')
}

// 拖拽中组件被卸载（路由切走/面板关闭）：window 级监听必须兜底移除，否则残留泄漏
onBeforeUnmount(() => {
  window.removeEventListener('pointermove', onPointerMove)
  window.removeEventListener('pointerup', onPointerUp)
})
</script>

<template>
  <div
    class="split-handle"
    :data-orientation="orientation"
    :data-active="active"
    @pointerdown="onPointerDown"
  />
</template>
