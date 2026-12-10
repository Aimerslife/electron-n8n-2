<script setup lang="ts">
/**
 * M2 空间面板：项目概览 + 工作流 CRUD 入口。
 * M3 的「新建工作流」也在这里落地（统一入口 + 类型选择）。
 */
import ContextBar from '@/components/shell/ContextBar.vue'
import UiButton from '@/ui/UiButton.vue'
import UiChip from '@/ui/UiChip.vue'
import UiInput from '@/ui/UiInput.vue'
import UiEmpty from '@/ui/UiEmpty.vue'
import UiBadge from '@/ui/UiBadge.vue'
import UiField from '@/ui/UiField.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiSegmented from '@/ui/UiSegmented.vue'
import UiSelect from '@/ui/UiSelect.vue'
import UiDialog from '@/ui/UiDialog.vue'
import UiIcon from '@/ui/UiIcon.vue'
import type { IconName } from '@/ui/icons'
import ConfirmDialog from '@/components/common/ConfirmDialog.vue'
import RenameWorkflowDialog from '@/components/workflow/RenameWorkflowDialog.vue'
import RenameProjectDialog from '@/components/project/RenameProjectDialog.vue'
import WorkflowDetailDialog from '@/components/workflow/WorkflowDetailDialog.vue'
import { useI18n } from 'vue-i18n'
import { useWorkflowStore } from '@/stores/workflow'
import { useRunStore } from '@/stores/run'
import { useUiStore } from '@/stores/ui'
import { api } from '@/lib/api'
import {
  isProjectScheduled,
  resolveProjectRunState,
  type ProjectRunState
} from '@/lib/project-run-state'
import { createNodeFromSpec } from '@shared/node-spec'
import { formatDuration, formatPercent, formatRelative, formatTime } from '@/lib/format'
import type { Project, WorkflowGraph, WorkflowSummary, WorkflowType } from '@shared/types'

const router = useRouter()
const store = useWorkflowStore()
const run = useRunStore()
const ui = useUiStore()
const { t } = useI18n()

/**
 * 正在运行实例内的工作流 id 集合（类型徽标据此闪绿光）。
 * 三条来源：单工作流运行的 workflowId；项目编排运行实例投影里的 orchestrated 引用清单
 * （画布上引用的每个工作流都算在跑，与「运行工作流」指标的口径一致）；
 * 以及刚结束运行的余晖——快速工作流几秒就跑完，用户切过来时实例已经没了，
 * 不留余晖的话绿光永远来不及看见。queued/paused 的实例还活着，同样算「在实例内」。
 */
const glowTick = ref(0)
let glowClock: number | undefined
/**
 * KeepAlive 失活不会触发 onUnmounted——荧光时钟若只随卸载清理，
 * 切走后仍每 3s 空转一次响应式更新。失活即停、激活恢复。
 */
function startGlowClock(): void {
  if (glowClock !== undefined) return
  glowClock = window.setInterval(() => glowTick.value++, 3000)
}
function stopGlowClock(): void {
  window.clearInterval(glowClock)
  glowClock = undefined
}
onMounted(() => startGlowClock())
onActivated(() => startGlowClock())
onDeactivated(() => stopGlowClock())
onUnmounted(() => stopGlowClock())

const glowWorkflowIds = computed(() => {
  void glowTick.value
  const now = Date.now()
  const ids = new Set<string>()
  for (const instance of run.instances) {
    if (instance.status !== 'running' && instance.status !== 'queued' && instance.status !== 'paused')
      continue
    if (instance.workflowId) ids.add(instance.workflowId)
    for (const ref of instance.orchestrated ?? []) ids.add(ref.workflowId)
  }
  // 排期中的项目（已发布 + cron + 排期启用）与运行面板「运行中」一栏同口径：
  // 画布引用的工作流同样亮绿光；草稿项目的挂起 armed 不参与（调度器不会触发）
  for (const project of store.projects) {
    if (!isProjectScheduled(project)) continue
    const refs = instanceWorkflowMap.value.get(project.id)
    if (refs) for (const id of refs) ids.add(id)
  }
  for (const id of Object.keys(run.recentGlow)) {
    if (run.inGlowAfterglow(id, now)) ids.add(id)
  }
  return ids
})

/** 绿光的两种语义：还在跑（runningNow）vs 刚跑完不久（recentlyRan 余晖） */
function glowReason(id: string): 'running' | 'afterglow' | null {
  if (!glowWorkflowIds.value.has(id)) return null
  return run.inGlowAfterglow(id, Date.now()) && !isRunningNow(id) ? 'afterglow' : 'running'
}

function isRunningNow(id: string): boolean {
  const inLiveInstance = run.instances.some(
    (instance) =>
      (instance.status === 'running' || instance.status === 'queued' || instance.status === 'paused') &&
      (instance.workflowId === id || instance.orchestrated?.some((ref) => ref.workflowId === id))
  )
  if (inLiveInstance) return true
  // 排期中的项目（会按 cron 自动跑）画布引用的工作流与运行面板同口径：也算「在实例内」
  return store.projects.some(
    (project) => isProjectScheduled(project) && instanceWorkflowMap.value.get(project.id)?.has(id)
  )
}

const keyword = ref('')
/** 详情对话框：存 id 而不是对象，关闭时详情组件自行释放 */
const detailId = ref<string | null>(null)

/* ---------------- 状态刷新（手动） ----------------
 * 项目状态（发布 / 排期）、工作流运行统计与活跃实例分散在两条数据源：
 * workflow store 的 summaries/projects 与 run store 的实例投影。
 * 事件订阅只覆盖运行投影，跨页面的发布/排期改动要等下次激活才重拉，
 * 这里提供显式入口，一次把两边都拉到最新。
 */
const refreshing = ref(false)

async function refreshStatus(): Promise<void> {
  if (refreshing.value) return
  refreshing.value = true
  try {
    await Promise.all([store.refresh(), run.refresh()])
  } catch (error) {
    ui.toast(
      t('workspace.toast.refreshFailed'),
      'danger',
      error instanceof Error ? error.message : String(error)
    )
  } finally {
    refreshing.value = false
  }
}

/* ---------------- 运行实例筛选（全部 / 运行中 / 有运行实例 / 从未运行） ----------------
 * 运行实例 = run store 的活跃实例（running/queued/paused，含编排引用清单）；
 * 「运行中」口径与卡片绿光的 runningNow 一致，余晖（recentGlow）不算——
 * 「运行中」应该只算活跃实例，余晖是「刚跑完」的过渡态。
 * 「有运行实例」= stat.runCount > 0（建立过运行实例，含已结束的历史运行）。
 */
const runFilterMode = ref('all')

const runFilterOptions = computed(() => [
  {
    value: 'all' as const,
    label: t('workspace.runFilter.all'),
    count: store.summaries.length
  },
  {
    value: 'running' as const,
    label: t('workspace.runFilter.running'),
    count: store.summaries.filter((item) => isRunningNow(item.id)).length
  },
  {
    value: 'ran' as const,
    label: t('workspace.runFilter.ran'),
    count: store.summaries.filter((item) => item.stat.runCount > 0).length
  },
  {
    value: 'never' as const,
    label: t('workspace.runFilter.never'),
    count: store.summaries.filter((item) => item.stat.runCount === 0).length
  }
])

/* ---------------- 实例筛选：选中一个项目实例，只看它画布引用的工作流 ----------------
 * 「实例」= 项目实例（项目发布/运行的形态，与运行面板「发布的实例」、
 * 「工作流被项目实例引用」同语义）：画布直接引用 + 循环体内的引用都算。
 * 项目列表是持久数据，下拉随时有内容——不依赖当前是否有运行中的实例投影。
 */
const instanceFilter = ref('all')

/** 项目实例 → 它画布引用的工作流 id 集合（与 projectRefIndex 同口径，方向相反） */
const instanceWorkflowMap = computed(() => {
  const map = new Map<string, Set<string>>()
  for (const project of store.projects) {
    const ids = new Set<string>()
    for (const node of project.canvas.nodes) {
      if (node.kind !== 'project' && node.workflowId) ids.add(node.workflowId)
      for (const inner of node.control?.body?.nodes ?? []) {
        if (inner.kind !== 'project' && inner.workflowId) ids.add(inner.workflowId)
      }
    }
    map.set(project.id, ids)
  }
  return map
})

/** 项目实例 → 画布引用的工作流条目（去重、按引用顺序）：卡片内容预览与计数同源。
 * 引用的工作流不在当前列表里（悬空引用）时以短 id 兜底，保证数量口径不缩水。 */
const instanceWorkflowItems = computed(() => {
  const nameById = new Map(store.summaries.map((item) => [item.id, item.name]))
  const map = new Map<string, Array<{ id: string; name: string }>>()
  for (const project of store.projects) {
    const items: Array<{ id: string; name: string }> = []
    const seen = new Set<string>()
    const push = (workflowId: string | null | undefined) => {
      if (!workflowId || seen.has(workflowId)) return
      seen.add(workflowId)
      items.push({ id: workflowId, name: nameById.get(workflowId) ?? `#${workflowId.slice(0, 6)}` })
    }
    for (const node of project.canvas.nodes) {
      if (node.kind !== 'project') push(node.workflowId)
      for (const inner of node.control?.body?.nodes ?? []) {
        if (inner.kind !== 'project') push(inner.workflowId)
      }
    }
    map.set(project.id, items)
  }
  return map
})

/** 卡片视图模型：实例附上引用工作流条目，模板免重复查表 */
const projectCards = computed(() =>
  store.projects.map((project) => ({
    ...project,
    wfItems: instanceWorkflowItems.value.get(project.id) ?? []
  }))
)

const instanceFilterOptions = computed(() => [
  { value: 'all', label: t('workspace.instanceFilter.all'), count: store.summaries.length },
  ...[...store.projects]
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
    .map((project) => ({
      value: project.id,
      label: project.name,
      count: instanceWorkflowItems.value.get(project.id)?.length ?? 0
    }))
])

/** 选中的实例被删（选项消失）时自动回「全部」，避免列表卡在空态 */
watch(instanceFilterOptions, (options) => {
  if (instanceFilter.value !== 'all' && !options.some((opt) => opt.value === instanceFilter.value)) {
    instanceFilter.value = 'all'
  }
})

const TYPE_META = computed<Record<WorkflowType, { label: string; icon: IconName; hint: string }>>(
  () => ({
    page: {
      label: t('workspace.types.page.label'),
      icon: 'globe',
      hint: t('workspace.types.page.hint')
    },
    http: {
      label: t('workspace.types.http.label'),
      icon: 'arrow-right-arrow-left',
      hint: t('workspace.types.http.hint')
    },
    script: {
      label: t('workspace.types.script.label'),
      icon: 'code',
      hint: t('workspace.types.script.hint')
    }
  })
)

const filters = computed(() => [
  { value: 'all' as const, label: t('workspace.filters.all'), count: store.counts.all },
  { value: 'page' as const, label: t('workspace.filters.page'), count: store.counts.page },
  { value: 'http' as const, label: t('workspace.filters.http'), count: store.counts.http },
  { value: 'script' as const, label: t('workspace.filters.script'), count: store.counts.script }
])

/**
 * 项目运行态：与运行面板共用 lib/project-run-state.ts 的同一份判定，
 * 状态文案也统一走 common.projectState —— 两个页面对同一项目必须说同一句话。
 */
const projectRunStates = computed(() => {
  const map = new Map<string, ProjectRunState>()
  for (const project of store.projects) {
    map.set(project.id, resolveProjectRunState(project, run.instances))
  }
  return map
})

function projectRunState(projectId: string): ProjectRunState {
  return projectRunStates.value.get(projectId) ?? 'draft'
}

/** 状态徽标配色：运行中/排期中=绿、已暂停=橙、待命=中性、未发布=弱化 */
const PROJECT_STATE_TONE: Record<ProjectRunState, 'success' | 'warning' | 'neutral' | 'muted'> = {
  running: 'success',
  paused: 'warning',
  scheduled: 'success',
  standby: 'neutral',
  draft: 'muted'
}

function projectStatusLabel(projectId: string): string {
  return t(`common.projectState.${projectRunState(projectId)}`)
}

/** 最近一次运行的状态同样来自枚举，复用运行面板的状态词条 */
function runStatusLabel(status: string): string {
  const key = `dashboard.status.${status}`
  return t(key) === key ? status : t(key)
}

/** 目录筛选（M3）：'all' = 全部，'__none__' = 未分类，其余为目录名 */
const activeFolder = ref('all')

/* ---------------- 列表排序：类型（默认）/ 时间 / 名称 ---------------- */
/** UiSegmented 的 v-model 契约是 string，不收窄为字面量联合（见 HttpEditor 同款注释） */
const sortMode = ref('type')

/**
 * 工作流区标题旁的类型下拉：与顶栏类型 chips 同一状态源（store.filter）。
 * 用本地 ref 做 v-model 载体，watch 双向同步，两边任一处切换都保持一致。
 */
const typeFilter = ref(store.filter)
watch(typeFilter, (value) => {
  if (value !== store.filter) setFilter(value as WorkflowType | 'all')
})
watch(
  () => store.filter,
  (value) => {
    if (typeFilter.value !== value) typeFilter.value = value
  }
)

const TYPE_ORDER: Record<WorkflowType, number> = { page: 0, http: 1, script: 2 }
const nameCollator = new Intl.Collator('zh-CN')

const sortItems = computed(() => [
  { value: 'type', label: t('workspace.sort.type') },
  { value: 'time', label: t('workspace.sort.time') },
  { value: 'name', label: t('workspace.sort.name') }
])

const rows = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  const list = store.summaries.filter((item) => {
    if (!store.includeArchived && item.archived) return false
    if (store.filter !== 'all' && item.type !== store.filter) return false
    if (activeFolder.value !== 'all' && (item.folder ?? '__none__') !== activeFolder.value) return false
    if (runFilterMode.value === 'running' && !isRunningNow(item.id)) return false
    if (runFilterMode.value === 'ran' && item.stat.runCount === 0) return false
    if (runFilterMode.value === 'never' && item.stat.runCount !== 0) return false
    if (instanceFilter.value !== 'all') {
      const ids = instanceWorkflowMap.value.get(instanceFilter.value)
      if (!ids || !ids.has(item.id)) return false
    }
    if (!kw) return true
    return (
      item.name.toLowerCase().includes(kw) ||
      (item.targetUrl ?? '').toLowerCase().includes(kw) ||
      item.tags.some((tag) => tag.toLowerCase().includes(kw)) ||
      (item.folder ?? '').toLowerCase().includes(kw)
    )
  })
  const byName = (a: WorkflowSummary, b: WorkflowSummary) => nameCollator.compare(a.name, b.name)
  if (sortMode.value === 'time') {
    // 最近更新在前；同一秒内按名称稳定收尾
    return [...list].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || byName(a, b))
  }
  if (sortMode.value === 'name') return [...list].sort(byName)
  return [...list].sort((a, b) => TYPE_ORDER[a.type] - TYPE_ORDER[b.type] || byName(a, b))
})

/* ---------------- 项目引用：工作流被哪些项目画布用到 ---------------- */
/**
 * workflowId → 引用它的项目（画布直接引用 + 循环体内的引用）。
 *
 * 列表里要能一眼看出「这个工作流到底谁在用」：删除前被引用会被主进程拦下，
 * 改动端口也会让引用它的项目失效，都属于影响面问题。
 */
const projectRefIndex = computed(() => {
  const index = new Map<string, { id: string; name: string }[]>()
  const push = (workflowId: string | null, project: Project) => {
    if (!workflowId) return
    const list = index.get(workflowId) ?? []
    if (!list.some((entry) => entry.id === project.id)) list.push({ id: project.id, name: project.name })
    index.set(workflowId, list)
  }
  for (const project of store.projects) {
    for (const node of project.canvas.nodes) {
      // kind = project 的节点指向子项目，没有 workflowId
      if (node.kind !== 'project') push(node.workflowId, project)
      for (const inner of node.control?.body?.nodes ?? []) {
        if (inner.kind !== 'project') push(inner.workflowId, project)
      }
    }
  }
  return index
})

function projectRefs(id: string): { id: string; name: string }[] {
  return projectRefIndex.value.get(id) ?? []
}

/** 多条项目名的悬浮说明：列表单元格只放得下前两个 */
function projectRefTitle(id: string): string {
  const refs = projectRefs(id)
  if (!refs.length) return t('workspace.workflows.noProjectRefHint')
  return t('workspace.workflows.projectRefHint', {
    count: refs.length,
    names: refs.map((entry) => entry.name).join('、')
  })
}

/* ---------------- 新建工作流（M3） ---------------- */
const createOpen = ref(false)
const creating = ref(false)
const form = ref<{ name: string; type: WorkflowType; description: string; tags: string }>({
  name: '',
  type: 'page',
  description: '',
  tags: ''
})

function openCreate(type: WorkflowType = 'page'): void {
  form.value = { name: '', type, description: '', tags: '' }
  createOpen.value = true
}

/** 逗号 / 中文逗号 / 空格分隔；去重与截断由主进程统一归一化 */
function parseTags(raw: string): string[] {
  return raw
    .split(/[,，\s]+/)
    .map((tag) => tag.trim())
    .filter(Boolean)
}

async function submitCreate(): Promise<void> {
  if (!form.value.name.trim()) {
    ui.toast(t('workspace.toast.nameRequired'), 'warning')
    return
  }
  creating.value = true
  try {
    const created = await store.create({
      name: form.value.name.trim(),
      type: form.value.type,
      description: form.value.description.trim() || null,
      tags: parseTags(form.value.tags)
    })
    createOpen.value = false
    ui.toast(t('workspace.toast.created', { name: created.name }), 'success')
    void router.push(`/workflow/${created.id}`)
  } catch (error) {
    ui.toast(
      t('workspace.toast.createFailed'),
      'danger',
      error instanceof Error ? error.message : String(error)
    )
  } finally {
    creating.value = false
  }
}

/* ---------------- 从模板新建（普通用户主要入口）：一键克隆预置节点图 ---------------- */

interface WfTemplate {
  id: string
  type: WorkflowType
  icon: IconName
  /** i18n 键前缀：workspace.templates.<id>.(name|desc) */
  key: string
  /** 用节点规格组装的初始图（名称/描述仍可在创建对话框里改） */
  graph: () => WorkflowGraph
}

function templateNode(type: string, position: { x: number; y: number }, configPatch: Record<string, unknown>) {
  const node = createNodeFromSpec(type, position)
  return { ...node, config: { ...node.config, ...configPatch } }
}

/** 内置模板：节点图带示例配置（url 留 https:// 占位），创建后落为草稿图 */
const TEMPLATES: WfTemplate[] = [
  {
    // 单节点 HTTP：改个 URL 就能用（定时拉 API 的最常见起点）
    id: 'httpFetch',
    type: 'http',
    icon: 'arrow-right-arrow-left',
    key: 'httpFetch',
    graph: () => ({
      nodes: [templateNode('http.request', { x: 60, y: 60 }, { url: 'https://api.example.com/items' })],
      edges: []
    })
  },
  {
    // 单节点页面流：打开页面 + 提取标题
    id: 'pageExtract',
    type: 'page',
    icon: 'globe',
    key: 'pageExtract',
    graph: () => {
      const goto = templateNode('browser.goto', { x: 60, y: 60 }, { url: 'https://example.com' })
      const extract = templateNode('browser.extract', { x: 320, y: 60 }, { selector: 'h1', mode: 'text' })
      return {
        nodes: [goto, extract],
        edges: [
          { id: 'tpl_e1', source: goto.id, target: extract.id, sourceHandle: null, targetHandle: null }
        ]
      }
    }
  },
  {
    // 数据加工：读取/转换输入数据并返回表格行
    id: 'scriptTable',
    type: 'script',
    icon: 'code',
    key: 'scriptTable',
    graph: () => ({
      nodes: [
        templateNode('script.js', { x: 60, y: 60 }, {
          code: [
            '// input 是上游传入的数据；这里演示把数组转成表格行',
            'const rows = Array.isArray(input) ? input : [input]',
            'return rows.map((row, i) => ({ 序号: i + 1, 内容: String(row) }))'
          ].join('\n')
        })
      ],
      edges: []
    })
  }
]

/** 用模板创建工作流：同表单创建 + 额外把模板图落为草稿 */
async function createFromTemplate(tpl: WfTemplate): Promise<void> {
  creating.value = true
  try {
    const created = await store.create({
      name: t(`workspace.templates.${tpl.key}.name`),
      type: tpl.type,
      description: t(`workspace.templates.${tpl.key}.desc`),
      tags: [t('workspace.templates.tag')]
    })
    await api.workflow.saveGraph(created.id, tpl.graph())
    createOpen.value = false
    ui.toast(t('workspace.toast.created', { name: created.name }), 'success')
    void router.push(`/workflow/${created.id}`)
  } catch (error) {
    ui.toast(
      t('workspace.toast.createFailed'),
      'danger',
      error instanceof Error ? error.message : String(error)
    )
  } finally {
    creating.value = false
  }
}

/* ---------------- 新建项目（M6 编排入口） ---------------- */
const projectOpen = ref(false)
const creatingProject = ref(false)
const projectForm = ref({ name: '', description: '' })

function openProject(): void {
  projectForm.value = { name: '', description: '' }
  projectOpen.value = true
}

async function submitProject(): Promise<void> {
  if (!projectForm.value.name.trim()) {
    ui.toast(t('workspace.toast.projectNameRequired'), 'warning')
    return
  }
  creatingProject.value = true
  try {
    const created = await api.project.create(
      projectForm.value.name.trim(),
      projectForm.value.description.trim() || undefined
    )
    projectOpen.value = false
    await store.refresh()
    ui.toast(
      t('workspace.toast.projectCreated', { name: created.name }),
      'success',
      t('workspace.toast.projectCreatedDetail')
    )
    void router.push(`/project/${created.id}`)
  } catch (error) {
    ui.toast(
      t('workspace.toast.createFailed'),
      'danger',
      error instanceof Error ? error.message : String(error)
    )
  } finally {
    creatingProject.value = false
  }
}

/* ---------------- 项目导入（JSON 全量重建 / Markdown 骨架生成） ---------------- */
const importingProject = ref(false)

async function importProject(): Promise<void> {
  if (importingProject.value) return
  importingProject.value = true
  try {
    const imported = await api.project.import()
    if (!imported) return // 用户取消文件对话框
    await store.refresh()
    ui.toast(
      t('workspace.toast.projectImported', { name: imported.name }),
      'success',
      imported.mode === 'skeleton' && imported.warnings.length
        ? imported.warnings.slice(0, 3).join('；')
        : t('workspace.toast.projectImportedDetail', {
            mode: imported.mode === 'full' ? t('workspace.toast.importFull') : t('workspace.toast.importSkeleton')
          })
    )
    void router.push(`/project/${imported.projectId}`)
  } catch (error) {
    ui.toast(
      t('workspace.toast.importFailed'),
      'danger',
      error instanceof Error ? error.message : String(error)
    )
  } finally {
    importingProject.value = false
  }
}

/* ---------------- 项目删除 / 重命名 ---------------- */
const deleteProjectTarget = ref<{ id: string; name: string } | null>(null)
const renameProjectTarget = ref<Project | null>(null)

function askDeleteProject(id: string, name: string): void {
  deleteProjectTarget.value = { id, name }
}

async function confirmDeleteProject(): Promise<void> {
  if (!deleteProjectTarget.value) return
  try {
    await api.project.remove(deleteProjectTarget.value.id)
    await store.refresh()
    ui.toast(t('workspace.toast.deleted'), 'neutral')
    deleteProjectTarget.value = null
  } catch (error) {
    ui.toast(
      t('workspace.toast.deleteFailed'),
      'danger',
      error instanceof Error ? error.message : String(error)
    )
  }
}

/* ---------------- 项目复制（含内部工作流与版本快照） ---------------- */
const duplicatingProject = ref(false)

async function duplicateProject(id: string): Promise<void> {
  if (duplicatingProject.value) return
  duplicatingProject.value = true
  try {
    const copy = await api.project.duplicate(id)
    await store.refresh()
    ui.toast(t('workspace.toast.projectDuplicated', { name: copy.name }), 'success')
  } catch (error) {
    ui.toast(
      t('workspace.toast.projectDuplicateFailed'),
      'danger',
      error instanceof Error ? error.message : String(error)
    )
  } finally {
    duplicatingProject.value = false
  }
}

/* ---------------- 行操作 ---------------- */
const confirmTarget = ref<{ id: string; name: string } | null>(null)
const blocking = ref<string[]>([])

function askDelete(id: string, name: string): void {
  confirmTarget.value = { id, name }
  blocking.value = []
}

/* ---------------- 重命名 ---------------- */

const renameTarget = ref<WorkflowSummary | null>(null)

/* ---------------- 工作流批量管理（多选 → 删除 / 归档） ---------------- */

const manageMode = ref(false)
const selectedIds = ref<string[]>([])
const batchDeleteOpen = ref(false)
const batchBusy = ref(false)

function toggleManage(): void {
  manageMode.value = !manageMode.value
  selectedIds.value = []
}

const allSelected = computed(
  () => rows.value.length > 0 && rows.value.every((item) => selectedIds.value.includes(item.id))
)

function toggleSelect(id: string): void {
  selectedIds.value = selectedIds.value.includes(id)
    ? selectedIds.value.filter((value) => value !== id)
    : [...selectedIds.value, id]
}

function toggleSelectAll(): void {
  selectedIds.value = allSelected.value ? [] : rows.value.map((item) => item.id)
}

/** 清掉已不存在的选择（删除成功后对应 id 会从列表消失） */
function pruneSelection(): void {
  selectedIds.value = selectedIds.value.filter((id) => store.summaries.some((s) => s.id === id))
}

/**
 * 批量删除：与单个删除同一条服务端防线——被项目实例引用的工作流返回 blockedBy。
 * 单个失败不阻断其余，最后统一汇总提示。
 */
async function confirmBatchDelete(): Promise<void> {
  batchBusy.value = true
  try {
    const ids = [...selectedIds.value]
    const blocked: string[] = []
    let removed = 0
    for (const id of ids) {
      const item = store.summaries.find((s) => s.id === id)
      const result = await store.remove(id)
      if (result.removed) removed += 1
      else blocked.push(item?.name ?? id)
    }
    batchDeleteOpen.value = false
    pruneSelection()
    if (removed) ui.toast(t('workspace.toast.batchDeleted', { count: removed }), 'neutral')
    if (blocked.length) {
      ui.toast(t('workspace.toast.batchBlocked', { count: blocked.length }), 'warning', blocked.join('、'))
    }
  } finally {
    batchBusy.value = false
  }
}

/** 批量归档：服务端对「被项目实例引用」的归档会抛错（与删除同口径），逐个捕获后汇总 */
async function batchArchive(): Promise<void> {
  batchBusy.value = true
  try {
    const ids = [...selectedIds.value]
    const blocked: string[] = []
    let archived = 0
    for (const id of ids) {
      const item = store.summaries.find((s) => s.id === id)
      try {
        await store.archive(id, true)
        archived += 1
      } catch {
        blocked.push(item?.name ?? id)
      }
    }
    pruneSelection()
    if (archived) ui.toast(t('workspace.toast.batchArchived', { count: archived }), 'neutral')
    if (blocked.length) {
      ui.toast(t('workspace.toast.archiveBlocked', { count: blocked.length }), 'danger', blocked.join('、'))
    }
  } finally {
    batchBusy.value = false
  }
}

async function confirmDelete(): Promise<void> {
  if (!confirmTarget.value) return
  const result = await store.remove(confirmTarget.value.id)
  if (!result.removed) {
    blocking.value = result.blockedBy
    ui.toast(t('workspace.toast.blocked'), 'warning', result.blockedBy.join('、'))
    return
  }
  ui.toast(t('workspace.toast.deleted'), 'neutral')
  confirmTarget.value = null
}

async function duplicate(id: string): Promise<void> {
  const copy = await store.duplicate(id)
  ui.toast(t('workspace.toast.copied', { name: copy.name }), 'success')
}

async function archive(id: string, archived: boolean): Promise<void> {
  await store.archive(id, archived)
  ui.toast(archived ? t('workspace.toast.archived') : t('workspace.toast.unarchived'), 'neutral')
}

onMounted(() => store.refresh())
/**
 * 页面被 KeepAlive 缓存（App.vue 里 max=12）：再次进入不会触发 onMounted，
 * 新建 / 导入的项目会一直不出现。每次激活都重拉一次列表。
 *
 * 不用「新鲜度门」：项目卡片上的运行态（运行中 / 排期中 / 待命 / 未发布）
 * 依赖工作流列表与活跃实例两路数据，跨页面改过发布或排期后立刻切回，
 * 陈旧快照会与运行面板显示成两个状态。本地廉价读，重拉代价可忽略。
 */
let firstActivation = true
onActivated(() => {
  if (firstActivation) {
    firstActivation = false
    return
  }
  void Promise.all([store.refresh(), run.refresh()])
})

function setFilter(value: WorkflowType | 'all'): void {
  store.filter = value
  void store.refresh()
}
</script>

<template>
  <div class="flex flex-1 min-h-0 flex-col">
    <ContextBar :title="t('workspace.title')">
      <div class="flex items-center gap-[var(--pad-chip)]">
        <UiChip v-for="item in filters" :key="item.value" clickable :active="store.filter === item.value"
          @click="setFilter(item.value)">
          {{ item.label }}
          <span class="font-[var(--font-mono)] text-[11px] opacity-[0.65]">{{ item.count }}</span>
        </UiChip>
        <span class="mx-[4px] h-[16px] w-px bg-[var(--border-default)]" />
        <UiSelect v-model="instanceFilter" :options="instanceFilterOptions" size="sm" style="width: 150px" />
        <UiSelect v-model="runFilterMode" :options="runFilterOptions" size="sm" style="width: 150px" />
        <UiInput v-model="keyword" size="sm" prefix-icon="search" :placeholder="t('workspace.searchPlaceholder')"
          clearable style="width: 240px" />
      </div>
      <template #actions>
        <UiIconButton icon="refresh" :icon-class="refreshing ? 'animate-spin' : undefined"
          :disabled="refreshing" :title="t('workspace.refreshStatus')" @click="refreshStatus" />
        <UiIconButton icon="check-square" :title="t('workspace.manage.title')" @click="toggleManage" />
        <UiIconButton :icon="store.includeArchived ? 'eye' : 'eye-slash'"
          :title="store.includeArchived ? t('workspace.hideArchived') : t('workspace.showArchived')"
          @click="store.includeArchived = !store.includeArchived" />
        <UiButton variant="primary" size="sm" icon="plus" @click="openCreate()">
          {{ t('workspace.newWorkflow') }}
        </UiButton>
      </template>
    </ContextBar>

    <div class="flex-1 min-h-0 px-[var(--pad-page)] pb-[28px] pt-[var(--pad-page)] scroll-area">
      <!-- 项目 -->
      <section>
        <header class="mb-[var(--pad-panel-sm)] flex items-baseline gap-[8px]">
          <h2 class="text-[14px] font-600 text-1">{{ t('workspace.projects.title') }}</h2>
          <span class="font-[var(--font-mono)] text-[11px] text-3">{{ store.projects.length }}</span>
          <span class="text-[11px] text-3">{{ t('workspace.projects.hint') }}</span>
          <span class="flex-1" />
          <UiButton variant="secondary" size="sm" icon="upload" :loading="importingProject" @click="importProject()">
            {{ t('workspace.projects.importProject') }}
          </UiButton>
          <UiButton variant="secondary" size="sm" icon="plus" @click="openProject()">
            {{ t('workspace.projects.newProject') }}
          </UiButton>
        </header>

        <div v-if="store.projects.length" class="grid gap-[var(--pad-panel-md)] grid-cols-[repeat(auto-fill,minmax(260px,1fr))]">
          <div v-for="project in projectCards" :key="project.id"
            class="group relative flex cursor-pointer flex-col gap-[var(--pad-panel-sm)] rounded-[var(--r-card)] bg-subtle p-[var(--pad-panel)] text-left transition-colors duration-[var(--t-fast)] hover:bg-[var(--surface-hover)] focus-ring"
            role="button" tabindex="0"
            @click="router.push(`/project/${project.id}`)"
            @keydown.enter="router.push(`/project/${project.id}`)">
            <!-- 顶部行：状态徽标在名字左侧（视觉起点），悬浮操作独占右侧不再与徽标争位 -->
            <div class="flex items-center justify-between gap-[8px]">
              <div class="flex min-w-0 items-center gap-[var(--pad-chip)]">
                <UiBadge class="flex-none"
                  :tone="PROJECT_STATE_TONE[projectRunState(project.id)]"
                  size="sm">
                  <!-- 运行中 / 排期中：徽标内呼吸绿点（与工作流卡片 wf-run-glow 同款脉动） -->
                  <span
                    v-if="projectRunState(project.id) === 'running' || projectRunState(project.id) === 'scheduled'"
                    class="project-run-dot wf-run-glow" />
                  {{ projectStatusLabel(project.id) }}
                </UiBadge>
                <span class="truncate text-[13px] font-600 text-1" :title="project.name">{{ project.name }}</span>
              </div>
              <div class="flex flex-none items-center gap-[4px]">
                <span
                  class="flex items-center gap-[2px] opacity-0 transition-opacity duration-[var(--t-fast)] group-hover:opacity-100 group-focus-within:opacity-100">
                  <UiIconButton icon="copy" size="sm" :iconSize="13" :title="t('common.duplicate')"
                    :disabled="duplicatingProject" @click.stop="duplicateProject(project.id)" />
                  <UiIconButton icon="pencil" size="sm" :iconSize="13" :title="t('common.rename')"
                    @click.stop="renameProjectTarget = project" />
                  <UiIconButton icon="trash" size="sm" :iconSize="13" :title="t('common.delete')"
                    @click.stop="askDeleteProject(project.id, project.name)" />
                </span>
              </div>
            </div>
            <!-- 卡片中心块：内容预览——画布引用的工作流 chips（最多 3 个，溢出 +N）；空实例退化为计数 + 打开画布引导。
                 白底浮块，静态无影保持干净，hover 时右下投影浮现（box-shadow 过渡平滑渐入） -->
            <div
              class="flex h-[72px] flex-col items-center justify-center gap-[4px] overflow-hidden rounded-[var(--r-inner)] bg-surface transition-[background-color,box-shadow] duration-[var(--t-fast)] group-hover:shadow-[var(--shadow-1)]">
              <template v-if="project.wfItems.length">
                <div class="flex w-full flex-wrap items-center justify-center gap-[4px] px-[var(--pad-panel-sm)]">
                  <span v-for="entry in project.wfItems.slice(0, 3)" :key="entry.id"
                    class="max-w-[110px] truncate rounded-[var(--r-chip)] bg-subtle px-[8px] py-[1px] text-[11px] font-500 text-2"
                    :title="entry.name">
                    {{ entry.name }}
                  </span>
                  <span v-if="project.wfItems.length > 3" class="text-[11px] text-3">
                    +{{ project.wfItems.length - 3 }}
                  </span>
                </div>
                <span class="inline-flex items-center gap-[5px] text-[11px] text-3 group-hover:text-1">
                  <UiIcon name="sitemap"
                    class="transition-colors duration-[var(--t-fast)] group-hover:text-[var(--surface-inverse)]" />
                  {{ t('workspace.projects.openCanvas') }}
                </span>
              </template>
              <template v-else>
                <span class="text-[12px] tabular text-2">
                  {{ t('workspace.projects.workflowCount', { count: 0 }) }}
                </span>
                <span class="inline-flex items-center gap-[5px] text-[11px] text-3 group-hover:text-1">
                  <UiIcon name="sitemap"
                    class="transition-colors duration-[var(--t-fast)] group-hover:text-[var(--surface-inverse)]" />
                  {{ t('workspace.projects.openCanvas') }}
                </span>
              </template>
            </div>
            <div class="flex items-center justify-between text-[11px] text-3">
              <span class="font-[var(--font-mono)]">
                <template v-if="project.triggerType === 'cron'">
                  {{
                    project.nextRunAt
                      ? t('workspace.projects.nextRun', {
                        time: formatTime(project.nextRunAt).slice(5, 16)
                      })
                      : projectRunState(project.id) === 'scheduled'
                        ? t('workspace.projects.awaitingSchedule')
                        : t('workspace.projects.cronUnscheduled')
                  }}
                </template>
                <template v-else>{{ t('workspace.projects.manual') }}</template>
              </span>
              <span class="font-[var(--font-mono)]">{{ formatRelative(project.updatedAt) }}</span>
            </div>
          </div>
        </div>

        <div v-else class="rounded-[var(--r-card)] border border-transparent bg-subtle">
          <UiEmpty compact icon="th-large" :title="t('workspace.projects.emptyTitle')"
            :description="t('workspace.projects.emptyDesc')">
            <div class="flex items-center justify-center gap-[8px]">
              <UiButton variant="primary" size="sm" icon="sparkles" @click="router.push('/chat')">
                {{ t('workspace.projects.aiBuild') }}
              </UiButton>
              <UiButton variant="secondary" size="sm" icon="plus" @click="openProject()">
                {{ t('workspace.projects.newProject') }}
              </UiButton>
              <UiButton variant="secondary" size="sm" icon="upload" :loading="importingProject"
                @click="importProject()">
                {{ t('workspace.projects.importProject') }}
              </UiButton>
            </div>
          </UiEmpty>
        </div>
      </section>

      <!-- 工作流 -->
      <section class="mt-[26px]">
        <header class="mb-[var(--pad-panel-sm)] flex items-center gap-[8px]">
          <h2 class="text-[18px] font-600 text-1">{{ t('workspace.workflows.title') }}</h2>
          <span class="font-[var(--font-mono)] text-[11px] text-3">{{ rows.length }}</span>
          <span class="flex-1" />
          <!-- 类型下拉筛选：与顶栏类型 chips 同一状态源，按工作流类型过滤列表 -->
          <UiSelect v-model="typeFilter" :options="filters" size="sm" style="width: 130px" />
          <UiSegmented v-model="sortMode" size="sm" :items="sortItems" />
        </header>

        <!-- 批量管理工具条：管理模式下出现，全选 / 已选计数 / 归档 / 删除 / 退出 -->
        <div v-if="manageMode"
          class="mb-[var(--pad-panel-sm)] flex items-center gap-[var(--pad-panel-sm)] rounded-[var(--r-card)] border border-hairline bg-subtle px-[var(--pad-panel-md)] py-[8px]">
          <label class="flex cursor-pointer items-center gap-[var(--pad-chip)] text-[12px] text-1" @click.prevent="toggleSelectAll">
            <input type="checkbox" class="h-[14px] w-[14px] cursor-pointer accent-[var(--surface-inverse)]"
              :checked="allSelected" />
            {{ t('workspace.manage.selectAll') }}
          </label>
          <span class="font-[var(--font-mono)] text-[11px] text-3">
            {{ t('workspace.manage.selected', { count: selectedIds.length }) }}
          </span>
          <span class="flex-1" />
          <UiButton variant="secondary" size="sm" icon="box" :disabled="!selectedIds.length || batchBusy"
            @click="batchArchive">
            {{ t('common.archive') }}
          </UiButton>
          <UiButton variant="danger" size="sm" icon="trash" :disabled="!selectedIds.length || batchBusy"
            @click="batchDeleteOpen = true">
            {{ t('common.delete') }}
          </UiButton>
          <UiButton variant="ghost" size="sm" :disabled="batchBusy" @click="toggleManage">
            {{ t('common.cancel') }}
          </UiButton>
        </div>

        <div v-if="rows.length" class="overflow-hidden  rounded-[var(--r-card)] bg-surface">
          <div v-for="item in rows" :key="item.id"
            class="grid items-center gap-[var(--pad-panel-md)] min-h-[52px] border-b px-[var(--pad-panel-md)] py-[8px] transition-colors duration-[var(--t-fast)] [border-bottom-color:var(--border-subtle)] hover:bg-subtle last:border-b-0"
            :class="[
              item.archived && 'opacity-[0.55]',
              manageMode
                ? 'grid-cols-[28px_132px_minmax(0,1fr)_140px_130px_150px_156px]'
                : 'grid-cols-[132px_minmax(0,1fr)_140px_130px_150px_156px]'
            ]">
            <span v-if="manageMode" class="flex items-center">
              <input type="checkbox" class="h-[14px] w-[14px] cursor-pointer accent-[var(--surface-inverse)]"
                :checked="selectedIds.includes(item.id)" @change="toggleSelect(item.id)" />
            </span>
            <span
              class="inline-flex h-[24px] w-fit items-center whitespace-nowrap rounded-[var(--r-chip)] bg-subtle px-[var(--pad-panel-sm)] text-[11px] font-500 text-2"
              :title="glowReason(item.id)
                ? `${TYPE_META[item.type].hint} · ${t(glowReason(item.id) === 'afterglow' ? 'workspace.workflows.recentlyRan' : 'workspace.workflows.runningNow')}`
                : TYPE_META[item.type].hint">
              <UiIcon :name="TYPE_META[item.type].icon"
                class="mr-[4px]"
                :class="glowReason(item.id) && 'wf-run-glow'" />
              {{ TYPE_META[item.type].label }}
            </span>

            <div class="flex min-w-0 flex-col gap-[2px]">
              <div class="group flex min-w-0 items-center gap-[2px]">
                <UiButton variant="bare"
                  class="min-w-0 max-w-full cursor-pointer overflow-hidden text-ellipsis whitespace-nowrap p-0 text-left text-[12px] font-500 text-1 hover:underline hover:[text-underline-offset:2px]"
                  :title="item.name" @click="router.push(`/workflow/${item.id}`)">
                  {{ item.name }}
                </UiButton>
                <UiIconButton
                  class="opacity-0 transition-opacity duration-[var(--t-fast)] !text-3 group-hover:opacity-100 group-focus-within:opacity-100 hover:!text-1"
                  icon="pencil" size="sm" :title="t('common.rename')" :iconSize="13" @click="renameTarget = item" />
              </div>
              <UiButton variant="bare"
                class="block w-full cursor-pointer overflow-hidden text-ellipsis whitespace-nowrap p-0 text-left text-[11px] text-3"
                :title="item.tags.length ? item.tags.map((tag) => `#${tag}`).join(' ') : undefined"
                @click="router.push(`/workflow/${item.id}`)">
                <template v-if="item.targetUrl">{{ item.targetUrl }}</template>
                <template v-else>
                  {{ t('workspace.workflows.noTarget', { count: item.nodeCount }) }}
                </template>
                <span v-if="item.tags.length" class="ml-[var(--pad-chip)] text-3">
                  · {{item.tags.slice(0, 3).map((tag) => `#${tag}`).join(' ')}}<template v-if="item.tags.length > 3">
                    +{{ item.tags.length - 3 }}</template>
                </span>
              </UiButton>
            </div>

            <!-- 项目引用：被哪个项目画布引用（没有就明确写「未被引用」，不是留空） -->
            <div class="flex min-w-0 flex-wrap items-center gap-[4px]" :title="projectRefTitle(item.id)">
              <template v-if="projectRefs(item.id).length">
                <UiChip v-for="ref in projectRefs(item.id).slice(0, 2)" :key="ref.id" size="sm" clickable
                  @click="router.push(`/project/${ref.id}`)">
                  <span class="block max-w-[84px] truncate">{{ ref.name }}</span>
                </UiChip>
                <span v-if="projectRefs(item.id).length > 2" class="whitespace-nowrap text-[11px] text-3">
                  +{{ projectRefs(item.id).length - 2 }}
                </span>
              </template>
              <span v-else class="whitespace-nowrap text-[11px] text-3">{{
                t('workspace.workflows.noProjectRef') }}</span>
            </div>

            <div class="flex min-w-0 flex-col gap-[3px]">
              <span class="text-[13px] font-700 text-1">{{ formatPercent(item.stat.successRate) }}</span>
              <span class="whitespace-nowrap text-[11px] text-3">
                {{
                  t('workspace.workflows.runStats', {
                    count: item.stat.runCount,
                    duration: formatDuration(item.stat.avgDurationMs)
                  })
                }}
              </span>
            </div>

            <div class="flex min-w-0 flex-row items-center gap-[var(--pad-chip)]">
              <template v-if="item.lastRun">
                <UiBadge size="sm"
                  :tone="item.lastRun.status === 'success' ? 'success' : item.lastRun.status === 'failed' ? 'danger' : 'neutral'">
                  {{ runStatusLabel(item.lastRun.status) }}
                </UiBadge>
                <span class="whitespace-nowrap font-[var(--font-mono)] text-[11px] text-3">{{
                  formatRelative(item.lastRun.startedAt) }}</span>
              </template>
              <span v-else class="whitespace-nowrap font-[var(--font-mono)] text-[11px] text-3">{{
                t('workspace.workflows.neverRun') }}</span>
            </div>

            <div class="flex items-center justify-end gap-[2px]">
              <UiIconButton icon="info" :title="t('workspace.detail.title')" @click="detailId = item.id" />
              <UiIconButton icon="pen-line" :title="t('common.edit')" @click="router.push(`/workflow/${item.id}`)" />
              <UiIconButton icon="copy" :title="t('common.duplicate')" @click="duplicate(item.id)" />
              <UiIconButton :icon="item.archived ? 'replay' : 'box'"
                :title="item.archived ? t('common.unarchive') : t('common.archive')"
                @click="archive(item.id, !item.archived)" />
              <UiIconButton icon="trash" :title="t('common.delete')" @click="askDelete(item.id, item.name)" />
            </div>
          </div>
        </div>

        <UiEmpty v-else icon="file-plus" :title="t('workspace.workflows.emptyTitle')"
          :description="t('workspace.workflows.emptyDesc')">
          <div class="flex flex-wrap justify-center gap-[8px]">
            <UiButton variant="primary" icon="sparkles" @click="router.push('/chat')">
              {{ t('workspace.workflows.aiBuild') }}
            </UiButton>
            <UiButton variant="secondary" icon="globe" @click="openCreate('page')">
              {{ t('workspace.types.page.label') }}
            </UiButton>
            <UiButton variant="secondary" icon="arrow-right-arrow-left" @click="openCreate('http')">
              {{ t('workspace.types.http.label') }}
            </UiButton>
            <UiButton variant="secondary" icon="code" @click="openCreate('script')">
              {{ t('workspace.types.script.label') }}
            </UiButton>
          </div>
        </UiEmpty>
      </section>
    </div>

    <!-- 新建工作流 -->
    <UiDialog :open="createOpen" :title="t('workspace.dialogs.createTitle')"
      :description="t('workspace.dialogs.createDesc')" @close="createOpen = false">
      <div class="flex flex-col gap-[16px]">
        <!-- 从模板开始：一键克隆预置场景，普通用户的主要入口 -->
        <UiField :label="t('workspace.templates.title')" :hint="t('workspace.templates.hint')">
          <div class="grid grid-cols-3 gap-[8px]">
            <UiButton v-for="tpl in TEMPLATES" :key="tpl.id" variant="bare" :loading="creating"
              class="flex cursor-pointer flex-col items-start gap-[4px] border border-hairline rounded-[var(--r-card)] bg-surface p-[var(--pad-panel-sm)] text-left transition-colors duration-[var(--t-fast)] hover:border-[var(--surface-inverse)]"
              @click="createFromTemplate(tpl)">
              <UiIcon :name="tpl.icon" class="text-[var(--icon-lg)]" />
              <span class="text-[12px] font-700">{{ t(`workspace.templates.${tpl.key}.name`) }}</span>
              <span class="text-[11px] leading-[1.4] opacity-[0.65]">{{ t(`workspace.templates.${tpl.key}.desc`) }}</span>
            </UiButton>
          </div>
        </UiField>

        <div class="flex items-center gap-[var(--pad-panel-sm)]">
          <span class="h-[1px] flex-1 bg-[var(--border-subtle)]" />
          <span class="text-[11px] text-3">{{ t('workspace.templates.orCustom') }}</span>
          <span class="h-[1px] flex-1 bg-[var(--border-subtle)]" />
        </div>

        <UiField :label="t('workspace.dialogs.name')" required>
          <UiInput v-model="form.name" block :placeholder="t('workspace.dialogs.namePlaceholder')"
            @enter="submitCreate" />
        </UiField>

        <UiField :label="t('workspace.dialogs.type')">
          <div class="grid grid-cols-3 gap-[8px]">
            <UiButton v-for="(meta, key) in TYPE_META" :key="key" variant="bare"
              class="flex cursor-pointer flex-col items-start gap-[4px] border border-hairline rounded-[var(--r-card)] bg-surface p-[var(--pad-panel-sm)] text-left transition-colors duration-[var(--t-fast)] hover:border-[var(--text-tertiary)]"
              :class="form.type === key && '!border-[var(--surface-inverse)] text-1 [box-shadow:0_0_0_1px_var(--surface-inverse)]'"
              @click="form.type = key as WorkflowType">
              <UiIcon :name="meta.icon" class="text-[var(--icon-lg)]" />
              <span class="text-[12px] font-700">{{ meta.label }}</span>
              <span class="text-[11px] leading-[1.4] opacity-[0.65]">{{ meta.hint }}</span>
            </UiButton>
          </div>
        </UiField>

        <UiField :label="t('workspace.dialogs.description')" :hint="t('workspace.dialogs.descriptionHint')">
          <UiInput v-model="form.description" block :placeholder="t('workspace.dialogs.descriptionPlaceholder')" />
        </UiField>

        <UiField :label="t('workspace.dialogs.tags')" :hint="t('workspace.dialogs.tagsHint')">
          <UiInput v-model="form.tags" block :placeholder="t('workspace.dialogs.tagsPlaceholder')" />
        </UiField>
      </div>

      <template #footer>
        <UiButton variant="secondary" @click="createOpen = false">{{ t('common.cancel') }}</UiButton>
        <UiButton variant="primary" :loading="creating" @click="submitCreate">
          {{ t('workspace.dialogs.createAndOpen') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- 新建项目（进入 M6 编排画布） -->
    <UiDialog :open="projectOpen" :title="t('workspace.dialogs.projectTitle')"
      :description="t('workspace.dialogs.projectDesc')" @close="projectOpen = false">
      <div class="flex flex-col gap-[16px]">
        <UiField :label="t('workspace.dialogs.name')" required>
          <UiInput v-model="projectForm.name" block :placeholder="t('workspace.dialogs.projectNamePlaceholder')"
            @enter="submitProject" />
        </UiField>

        <UiField :label="t('workspace.dialogs.description')" :hint="t('workspace.dialogs.projectDescriptionHint')">
          <UiInput v-model="projectForm.description" block
            :placeholder="t('workspace.dialogs.projectDescriptionPlaceholder')" />
        </UiField>
      </div>

      <template #footer>
        <UiButton variant="secondary" @click="projectOpen = false">{{ t('common.cancel') }}</UiButton>
        <UiButton variant="primary" :loading="creatingProject" @click="submitProject">
          {{ t('workspace.dialogs.createAndEnter') }}
        </UiButton>
      </template>
    </UiDialog>

    <ConfirmDialog :open="!!confirmTarget" danger :title="t('workspace.dialogs.deleteTitle')"
      :description="t('workspace.dialogs.deleteDesc', { name: confirmTarget?.name ?? '' })"
      :confirm-text="t('common.delete')" @cancel="confirmTarget = null" @confirm="confirmDelete" />

    <!-- 批量删除确认：被项目实例引用的项会被服务端拦截，逐项跳过并汇总提示 -->
    <ConfirmDialog :open="batchDeleteOpen" danger :title="t('workspace.manage.deleteTitle')"
      :description="t('workspace.manage.deleteDesc', { count: selectedIds.length })" :confirm-text="t('common.delete')"
      :busy="batchBusy" @cancel="batchDeleteOpen = false" @confirm="confirmBatchDelete" />

    <RenameWorkflowDialog :open="!!renameTarget" :workflow="renameTarget" @update:open="renameTarget = null" />

    <ConfirmDialog :open="!!deleteProjectTarget" danger :title="t('workspace.dialogs.deleteProjectTitle')"
      :description="t('workspace.dialogs.deleteProjectDesc', { name: deleteProjectTarget?.name ?? '' })"
      :confirm-text="t('common.delete')" @cancel="deleteProjectTarget = null" @confirm="confirmDeleteProject" />

    <RenameProjectDialog :open="!!renameProjectTarget" :project="renameProjectTarget"
      @update:open="renameProjectTarget = null" @renamed="store.refresh()" />

    <WorkflowDetailDialog :open="!!detailId" :workflow-id="detailId" @update:open="!$event && (detailId = null)"
      @changed="store.refresh()" />
  </div>
</template>

<style scoped>
/* 实例卡运行中：状态徽标内的呼吸绿点（动画复用 .wf-run-glow 的透明度脉动） */
.project-run-dot {
  display: inline-block;
  width: 6px;
  height: 6px;
  margin-right: 4px;
  border-radius: 999px;
  background: var(--state-success);
}

/* 运行实例内的类型徽标图标：绿色呼吸光晕（1.2s 一轮，透明度 + 光晕同步脉动） */
.wf-run-glow {
  color: var(--state-success);
  animation: wf-run-glow 1.2s ease-in-out infinite;
}

@keyframes wf-run-glow {
  0%,
  100% {
    opacity: 1;
    filter: drop-shadow(0 0 1px rgb(34 197 94 / 0.45));
  }

  50% {
    opacity: 0.45;
    filter: drop-shadow(0 0 5px rgb(34 197 94 / 0.95));
  }
}

@media (prefers-reduced-motion: reduce) {
  .wf-run-glow {
    animation: none;
  }
}
</style>
