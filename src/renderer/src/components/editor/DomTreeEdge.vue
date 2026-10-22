<script setup lang="ts">
/**
 * 竖向 DOM 树的专用边。
 *
 * 不用内置 smoothstep：它会按 source/target 方向自动加 offset 与圆角，
 * 竖向树里水平段会贴近父节点底部、多分支时叠在一起，看起来像乱弯的曲线。
 * 这里固定为「父底部 → 层间中线 → 子顶部」的正交折线，走向可预期。
 */
import { BaseEdge, type EdgeProps } from '@vue-flow/core'

const props = defineProps<EdgeProps>()

const path = computed(() => {
  const midY = (props.sourceY + props.targetY) / 2
  if (Math.abs(props.sourceX - props.targetX) < 0.5) {
    // 同列父子：一条直线，避免退化成零宽度的折线
    return `M ${props.sourceX},${props.sourceY} L ${props.targetX},${props.targetY}`
  }
  return [
    `M ${props.sourceX},${props.sourceY}`,
    `L ${props.sourceX},${midY}`,
    `L ${props.targetX},${midY}`,
    `L ${props.targetX},${props.targetY}`
  ].join(' ')
})
</script>

<template>
  <BaseEdge :path="path" :marker-end="markerEnd" :style="style" />
</template>
