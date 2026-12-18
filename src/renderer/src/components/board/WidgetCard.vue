<script setup lang="ts">
/**
 * 卡片壳：类型分发（数据卡 + 叙事卡）+ 编辑态工具条 + 外观系统。
 * 外观解析链 widget.appearance → 板级 defaults → 主题默认（lib/board-style.ts）；
 * 标题由壳层统一渲染（含副标题/对齐/分隔线），内容组件不再重复画标题。
 * hideWhenEmpty：数据卡上报空态后展示态整卡隐藏（编辑态保留便于配置）。
 * link：卡片点击跳转（外链 window.open / 站内看板路由）。
 */
import { computed, ref } from 'vue'
import { useRouter } from 'vue-router'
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
import UiIcon from '@/ui/UiIcon.vue'
import { ICONS, type IconName } from '@/ui/icons'
import { resolveAppearance, appearanceStyle, titleFrameStyle } from '@/lib/board-style'
import { useBoardStore } from '@/stores/board'

const props = defineProps<{
  widget: BoardWidget
  refreshKey: number
  editing: boolean
  /** 该卡正在导出图片：临时收起工具条，避免按钮被截进 PNG */
  exporting?: boolean
}>()

const emit = defineEmits<{
  config: []
  duplicate: []
  remove: []
  copyConfig: []
  exportImage: []
}>()

const board = useBoardStore()
const router = useRouter()
const appearance = computed(() => resolveAppearance(props.widget.appearance, board.draft))
const shellStyle = computed(() => appearanceStyle(appearance.value))
const innerStyle = computed(() => (appearance.value.padding > 0 ? { padding: `${appearance.value.padding}px` } : {}))

/** 空态上报（数据子组件 emit；hideWhenEmpty 且非编辑态时整卡不渲染） */
const emptyReported = ref(false)
function onEmptyChange(v: boolean): void {
  emptyReported.value = v
}
const hiddenByEmpty = computed(() => props.widget.hideWhenEmpty && !props.editing && emptyReported.value)

/** 卡片点击跳转（编辑态不触发；外链新开窗口，boardId 走站内路由） */
function onClick(): void {
  if (props.editing) return
  const link = props.widget.link
  if (!link) return
  if (link.url) window.open(link.url, '_blank', 'noopener')
  else if (link.boardId) void router.push(`/board/${link.boardId}`)
}

/** 标题对齐 → Uno 类（UNO 安全属性，静态映射避免扫描缺失） */
const TITLE_ALIGN: Record<string, string> = {
  left: 'text-left',
  center: 'text-center',
  right: 'text-right'
}

/** 标题行（图标 + 文字）横向对齐：图标要跟着标题一起走，text-align 管不到 flex 子项 */
const TITLE_JUSTIFY: Record<string, string> = {
  left: 'justify-start',
  center: 'justify-center',
  right: 'justify-end'
}

/** 标题图标：只认已登记的 PrimeIcons（库里脏值 / 旧名字一律当无图标，不炸渲染） */
const titleIconName = computed<IconName | null>(() => {
  const name = appearance.value.titleIcon
  return name && name in ICONS ? (name as IconName) : null
})
</script>

<template>
  <div
    v-if="!hiddenByEmpty"
    class="board-card group relative h-full w-full overflow-hidden transition-shadow"
    :class="editing && 'board-card--editing'"
    :style="shellStyle"
    @click="onClick"
  >
    <!-- 悬浮工具条：编辑态给全套操作；展示态只留「导出为图片」一个入口 -->
    <div
      v-if="!exporting"
      class="absolute right-1 top-1 z-10 flex gap-0.5 rounded-md p-0.5 opacity-0 transition-opacity group-hover:opacity-100"
      style="background: var(--surface-panel)"
    >
      <template v-if="editing">
        <UiIconButton icon="cog" size="sm" :title="$t('board.configWidget')" @click="emit('config')" />
        <UiIconButton icon="copy" size="sm" :title="$t('board.duplicate')" @click="emit('duplicate')" />
        <UiIconButton icon="clipboard" size="sm" :title="$t('board.copyConfig')" @click.stop="emit('copyConfig')" />
        <UiIconButton icon="trash" size="sm" :title="$t('board.removeWidget')" @click="emit('remove')" />
      </template>
      <UiIconButton icon="download" size="sm" :title="$t('board.exportWidgetPng')" @click.stop="emit('exportImage')" />
    </div>

    <!-- 壳层标题区（titleShow 显式 false 才隐藏；图标/副标题/对齐/分隔线/标题框） -->
    <div v-if="appearance.titleShow" class="flex-none px-3 pt-2" :class="TITLE_ALIGN[appearance.titleAlign] ?? 'text-left'"
      :style="{ color: appearance.titleColor }">
      <!-- 标题框：边框/圆角/阴影/内背景都来自外观配置；未配置时不产生任何样式 -->
      <div :style="titleFrameStyle(appearance)" :data-testid="appearance.titleFrame ? 'board-title-frame' : undefined">
        <div
          class="flex min-w-0 items-center gap-1.5 leading-tight"
          :class="TITLE_JUSTIFY[appearance.titleAlign] ?? 'justify-start'"
          :style="{ fontSize: `${appearance.titleSize}px`, fontWeight: appearance.titleWeight }"
        >
          <UiIcon v-if="titleIconName" :name="titleIconName" :size="appearance.titleSize + 2" class="flex-none" />
          <span class="min-w-0 truncate">{{ widget.title }}</span>
        </div>
        <div v-if="appearance.subtitle" class="mt-0.5 truncate text-[11px] font-normal opacity-80">
          {{ appearance.subtitle }}
        </div>
        <div v-if="appearance.titleDivider" class="mt-1.5 h-px w-full" style="background: var(--border-default)"></div>
      </div>
    </div>

    <!-- 内容区（padding 外观生效；内容组件只管数据渲染） -->
    <div class="min-h-0 flex-1" :style="innerStyle">
      <WidgetKpi v-if="widget.type === 'kpi'" :widget="widget" :refresh-key="refreshKey" :hide-title="appearance.titleShow" @empty-change="onEmptyChange" />
      <WidgetChart v-else-if="widget.type === 'chart'" :widget="widget" :refresh-key="refreshKey" :hide-title="appearance.titleShow" @empty-change="onEmptyChange" />
      <WidgetTable v-else-if="widget.type === 'table'" :widget="widget" :refresh-key="refreshKey" :hide-title="appearance.titleShow" @empty-change="onEmptyChange" />
      <WidgetText v-else-if="widget.type === 'text'" :widget="widget" />
      <WidgetImage v-else-if="widget.type === 'image'" :widget="widget" />
      <WidgetProgress v-else-if="widget.type === 'progress'" :widget="widget" :refresh-key="refreshKey" @empty-change="onEmptyChange" />
      <WidgetKpiGrid v-else-if="widget.type === 'kpiGrid'" :widget="widget" :refresh-key="refreshKey" @empty-change="onEmptyChange" />
      <WidgetIframe v-else-if="widget.type === 'iframe'" :widget="widget" />
      <WidgetTable v-else :widget="widget" :refresh-key="refreshKey" :hide-title="appearance.titleShow" @empty-change="onEmptyChange" />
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
