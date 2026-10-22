<script setup lang="ts">
/**
 * 编排画布连线：平滑折线 + 中点常驻的「拆卸」按钮。
 *
 * 为什么按钮常驻而不是 hover 才出现：命中一条 1.5px 的线本身就很难，
 * 把交互点放在线中点（16px 圆形命中区）后，鼠标一移过去就能点，不用对准线本身。
 *
 * 为什么直接调 store 而不是 emit：边组件由 Vue Flow 内部渲染（只透传 EdgeProps），
 * 外部没有挂事件监听的位置 —— 自定义事件会掉进空处，点得动但没人响应。
 */
import { BaseEdge, EdgeLabelRenderer, getSmoothStepPath, type EdgeProps } from '@vue-flow/core'
import { useI18n } from 'vue-i18n'
import { useProjectStore } from '@/stores/project'
import UiIcon from '@/ui/UiIcon.vue'

const props = defineProps<EdgeProps>()
const { t } = useI18n()
const store = useProjectStore()

const path = computed(() =>
  getSmoothStepPath({
    sourceX: props.sourceX,
    sourceY: props.sourceY,
    targetX: props.targetX,
    targetY: props.targetY,
    sourcePosition: props.sourcePosition,
    targetPosition: props.targetPosition,
    borderRadius: 10
  })
)

function cut(): void {
  store.disconnect(props.id)
}
</script>

<template>
  <BaseEdge :id="id" :path="path[0]" :marker-end="markerEnd" :style="style" />
  <EdgeLabelRenderer>
    <button
      class="cut"
      :style="{ transform: `translate(-50%, -50%) translate(${path[1]}px, ${path[2]}px)` }"
      :title="t('project.edge.cut')"
      @click.stop="cut"
    >
      <UiIcon name="times" />
    </button>
  </EdgeLabelRenderer>
</template>

<style scoped>
.cut {
  position: absolute;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  padding: 0;
  border: 1px solid var(--border-default);
  border-radius: var(--r-circle);
  background: var(--surface-panel);
  color: var(--text-tertiary);
  font-size: 11px;
  line-height: 1;
  cursor: pointer;
  pointer-events: all;
  transition: color var(--t-fast) var(--ease), border-color var(--t-fast) var(--ease);
}

.cut:hover {
  border-color: var(--state-danger);
  color: var(--state-danger);
}
</style>
