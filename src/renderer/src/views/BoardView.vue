<script setup lang="ts">
/**
 * M8 数据看板页：列表态 / 展示态 / 编辑态 三合一（路由 /board/:id?）。
 *
 * 编辑态用 grid-layout-plus 提供拖拽换位与八向缩放；展示态零 chrome 纯内容。
 * 拖拽产生的坐标改动落在 store 的 draft 上，点保存才落库。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { GridLayout, GridItem } from 'grid-layout-plus'
import type { BoardWidget, Dashboard } from '@shared/types'
import { useBoardStore } from '@/stores/board'
import { useUiStore } from '@/stores/ui'
import ContextBar from '@/components/shell/ContextBar.vue'
import UiButton from '@/ui/UiButton.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiInput from '@/ui/UiInput.vue'
import UiSelect from '@/ui/UiSelect.vue'
import UiEmpty from '@/ui/UiEmpty.vue'
import UiLoading from '@/ui/UiLoading.vue'
import UiDialog from '@/ui/UiDialog.vue'
import UiField from '@/ui/UiField.vue'
import UiColorPicker from '@/ui/UiColorPicker.vue'
import UiSegmented from '@/ui/UiSegmented.vue'
import UiIcon from '@/ui/UiIcon.vue'
import ConfirmDialog from '@/components/common/ConfirmDialog.vue'
import WidgetCard from '@/components/board/WidgetCard.vue'
import WidgetConfigDrawer from '@/components/board/WidgetConfigDrawer.vue'
import { api } from '@/lib/api'

const props = defineProps<{ id?: string }>()

const { t } = useI18n()
const router = useRouter()
const board = useBoardStore()
const ui = useUiStore()

/* ---------------- 列表态 ---------------- */

const creating = ref(false)
const newName = ref('')
const nameInput = ref<InstanceType<typeof UiInput> | null>(null)

async function createBoard(): Promise<void> {
  const name = newName.value.trim()
  // 空名称不再静默禁用按钮（disabled 吞掉点击、无任何反馈，用户感知为「点了没反应」）：
  // 提示 + 聚焦输入框，让「为什么没创建」有明确答案
  if (!name) {
    ui.toast(t('board.nameRequired'), 'neutral')
    nameInput.value?.$el?.querySelector('input')?.focus()
    return
  }
  creating.value = true
  try {
    const created = await board.create(name)
    newName.value = ''
    await openBoard(created.id, true)
  } catch (error) {
    ui.toast(t('board.create'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    creating.value = false
  }
}

const removeTarget = ref<{ id: string; name: string } | null>(null)

async function confirmRemove(): Promise<void> {
  if (!removeTarget.value) return
  await board.remove(removeTarget.value.id)
  removeTarget.value = null
}

function openBoard(id: string, edit = false): void {
  const found = board.boards.find((b) => b.id === id)
  if (!found) return
  board.openInDraft(found)
  editing.value = edit
  void router.replace(edit ? `/board/${id}?edit=1` : `/board/${id}`)
}

/* ---------------- 展示 / 编辑态 ---------------- */

const editing = ref(false)
const refreshKey = ref(0)
const configWidget = ref<BoardWidget | null>(null)
const saving = ref(false)
/** 板级样式弹窗（P4：板底色/默认卡片外观/默认调色板） */
const boardStyleOpen = ref(false)

const draftWidgets = computed(() => board.draft?.layout.widgets ?? [])

/* ---------------- 全局筛选器栏 ----------------
 * 板级筛选（维度值选择，作用全部数据卡）+ 图表交叉筛选的运行时状态在 board store；
 * 这里维护「可选维度列清单」：从各数据卡的 category（+热力图借用 filters[0]）收口去重，
 * 候选值在选列后经 datasource.preview 拉（最多 50 个，字符串去重）。 */

interface FilterColumn {
  key: string
  /** 该列出现在哪些卡片上（展示用，空 = 卡片已删） */
  from: string[]
}
const filterColumns = computed<FilterColumn[]>(() => {
  const map = new Map<string, string[]>()
  for (const w of draftWidgets.value) {
    if (!['kpi', 'chart', 'table', 'progress', 'kpiGrid'].includes(w.type)) continue
    const col = w.bind.category
    if (!col) continue
    const from = map.get(col) ?? []
    from.push(w.title || w.type)
    map.set(col, from)
  }
  return [...map.entries()].map(([key, from]) => ({ key, from }))
})

const filterValues = ref<Record<string, string[]>>({})
const filterValuesLoading = ref<string | null>(null)

/** 选定维度列后拉候选值（预览 50 行去重；失败置空数组不阻塞） */
async function loadFilterValues(key: string): Promise<void> {
  if (filterValues.value[key]) return
  filterValuesLoading.value = key
  try {
    const sourceId = draftWidgets.value.find((w) => w.bind.category === key && w.query.kind === 'datasource')
      ?.query.dataSourceId
    if (!sourceId) {
      filterValues.value[key] = []
      return
    }
    const preview = await api.datasource.preview(sourceId, 50)
    const seen = new Set<string>()
    const values: string[] = []
    for (const row of preview.rows) {
      const v = String(row[key] ?? '')
      if (v && !seen.has(v)) {
        seen.add(v)
        values.push(v)
      }
      if (values.length >= 50) break
    }
    filterValues.value[key] = values
  } catch {
    filterValues.value[key] = []
  } finally {
    filterValuesLoading.value = null
  }
}

/** grid-layout-plus 的布局模型（v-model:layout 全量回写） */
const gridLayout = computed({
  get: () =>
    draftWidgets.value.map((w) => ({
      i: w.id,
      x: w.grid.x,
      y: w.grid.y,
      w: w.grid.w,
      h: w.grid.h
    })),
  set: (layouts) => {
    board.applyLayout(layouts)
  }
})

function onLayoutChange(payload: unknown): void {
  // grid-layout-plus 拖拽/缩放过程中只改内部 currentLayout（就是传入的 layout 数组元素），
  // 非 responsive 模式从不发射 update:layout（v-model setter 不触发）——layout-updated
  // 是 dragend/resizeend 后唯一的回写途径。坐标真变化才回写，避免「回写→watch→layoutUpdate→
  // 再发射」死循环（挂载与内部同步触发的 layout-updated 值不变，会被这里拦下）。
  const layouts = payload as Array<{ i: string; x: number; y: number; w: number; h: number }>
  if (!Array.isArray(layouts) || !layouts.length || !board.draft) return
  const changed = layouts.some((l) => {
    const widget = board.draft!.layout.widgets.find((w) => w.id === l.i)
    return (
      widget &&
      (widget.grid.x !== l.x || widget.grid.y !== l.y || widget.grid.w !== l.w || widget.grid.h !== l.h)
    )
  })
  if (changed) board.applyLayout(layouts)
}

function onItemResize(i: unknown, h: number, w: number): void {
  if (!board.draft) return
  const widget = board.draft.layout.widgets.find((d) => d.id === i)
  if (!widget || (widget.grid.w === w && widget.grid.h === h)) return
  board.applyLayout([{ i: String(i), x: widget.grid.x, y: widget.grid.y, w, h }])
}

function addWidget(type: BoardWidget['type']): void {
  const widget = board.makeWidget(type, draftWidgets.value.length)
  // 摆到当前最底部，避免和已有卡片重叠（grid-layout-plus 会自动压实）
  const maxY = draftWidgets.value.reduce((acc, w) => Math.max(acc, w.grid.y + w.grid.h), 0)
  widget.grid.y = maxY
  if (type === 'kpi') widget.grid.x = 0
  board.addWidget(widget)
  configWidget.value = widget
}

async function saveBoard(): Promise<void> {
  if (!board.draft) return
  saving.value = true
  try {
    await board.save()
    ui.toast(t('board.saved'), 'success')
  } catch (error) {
    ui.toast(t('board.save'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    saving.value = false
  }
}

function exitBoard(): void {
  board.closeDraft()
  configWidget.value = null
  void router.replace('/board')
}

/* ---------------- 整板 PNG 导出 ---------------- */

const exportingPng = ref(false)

/** 截图的是当前窗口画面（主进程 capturePage），提示先切到想导出的视图 */
async function exportPng(): Promise<void> {
  if (!board.draft) return
  exportingPng.value = true
  try {
    const path = await api.dashboard.exportPng(board.draft.name)
    if (path) ui.toast(t('board.exportedPng'), 'success', path)
  } catch (error) {
    ui.toast(t('board.exportPng'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    exportingPng.value = false
  }
}

/* ---------------- 自动刷新 ---------------- */

let timer: number | null = null
function restartTimer(): void {
  if (timer) {
    window.clearInterval(timer)
    timer = null
  }
  const sec = board.draft?.refreshSec ?? 0
  if (sec > 0) {
    timer = window.setInterval(() => {
      // 页面不可见时暂停轮询（后台窗口不产生无谓取数流量）
      if (document.visibilityState === 'visible') refreshKey.value += 1
    }, sec * 1000)
  }
}
watch(
  () => board.draft?.refreshSec,
  () => restartTimer()
)
onBeforeUnmount(() => {
  if (timer) window.clearInterval(timer)
})

/* ---------------- 路由联动 ---------------- */

onMounted(async () => {
  await board.refresh()
  if (props.id) {
    const found = board.boards.find((b) => b.id === props.id)
    if (found) {
      board.openInDraft(found)
      editing.value = new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('edit') === '1'
    }
  }
})

watch(
  () => props.id,
  async (id) => {
    if (!id) {
      board.closeDraft()
      return
    }
    if (board.draft?.id !== id) {
      await board.refresh()
      const found = board.boards.find((b) => b.id === id)
      if (found) board.openInDraft(found)
    }
  }
)

const addOptions = computed(() => [
  { label: t('board.typeKpi'), value: 'kpi' },
  { label: t('board.typeChart'), value: 'chart' },
  { label: t('board.typeTable'), value: 'table' },
  { label: t('board.typeProgress'), value: 'progress' },
  { label: t('board.typeKpiGrid'), value: 'kpiGrid' },
  { label: t('board.typeText'), value: 'text' },
  { label: t('board.typeImage'), value: 'image' },
  { label: t('board.typeIframe'), value: 'iframe' }
])

/* ---------------- 板级默认（P4） ---------------- */

const boardDefaults = computed(() => board.draft?.layout.defaults ?? {})

/** 板底色应用到画布容器（未配置走主题凹陷画布色） */
const boardBgStyle = computed(() => ({
  background: boardDefaults.value.background || 'var(--surface-sunken)'
}))

function patchDefaults(part: Partial<NonNullable<Dashboard['layout']['defaults']>>): void {
  if (!board.draft) return
  if (!board.draft.layout.defaults) board.draft.layout.defaults = {}
  Object.assign(board.draft.layout.defaults, part)
  board.markDirty()
}

const paletteOptions = computed(() =>
  (['theme', 'tableau10', 'tableau20', 'monochrome', 'warm', 'cool'] as const).map((p) => ({ label: t(`board.palette_${p}`), value: p }))
)
</script>

<template>
  <div class="flex h-full flex-col overflow-hidden">
    <ContextBar />

    <!-- 列表态 -->
    <div v-if="!board.draft" class="flex min-h-0 flex-1 flex-col overflow-y-auto p-4">
      <div class="mb-3 flex items-center gap-2">
        <UiInput
          ref="nameInput"
          v-model="newName"
          class="max-w-64"
          :placeholder="t('board.namePlaceholder')"
          @keyup.enter="createBoard"
        />
        <UiButton variant="primary" :loading="creating" @click="createBoard">
          {{ t('board.create') }}
        </UiButton>
      </div>
      <UiLoading v-if="board.loading && !board.boards.length" class="mt-8" />
      <UiEmpty v-else-if="!board.boards.length" :title="t('board.empty')" :description="t('board.emptyHint')" />
      <div v-else class="grid grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-3">
        <div v-for="item in board.boards" :key="item.id"
          class="cursor-pointer panel-surface p-3 transition-colors hover:border-[var(--border-strong)]"
          @click="openBoard(item.id)">
          <div class="flex items-start justify-between gap-2">
            <div class="min-w-0">
              <div class="truncate text-sm font-semibold" style="color: var(--text-primary)">{{ item.name }}</div>
              <div class="mt-1 text-xs" style="color: var(--text-secondary)">
                {{ t('board.widgetCount', { n: item.layout.widgets.length }) }}
              </div>
            </div>
            <UiIconButton icon="trash" size="sm" :title="t('board.delete')" @click.stop="removeTarget = { id: item.id, name: item.name }" />
          </div>
        </div>
      </div>
    </div>

    <!-- 展示 / 编辑态 -->
    <template v-else>
      <div class="flex flex-none items-center gap-2 px-3 py-2">
        <UiIconButton icon="chevron-left" :title="t('board.back')" @click="exitBoard" />
        <UiInput
          :model-value="board.draft.name"
          class="max-w-56"
          @update:model-value="(v: string) => { if (board.draft) { board.draft.name = v; board.markDirty() } }"
        />
        <span v-if="board.dirty" class="text-xs" style="color: var(--state-warning)">● {{ t('board.unsavedTip') }}</span>
        <div class="flex-1"></div>
        <div class="flex items-center gap-1">
          <UiSelect
            :model-value="String(board.draft.refreshSec)"
            class="w-28"
            :options="[
              { label: '0s', value: '0' },
              { label: '30s', value: '30' },
              { label: '60s', value: '60' },
              { label: '300s', value: '300' }
            ]"
            @update:model-value="(v: string | number) => board.patchMeta(board.draft!.id, { refreshSec: Number(v) || 0 })"
          />
          <UiIconButton icon="palette" :title="t('board.boardStyle')" @click="boardStyleOpen = true" />
          <UiIconButton icon="camera" :title="t('board.exportPng')" :loading="exportingPng" @click="exportPng" />
          <UiIconButton icon="refresh" :title="t('board.refresh')" @click="refreshKey += 1" />
          <UiButton v-if="editing && board.dirty" variant="primary" size="sm" :loading="saving" @click="saveBoard">
            {{ t('board.save') }}
          </UiButton>
          <UiButton size="sm" @click="editing = !editing">
            {{ editing ? t('board.editDone') : t('board.edit') }}
          </UiButton>
        </div>
      </div>

      <!-- 全局筛选器栏：维度下拉 + 值选择（作用于全部数据卡）；有交叉筛选时显示清除按钮 -->
      <div
        v-if="filterColumns.length"
        class="flex flex-none flex-wrap items-center gap-2 border-b px-3 py-1.5"
        style="border-color: var(--border-default)"
      >
        <span class="text-[11px] font-500" style="color: var(--text-tertiary, var(--text-secondary))">
          <UiIcon name="sliders-h" :size="12" /> {{ t('board.filters') }}
        </span>
        <template v-for="col in filterColumns" :key="col.key">
          <UiSelect
            class="w-36"
            :model-value="board.globalFilters.find((f) => f.key === col.key)?.value ?? ''"
            :options="[{ label: `${col.key}：${t('board.filterAll')}`, value: '' }, ...(filterValues[col.key] ?? []).map((v) => ({ label: v, value: v }))]"
            :placeholder="col.key"
            @update:model-value="
              (v: string | number) => {
                board.setGlobalFilter(col.key, String(v))
                void loadFilterValues(col.key)
              }
            "
          />
        </template>
        <UiIconButton
          v-if="board.globalFilters.length || board.crossFilters.length"
          icon="times"
          size="sm"
          :title="t('board.filterClearAll')"
          @click="board.clearAllFilters()"
        />
        <span v-if="board.crossFilters.length" class="text-[11px]" style="color: var(--text-secondary)">
          {{ t('board.crossFilterActive', { n: board.crossFilters.length }) }}
        </span>
      </div>

      <!-- 画布行：左侧画布 + 右侧卡片配置侧边栏（侧边栏仅编辑态且有选中卡片时出现） -->
      <div class="flex min-h-0 flex-1">
        <div class="min-h-0 flex-1 overflow-y-auto p-3" :style="boardBgStyle">
          <!-- 编辑态：添加卡片工具条 -->
          <div v-if="editing" class="mb-2 flex items-center gap-2">
            <span class="text-xs" style="color: var(--text-secondary)">{{ t('board.addWidget') }}:</span>
            <UiButton v-for="opt in addOptions" :key="opt.value" size="sm" variant="secondary" @click="addWidget(opt.value as BoardWidget['type'])">
              + {{ opt.label }}
            </UiButton>
          </div>

          <GridLayout
            v-model:layout="gridLayout"
            :col-num="12"
            :row-height="36"
            :margin="[12, 12]"
            :is-draggable="editing"
            :is-resizable="editing"
            :vertical-compact="true"
            :use-css-transforms="true"
            @layout-updated="onLayoutChange"
          >
            <GridItem
              v-for="w in draftWidgets"
              :key="w.id"
              :x="w.grid.x"
              :y="w.grid.y"
              :w="w.grid.w"
              :h="w.grid.h"
              :i="w.id"
              :min-w="2"
              :min-h="2"
              drag-allow-from=".board-drag-handle"
              drag-ignore-from=".no-drag"
              @resize="onItemResize"
            >
              <div class="board-drag-handle h-full w-full">
                <WidgetCard
                  :widget="w"
                  :refresh-key="refreshKey"
                  :editing="editing"
                  @config="configWidget = w"
                  @duplicate="board.duplicateWidget(w.id)"
                  @remove="board.removeWidget(w.id)"
                />
              </div>
            </GridItem>
          </GridLayout>

          <div v-if="!draftWidgets.length" class="flex h-64 items-center justify-center">
            <UiEmpty :title="t('board.addWidget')" :description="editing ? t('board.emptyHint') : t('board.edit')" />
          </div>
        </div>

        <!-- 卡片配置侧边栏：贴画布右缘，头部带当前卡片名，内容为 4 Tab 配置抽屉 -->
        <aside
          v-if="editing && configWidget"
          class="flex w-88 flex-none flex-col overflow-hidden"
          style="background: var(--surface-panel); border-left: 1px solid var(--border-default)"
          data-testid="widget-config-sidebar"
        >
          <div class="flex flex-none items-center justify-between border-b py-2 pl-3 pr-2" style="border-color: var(--border-default)">
            <div class="flex min-w-0 flex-col gap-0.5">
              <span class="text-[11px] font-500 leading-none" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.configWidget') }}</span>
              <span class="truncate text-sm font-600 leading-tight" style="color: var(--text-primary)">{{ configWidget.title || t('board.untitledWidget') }}</span>
            </div>
            <UiIconButton icon="times" size="sm" :title="t('common.close')" @click="configWidget = null" />
          </div>
          <div class="min-h-0 flex-1">
            <WidgetConfigDrawer v-if="configWidget" :widget="configWidget" @change="board.markDirty" />
          </div>
        </aside>
      </div>

      <!-- 板级样式弹窗（P4：板底色 / 默认卡片外观 / 默认调色板） -->
      <UiDialog :open="boardStyleOpen" :title="t('board.boardStyle')" :width="480" @close="boardStyleOpen = false">
        <div v-if="board.draft" class="flex flex-col gap-3">
          <UiField :label="t('board.cfgBoardBg')">
            <UiColorPicker
              :model-value="boardDefaults.background ?? ''"
              @update:model-value="(v: string) => patchDefaults({ background: v || undefined })"
            />
          </UiField>
          <UiField :label="t('board.cfgDefaultPalette')">
            <UiSelect
              :model-value="boardDefaults.palette ?? 'theme'"
              :options="paletteOptions"
              @update:model-value="(v: string) => patchDefaults({ palette: v as NonNullable<Dashboard['layout']['defaults']>['palette'] })"
            />
          </UiField>

          <div class="h-px" style="background: var(--border-default)"></div>
          <div class="text-[11px] font-600" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.secDefaultAppearance') }}</div>

          <UiField :label="t('board.cfgBgMode')">
            <UiSegmented
              :model-value="boardDefaults.appearance?.bgMode ?? 'theme'"
              :items="[
                { label: t('board.bgTheme'), value: 'theme' },
                { label: t('board.bgSolid'), value: 'solid' },
                { label: t('board.bgGradient'), value: 'gradient' },
                { label: t('board.bgTransparent'), value: 'transparent' }
              ]"
              size="sm"
              @update:model-value="(v: string) => patchDefaults({ appearance: { ...boardDefaults.appearance, bgMode: v as 'theme' | 'solid' | 'gradient' | 'transparent' } })"
            />
          </UiField>
          <UiField v-if="boardDefaults.appearance?.bgMode === 'solid'" :label="t('board.cfgBgColor')">
            <UiColorPicker
              :model-value="boardDefaults.appearance?.bgColor ?? ''"
              :theme-fallback="false"
              @update:model-value="(v: string) => patchDefaults({ appearance: { ...boardDefaults.appearance, bgColor: v } })"
            />
          </UiField>
          <div class="grid grid-cols-2 gap-2">
            <UiField :label="t('board.cfgRadius')">
              <UiInput
                :model-value="String(boardDefaults.appearance?.radius ?? 8)"
                type="number"
                @update:model-value="(v: string) => patchDefaults({ appearance: { ...boardDefaults.appearance, radius: Math.max(0, Number(v) || 0) } })"
              />
            </UiField>
            <UiField :label="t('board.cfgShadow')">
              <UiSelect
                :model-value="boardDefaults.appearance?.shadow ?? 'sm'"
                :options="[
                  { label: t('board.shadowNone'), value: 'none' },
                  { label: t('board.shadowSm'), value: 'sm' },
                  { label: t('board.shadowMd'), value: 'md' },
                  { label: t('board.shadowLg'), value: 'lg' }
                ]"
                @update:model-value="(v: string) => patchDefaults({ appearance: { ...boardDefaults.appearance, shadow: v as 'none' | 'sm' | 'md' | 'lg' } })"
              />
            </UiField>
          </div>
          <UiField :label="t('board.cfgBorderColor')">
            <UiColorPicker
              :model-value="boardDefaults.appearance?.borderColor ?? ''"
              @update:model-value="(v: string) => patchDefaults({ appearance: { ...boardDefaults.appearance, borderColor: v } })"
            />
          </UiField>
          <div class="text-[11px]" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.defaultsHint') }}</div>
        </div>
      </UiDialog>
    </template>

    <ConfirmDialog
      :open="Boolean(removeTarget)"
      :title="t('board.delete')"
      :description="t('board.deleteConfirm', { name: removeTarget?.name ?? '' })"
      :danger="true"
      @confirm="confirmRemove"
      @cancel="removeTarget = null"
    />
  </div>
</template>

<style>
/* grid-layout-plus 内部类（vgl-*）：编辑态给卡片虚线描边 + 拖拽手柄光标 */
.vgl-item--placeholder {
  background: var(--surface-inverse) !important;
  opacity: 0.15;
  border-radius: 8px;
}
.board-drag-handle {
  cursor: default;
}
.vgl-item:not(.vgl-item--placeholder) .board-drag-handle {
  cursor: grab;
}
.vgl-item--resizing .board-drag-handle,
.vgl-item--dragging .board-drag-handle {
  cursor: grabbing;
}
.vgl-item__resizer {
  z-index: 20;
}
</style>
