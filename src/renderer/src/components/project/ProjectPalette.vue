<script setup lang="ts">
/**
 * 工作流库：编排画布的料斗。
 * 支持两种落点方式 —— 拖到画布（指定位置）与点一下（落在画布默认位），
 * 两种都保留：拖拽适合批量摆放，点击适合「先加上再整理」。
 * 头部的「新增」直接在编排里建新工作流（选类型 → 创建 → 自动入画布），
 * 不必再绕道空间面板。
 *
 * 样式一律走 UnoCSS：布局/间距/排版用工具类，颜色与圆角取 design/tokens.css 的变量
 * （`surface-panel` / `border-hairline` / `text-1` 这些快捷类来自 uno.config.ts）。
 * 本组件刻意不留 <style>：同一处视觉只有一套写法，改间距不必在两处之间对齐。
 */
import { computed, ref } from 'vue'
import type { Project, WorkflowSummary, WorkflowType } from '@shared/types'
import UiButton from '@/ui/UiButton.vue'
import UiInput from '@/ui/UiInput.vue'
import UiEmpty from '@/ui/UiEmpty.vue'
import UiIcon from '@/ui/UiIcon.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import type { IconName } from '@/ui/icons'

const props = defineProps<{ workflows: WorkflowSummary[]; projects: Project[]; currentProjectId?: string }>()
const emit = defineEmits<{
  add: [workflowId: string]
  addProject: [projectId: string]
  create: []
}>()

/** 可嵌套的子项目：排除自己（自嵌套由主进程校验再兜一层） */
const nestedProjects = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  return props.projects
    .filter((item) => item.id !== props.currentProjectId)
    .filter((item) => !kw || item.name.toLowerCase().includes(kw))
})

const keyword = ref('')

/** 本项目文件夹：默认展开，可折叠收纳全部类型分组 */
const folderOpen = ref(true)

const TYPE_META: Record<WorkflowType, { label: string; icon: IconName }> = {
  page: { label: '页面工作流', icon: 'globe' },
  http: { label: '数据请求流', icon: 'arrow-right-arrow-left' },
  script: { label: '数据加工流', icon: 'code' }
}

const matched = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  if (!kw) return props.workflows
  return props.workflows.filter((item) => item.name.toLowerCase().includes(kw))
})

/** 按类型分组，顺序固定为「请求 → 加工 → 页面」，与数据流的常见方向一致 */
const groups = computed(() =>
  (['http', 'script', 'page'] as WorkflowType[])
    .map((type) => ({
      type,
      meta: TYPE_META[type],
      items: matched.value.filter((item) => item.type === type)
    }))
    .filter((group) => group.items.length)
)

function onDragStart(event: DragEvent, id: string): void {
  if (!event.dataTransfer) return
  event.dataTransfer.setData('application/flowpilot-workflow', id)
  event.dataTransfer.effectAllowed = 'copy'
}

function onProjectDragStart(event: DragEvent, id: string): void {
  if (!event.dataTransfer) return
  event.dataTransfer.setData('application/flowpilot-project', id)
  event.dataTransfer.effectAllowed = 'copy'
}

const PROJECT_STATUS_LABEL: Record<string, string> = {
  draft: '草稿',
  tested: '测试通过',
  published: '已发布'
}
</script>

<template>
  <aside class="flex flex-none flex-col w-[236px] min-h-0 border-r border-hairline surface-panel">
    <header class="flex flex-none items-center gap-[6px] h-[34px] pl-[10px] pr-[8px] border-b border-hairline">
      <span class="section-label flex-1">工作流库</span>
      <span class="font-[var(--font-mono)] text-[10.5px] text-3">{{ workflows.length }}</span>
      <UiIconButton icon="plus" size="sm" title="新增工作流（选类型后自动加入画布）" @click="emit('create')" />
    </header>

    <div class="flex-none p-[10px] border-b [border-bottom-color:var(--border-subtle)]">
      <UiInput v-model="keyword" size="sm" block prefix-icon="search" placeholder="搜索工作流" clearable />
    </div>

    <!-- 分组之间用留白 + 顶部 hairline 双重分隔：类型标签很轻，只靠留白会连成一片 -->
    <div class="flex-1 min-h-0 py-[10px] px-[8px] scroll-area">
      <template v-if="groups.length || nestedProjects.length">
        <!-- 子项目（M6 P1）：固定在最上方，与「工作流」在语义上分开 -->
        <div v-if="nestedProjects.length"
          class="mt-[16px] pt-[12px] border-t border-hairline first:mt-0 first:pt-0 first:border-t-0">
          <div class="flex items-center gap-[6px] h-[22px] px-[4px] mb-[8px]">
            <UiIcon name="sitemap" :size="12" class="shrink-0 text-3" />
            <span class="flex-1 text-[11px] font-600 text-2">子项目</span>
            <span class="font-[var(--font-mono)] text-[10px] text-3">{{ nestedProjects.length }}</span>
          </div>
          <div class="flex flex-col gap-[4px]">
            <UiButton v-for="item in nestedProjects" :key="item.id"
              variant="bare"
              class="flex w-full cursor-grab items-center justify-between gap-[8px] border border-transparent rounded-[var(--r-field)] px-[8px] py-[6px] text-left transition-colors duration-[120ms] active:cursor-grabbing hover:border-hairline hover:bg-subtle"
              :title="`拖到画布或点击加入为子项目：${item.name}`" draggable="true"
              @dragstart="onProjectDragStart($event, item.id)" @click="emit('addProject', item.id)">
              <span class="min-w-0 truncate text-[11px] text-1">{{ item.name }}</span>
              <span class="flex-none font-[var(--font-mono)] text-[10px] text-3">
                {{ PROJECT_STATUS_LABEL[item.status] ?? item.status }}
              </span>
            </UiButton>
          </div>
        </div>
        <div v-for="group in groups" :key="group.type"
          class="mt-[16px] pt-[12px] border-t border-hairline first:mt-0 first:pt-0 first:border-t-0">
          <div class="flex items-center gap-[6px] h-[22px] px-[4px] mb-[8px]">
            <UiIcon :name="group.meta.icon" :size="12" class="shrink-0 text-3" />
            <span class="flex-1 text-[11px] font-600 text-2">{{ group.meta.label }}</span>
            <span class="font-[var(--font-mono)] text-[10px] text-3">{{ group.items.length }}</span>
          </div>

          <div class="flex flex-col gap-[4px]">
            <UiButton v-for="item in group.items" :key="item.id"
              variant="bare"
              class="flex w-full cursor-grab items-center justify-between gap-[8px] border border-transparent rounded-[var(--r-field)] px-[8px] py-[6px] text-left transition-colors duration-[120ms] active:cursor-grabbing hover:border-hairline hover:bg-subtle"
              :title="`拖到画布或点击添加：${item.name}`" draggable="true" @dragstart="onDragStart($event, item.id)"
              @click="emit('add', item.id)">
              <span class="min-w-0 truncate text-[11px] text-1">{{ item.name }}</span>
              <span class="flex-none font-[var(--font-mono)] text-[10px] text-3">{{ item.nodeCount }} 步</span>
            </UiButton>
          </div>
        </div>
      </template>

      <UiEmpty v-else compact icon="search" :title="workflows.length || projects.length ? '没有匹配的条目' : '还没有可用的工作流'" :description="workflows.length || projects.length
          ? '换个关键词试试。'
          : '新增一条工作流（页面 / 请求 / 加工），创建后会自动加入画布。'
        ">
        <UiButton v-if="!workflows.length" variant="primary" size="sm" icon="plus" @click="emit('create')">
          新增工作流
        </UiButton>
      </UiEmpty>
    </div>
  </aside>
</template>
