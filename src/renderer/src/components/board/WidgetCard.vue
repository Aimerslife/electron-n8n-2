<script setup lang="ts">
/**
 * 卡片壳：类型分发（数据卡 + 叙事卡）+ 编辑态工具条 + 外观系统。
 * 外观解析链 widget.appearance → 板级 defaults → 主题默认（lib/board-style.ts）；
 * 标题由壳层统一渲染（含副标题/对齐/分隔线），内容组件不再重复画标题。
 */
import { computed, toRef } from 'vue'
import type { BoardWidget } from '@shared/types'
import WidgetKpi from './WidgetKpi.vue'
import WidgetChart from './WidgetChart.vue'
import WidgetTable from './WidgetTable.vue'
import WidgetText from './WidgetText.vue'
import WidgetImage from './WidgetImage.vue'
import WidgetProgress from './WidgetProgress.vue'
import WidgetKpiGrid from './WidgetKpiGrid.vue'
import WidgetIframe from './WidgetIframe.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import { resolveAppearance, appearanceStyle } from '@/lib/board-style'
import { useBoardStore } from '@/stores/board'

const props = defineProps<{
  widget: BoardWidget
  refreshKey: number
  editing: boolean
}>()

const emit = defineEmits<{
  config: []
  duplicate: []
  remove: []
}>()

const board = useBoardStore()
const appearance = computed(() => resolveAppearance(props.widget.appearance, board.draft))
const shellStyle = computed(() => appearanceStyle(appearance.value))
const innerStyle = computed(() => (appearance.value.padding > 0 ? { padding: `${appearance.value.padding}px` } : {}))

/** 标题对齐 → Uno 类（UNO 安全属性，静态映射避免扫描缺失） */
const TITLE_ALIGN: Record<string, string> = {
  left: 'text-left',
  center: 'text-center',
  right: 'text-right'
}
</script>

<template>
  <div
    class="board-card group relative h-full w-full overflow-hidden transition-shadow"
    :class="editing && 'board-card--editing'"
    :style="shellStyle"
  >
    <!-- 编辑态工具条 -->
    <div v-if="editing"
      class="absolute right-1 top-1 z-10 flex gap-0.5 rounded-md p-0.5 opacity-0 transition-opacity group-hover:opacity-100"
      style="background: var(--surface-panel)">
      <UiIconButton icon="cog" size="sm" :title="$t('board.configWidget')" @click="emit('config')" />
      <UiIconButton icon="copy" size="sm" :title="$t('board.duplicate')" @click="emit('duplicate')" />
      <UiIconButton icon="trash" size="sm" :title="$t('board.removeWidget')" @click="emit('remove')" />
    </div>

    <!-- 壳层标题区（titleShow 显式 false 才隐藏；副标题/对齐/分隔线） -->
    <div v-if="appearance.titleShow" class="flex-none px-3 pt-2" :class="TITLE_ALIGN[appearance.titleAlign] ?? 'text-left'"
      :style="{ color: appearance.titleColor }">
      <div class="truncate leading-tight" :style="{ fontSize: `${appearance.titleSize}px`, fontWeight: appearance.titleWeight }">
        {{ widget.title }}
      </div>
      <div v-if="appearance.subtitle" class="mt-0.5 truncate text-[11px] font-normal opacity-80">
        {{ appearance.subtitle }}
      </div>
      <div v-if="appearance.titleDivider" class="mt-1.5 h-px w-full" style="background: var(--border-default)"></div>
    </div>

    <!-- 内容区（padding 外观生效；内容组件只管数据渲染） -->
    <div class="min-h-0 flex-1" :style="innerStyle">
      <WidgetKpi v-if="widget.type === 'kpi'" :widget="widget" :refresh-key="refreshKey" :hide-title="appearance.titleShow" />
      <WidgetChart v-else-if="widget.type === 'chart'" :widget="widget" :refresh-key="refreshKey" :hide-title="appearance.titleShow" />
      <WidgetTable v-else-if="widget.type === 'table'" :widget="widget" :refresh-key="refreshKey" :hide-title="appearance.titleShow" />
      <WidgetText v-else-if="widget.type === 'text'" :widget="widget" />
      <WidgetImage v-else-if="widget.type === 'image'" :widget="widget" />
      <WidgetProgress v-else-if="widget.type === 'progress'" :widget="widget" :refresh-key="refreshKey" />
      <WidgetKpiGrid v-else-if="widget.type === 'kpiGrid'" :widget="widget" :refresh-key="refreshKey" />
      <WidgetIframe v-else-if="widget.type === 'iframe'" :widget="widget" />
      <WidgetTable v-else :widget="widget" :refresh-key="refreshKey" :hide-title="appearance.titleShow" />
    </div>
  </div>
</template>

<style scoped>
.board-card--editing {
  border-style: dashed;
}
.board-card {
  display: flex;
  flex-direction: column;
}
</style>
