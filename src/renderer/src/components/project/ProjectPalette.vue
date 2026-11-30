<script setup lang="ts">
/**
 * 工作流库：编排画布的料斗。
 * 支持两种落点方式 —— 拖到画布（指定位置）与点一下（落在画布默认位），
 * 两种都保留：拖拽适合批量摆放，点击适合「先加上再整理」。
 * 搜索框旁的「+」直接在编排里建新工作流（选类型 → 创建 → 自动入画布），
 * 不必再绕道空间面板。
 *
 * 外观：PrimeVue v5 Sidebar 的菜单原语（SidebarHeader / Group / Menu / MenuButton /
 * MenuBadge）——分组标签 + 图标行 + 右侧计数徽标，即 shadcn 侧栏形态。
 * 样式走组件族的主题 token，本组件只负责结构，颜色间距不再自绘。
 */
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { Project, WorkflowSummary, WorkflowType } from '@shared/types'
import SidebarHeader from 'primevue/sidebarheader'
import SidebarContent from 'primevue/sidebarcontent'
import SidebarGroup from 'primevue/sidebargroup'
import SidebarGroupLabel from 'primevue/sidebargrouplabel'
import SidebarGroupContent from 'primevue/sidebargroupcontent'
import SidebarMenu from 'primevue/sidebarmenu'
import SidebarMenuItem from 'primevue/sidebarmenuitem'
import SidebarMenuButton from 'primevue/sidebarmenubutton'
import SidebarMenuBadge from 'primevue/sidebarmenubadge'
import UiButton from '@/ui/UiButton.vue'
import UiInput from '@/ui/UiInput.vue'
import UiEmpty from '@/ui/UiEmpty.vue'
import UiIcon from '@/ui/UiIcon.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import type { IconName } from '@/ui/icons'

const props = defineProps<{
  workflows: WorkflowSummary[]
  projects: Project[]
  currentProjectId?: string
}>()
const emit = defineEmits<{
  add: [workflowId: string]
  addProject: [projectId: string]
  create: []
}>()

const keyword = ref('')

const { t } = useI18n()

/** 可嵌套的子项目：排除自己（自嵌套由主进程校验再兜一层） */
const nestedProjects = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  return props.projects
    .filter((item) => item.id !== props.currentProjectId)
    .filter((item) => !kw || item.name.toLowerCase().includes(kw))
})

const TYPE_META: Record<WorkflowType, { labelKey: string; icon: IconName }> = {
  page: { labelKey: 'project.workflowTypes.page', icon: 'globe' },
  http: { labelKey: 'project.workflowTypes.http', icon: 'arrow-right-arrow-left' },
  script: { labelKey: 'project.workflowTypes.script', icon: 'code' }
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

const PROJECT_STATUS_KEY: Record<string, string> = {
  draft: 'project.palette.statusDraft',
  tested: 'project.palette.statusTested',
  published: 'project.palette.statusPublished'
}
</script>

<template>
  <div class="flex min-h-0 flex-1 flex-col">
    <!-- 搜索 + 新增：侧栏唯一的常驻操作行 -->
    <SidebarHeader>
      <div class="flex items-center gap-[6px]">
        <UiInput v-model="keyword" size="sm" block prefix-icon="search" :placeholder="t('project.palette.searchPlaceholder')" clearable />
        <UiIconButton icon="plus" size="sm" :title="t('project.palette.createTitle')" @click="emit('create')" />
      </div>
    </SidebarHeader>

    <SidebarContent class="py-[6px]">
      <template v-if="groups.length || nestedProjects.length">
        <!-- 子项目：固定在最上方，与「工作流」在语义上分开 -->
        <SidebarGroup v-if="nestedProjects.length">
          <SidebarGroupLabel class="!gap-[6px] !text-[11px]">
            <UiIcon name="sitemap" />
            <span>{{ t('project.kindProject') }}</span>
          </SidebarGroupLabel>
          <SidebarGroupContent>
            <SidebarMenu>
              <SidebarMenuItem v-for="item in nestedProjects" :key="item.id">
                <SidebarMenuButton
                  class="!pr-[76px]"
                  :title="t('project.palette.itemProjectTitle', { name: item.name })"
                  draggable="true"
                  @dragstart="onProjectDragStart($event, item.id)"
                  @click="emit('addProject', item.id)"
                >
                  <span class="ml-[6px] min-w-0 flex-1 truncate text-[11px]" :title="item.name">{{ item.name }}</span>
                </SidebarMenuButton>
                <SidebarMenuBadge>
                  <span class="whitespace-nowrap text-[10px]">{{ PROJECT_STATUS_KEY[item.status] ? t(PROJECT_STATUS_KEY[item.status]) : item.status }}</span>
                </SidebarMenuBadge>
              </SidebarMenuItem>
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>

        <SidebarGroup v-for="group in groups" :key="group.type">
          <SidebarGroupLabel class="!gap-[6px] !text-[11px]">
            <UiIcon :name="group.meta.icon" />
            <span>{{ t(group.meta.labelKey) }}</span>
          </SidebarGroupLabel>
          <SidebarGroupContent>
            <SidebarMenu>
              <SidebarMenuItem v-for="item in group.items" :key="item.id">
                <SidebarMenuButton
                  class="!pr-[56px]"
                  :title="t('project.palette.itemTitle', { name: item.name })"
                  draggable="true"
                  @dragstart="onDragStart($event, item.id)"
                  @click="emit('add', item.id)"
                >
                  <span class="ml-[6px] min-w-0 flex-1 truncate text-[11px]" :title="item.name">{{ item.name }}</span>
                </SidebarMenuButton>
                <SidebarMenuBadge><span class="whitespace-nowrap text-[10px]">{{ t('project.palette.steps', { count: item.nodeCount }) }}</span></SidebarMenuBadge>
              </SidebarMenuItem>
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      </template>

      <div v-else class="p-[8px]">
        <UiEmpty compact icon="search" :title="workflows.length || projects.length ? t('project.palette.noMatchTitle') : t('project.palette.emptyTitle')"
          :description="workflows.length || projects.length
            ? t('project.palette.searchEmptyDesc')
            : t('project.palette.emptyDesc')
          ">
          <UiButton v-if="!workflows.length" variant="primary" size="sm" icon="plus" @click="emit('create')">
            {{ t('project.palette.create') }}
          </UiButton>
        </UiEmpty>
      </div>
    </SidebarContent>
  </div>
</template>
