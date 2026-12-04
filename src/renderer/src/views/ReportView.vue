<script setup lang="ts">
/**
 * M9 AI 数据分析报告页：列表态 / 详情态 / 编辑态 三合一（路由 /report/:id?）。
 *
 * 详情态：最新一次运行的 Markdown 报告（结构化渲染标题/要点/表格）+ 运行历史 + 重推。
 * 编辑态：报告配置（数据段 query+bind 与看板卡片同构、叙述深度、飞书 webhook、cron 排期）。
 */
import { computed, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import type { ReportDefinition, ReportRun, ReportSection } from '@shared/types'
import { useReportStore, makeSection } from '@/stores/report'
import { api } from '@/lib/api'
import { useUiStore } from '@/stores/ui'
import ContextBar from '@/components/shell/ContextBar.vue'
import UiButton from '@/ui/UiButton.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiInput from '@/ui/UiInput.vue'
import UiSelect from '@/ui/UiSelect.vue'
import UiToggle from '@/ui/UiToggle.vue'
import UiEmpty from '@/ui/UiEmpty.vue'
import UiLoading from '@/ui/UiLoading.vue'
import UiField from '@/ui/UiField.vue'
import UiBadge from '@/ui/UiBadge.vue'
import UiDialog from '@/ui/UiDialog.vue'
import UiCronBuilder from '@/ui/UiCronBuilder.vue'
import ConfirmDialog from '@/components/common/ConfirmDialog.vue'
import type { DataSource } from '@shared/types'

const props = defineProps<{ id?: string }>()

const { t } = useI18n()
const router = useRouter()
const report = useReportStore()
const ui = useUiStore()

/* ---------------- 列表态 ---------------- */

const creating = ref(false)
const newName = ref('')
const nameInput = ref<InstanceType<typeof UiInput> | null>(null)

async function createReport(): Promise<void> {
  const name = newName.value.trim()
  // 空名称不再静默禁用按钮（disabled 吞掉点击、无任何反馈，用户感知为「点了没反应」）：
  // 提示 + 聚焦输入框，让「为什么没创建」有明确答案
  if (!name) {
    ui.toast(t('report.nameRequired'), 'neutral')
    nameInput.value?.$el?.querySelector('input')?.focus()
    return
  }
  creating.value = true
  try {
    const created = await report.create(name)
    newName.value = ''
    await openReport(created.id, true)
  } catch (error) {
    ui.toast(t('report.create'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    creating.value = false
  }
}

const removeTarget = ref<{ id: string; name: string } | null>(null)

function openReport(id: string, edit = false): void {
  editing.value = edit
  if (edit) {
    const found = report.reports.find((r) => r.id === id)
    if (found) report.openInDraft(found)
    void loadDataSources()
  } else {
    void report.loadRuns(id)
  }
  void router[edit ? 'replace' : 'push'](edit ? `/report/${id}?edit=1` : `/report/${id}`)
}

async function confirmRemove(): Promise<void> {
  if (!removeTarget.value) return
  try {
    await report.remove(removeTarget.value.id)
  } catch (error) {
    ui.toast(t('report.delete'), 'danger', error instanceof Error ? error.message : String(error))
  }
  removeTarget.value = null
}

/* ---------------- 详情态 ---------------- */

const current = computed<ReportDefinition | null>(() => {
  if (report.draft) return report.draft
  return report.reports.find((r) => r.id === props.id) ?? null
})

const latestRun = computed<ReportRun | null>(() => report.runs[0] ?? null)

/** 详情态顶部的 Markdown 简易渲染：标题/加粗行/列表/表格/分隔线 */
interface MdBlock {
  kind: 'h2' | 'h3' | 'bold' | 'listItem' | 'table' | 'sep' | 'text'
  text: string
  rows?: string[][]
}
const mdBlocks = computed<MdBlock[]>(() => {
  const md = latestRun.value?.markdown ?? ''
  const lines = md.split('\n')
  const blocks: MdBlock[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i] ?? ''
    if (line.startsWith('| ')) {
      const tableLines: string[] = []
      while (i < lines.length && (lines[i] ?? '').startsWith('|')) {
        tableLines.push(lines[i] ?? '')
        i += 1
      }
      const cells = (l: string): string[] =>
        l
          .split('|')
          .slice(1, -1)
          .map((c) => c.trim())
      const rows: string[][] = []
      for (const tl of tableLines) {
        if (/^\|[\s:|-]+\|$/.test(tl)) continue
        rows.push(cells(tl))
      }
      blocks.push({ kind: 'table', text: '', rows })
      continue
    }
    if (line.startsWith('## ')) blocks.push({ kind: 'h2', text: line.slice(3) })
    else if (line.startsWith('### ')) blocks.push({ kind: 'h3', text: line.slice(4) })
    else if (line.startsWith('**') && line.endsWith('**') && line.length > 4)
      blocks.push({ kind: 'bold', text: line.slice(2, -2) })
    else if (line.startsWith('- ')) blocks.push({ kind: 'listItem', text: line.slice(2) })
    else if (line.startsWith('---')) blocks.push({ kind: 'sep', text: '' })
    else if (line.trim()) blocks.push({ kind: 'text', text: line })
    i += 1
  }
  return blocks
})

const generating = ref(false)

async function generateNow(): Promise<void> {
  if (!current.value) return
  generating.value = true
  try {
    const run = await report.generate(current.value.id)
    ui.toast(
      run.status === 'success' ? t('report.genOk') : t('report.genFail'),
      run.status === 'success' ? 'success' : 'danger',
      run.error
    )
  } catch (error) {
    ui.toast(t('report.generate'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    generating.value = false
  }
}

const expandedRunId = ref<string | null>(null)

const repushing = ref<string | null>(null)

async function repush(run: ReportRun): Promise<void> {
  repushing.value = run.id
  try {
    const updated = await api.report.push(run.id)
    const idx = report.runs.findIndex((r) => r.id === run.id)
    if (idx >= 0) report.runs.splice(idx, 1, updated)
    const ok = updated.pushes.at(-1)?.ok ?? false
    ui.toast(ok ? t('report.pushOk') : t('report.pushFail'), ok ? 'success' : 'danger', updated.pushes.at(-1)?.message)
  } catch (error) {
    ui.toast(t('report.push'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    repushing.value = null
  }
}

function timeStr(iso: string): string {
  const d = new Date(iso)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/* ---------------- 编辑态 ---------------- */

const editing = ref(false)
const saving = ref(false)

function startEdit(): void {
  if (!current.value) return
  report.openInDraft(current.value)
  editing.value = true
}

function exitEdit(): void {
  editing.value = false
  report.closeDraft()
}

async function saveEdit(): Promise<void> {
  if (!report.draft) return
  saving.value = true
  try {
    const saved = await report.save()
    editing.value = false
    report.closeDraft()
    ui.toast(t('report.saved'), 'success')
    if (saved.id !== props.id) void router.replace(`/report/${saved.id}`)
  } catch (error) {
    ui.toast(t('report.save'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    saving.value = false
  }
}

/** 数据源清单（数据段编辑用） */
const dataSources = ref<DataSource[]>([])
const dsOptions = computed(() => [
  { label: t('report.pickDatasource'), value: '', disabled: !report.dirty && dataSources.value.length === 0 },
  ...dataSources.value.map((d) => ({ label: d.name, value: d.id }))
])

async function loadDataSources(): Promise<void> {
  try {
    dataSources.value = await api.datasource.list()
  } catch {
    dataSources.value = []
  }
}

const section = ref<ReportSection | null>(null)

function editSection(idx: number): void {
  if (!report.draft) return
  const s = report.draft.sections[idx]
  if (!s) return
  section.value = JSON.parse(JSON.stringify(s)) as ReportSection
  sectionIndex.value = idx
  void loadDataSources()
}

const sectionIndex = ref(-1)

function patchSection(patch: Partial<ReportSection>): void {
  if (!section.value) return
  Object.assign(section.value, patch)
}

function applySection(): void {
  if (!report.draft || !section.value || sectionIndex.value < 0) return
  report.draft.sections.splice(sectionIndex.value, 1, JSON.parse(JSON.stringify(section.value)))
  report.markDirty()
  section.value = null
}

/** 指标字段多选：点中即加入/移出 bind.value */
function toggleValueField(col: string): void {
  if (!section.value) return
  const current = section.value.bind.value ?? []
  const next = current.includes(col) ? current.filter((c) => c !== col) : [...current, col]
  patchSection({ bind: { ...section.value.bind, value: next } })
}

const aggOptions = computed(() => [
  { label: t('board.aggSum'), value: 'sum' },
  { label: t('board.aggAvg'), value: 'avg' },
  { label: t('board.aggMax'), value: 'max' },
  { label: t('board.aggMin'), value: 'min' },
  { label: t('board.aggCount'), value: 'count' },
  { label: t('board.aggNone'), value: 'none' }
])

/** 所选数据源的列名（维度/指标下拉选项）：预览 3 行够拿列名 */
const sectionColumns = ref<string[]>([])
const loadingColumns = ref(false)

watch(
  () => section.value?.query.dataSourceId,
  async (dsId) => {
    if (!section.value || !dsId) {
      sectionColumns.value = []
      return
    }
    loadingColumns.value = true
    try {
      const preview = await api.datasource.preview(dsId, 3)
      sectionColumns.value = preview.rows.length ? Object.keys(preview.rows[0] ?? {}) : []
    } catch {
      sectionColumns.value = []
    } finally {
      loadingColumns.value = false
    }
  }
)

const columnOptions = computed(() => sectionColumns.value.map((c) => ({ label: c, value: c })))

/* ---------------- 排期 ---------------- */

const scheduleOn = computed({
  get: () => Boolean(report.draft?.scheduleArmed),
  set: (v: boolean) => {
    if (report.draft) {
      report.draft.scheduleArmed = v
      report.markDirty()
    }
  }
})

function patchCron(expr: string): void {
  if (!report.draft) return
  report.draft.cronExpr = expr
  report.markDirty()
}

/* ---------------- 渠道 ---------------- */

const testingWebhook = ref(false)

async function testWebhook(): Promise<void> {
  const url = report.draft?.channels.webhookUrl?.trim()
  if (!url) return
  testingWebhook.value = true
  try {
    const result = await api.report.testWebhook(url)
    ui.toast(result.ok ? t('report.webhookOk') : t('report.webhookFail'), result.ok ? 'success' : 'danger', result.message)
  } catch (error) {
    ui.toast(t('report.testWebhook'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    testingWebhook.value = false
  }
}

/* ---------------- 路由联动 ---------------- */

onMounted(async () => {
  await report.refresh()
  if (props.id) {
    const found = report.reports.find((r) => r.id === props.id)
    if (found) {
      report.openInDraft(found)
      editing.value = new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('edit') === '1'
      if (!editing.value) report.closeDraft()
      void report.loadRuns(found.id)
    }
  }
})

watch(
  () => props.id,
  async (id) => {
    if (!id) {
      report.closeDraft()
      editing.value = false
      return
    }
    if (current.value?.id !== id) {
      await report.refresh()
      const found = report.reports.find((r) => r.id === id)
      if (found) {
        if (editing.value) report.openInDraft(found)
        void report.loadRuns(id)
      }
    }
  }
)

const narrationOptions = computed(() => [
  { label: t('report.narrationInsight'), value: 'insight' },
  { label: t('report.narrationTemplate'), value: 'template' }
])

function fmtBytes(n: number): string {
  return n > 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`
}
</script>

<template>
  <div class="flex h-full flex-col overflow-hidden">
    <ContextBar />

    <!-- 列表态 -->
    <div v-if="!props.id" class="flex min-h-0 flex-1 flex-col overflow-y-auto p-4">
      <div class="mb-3 flex items-center gap-2">
        <UiInput
          ref="nameInput"
          v-model="newName"
          class="max-w-64"
          :placeholder="t('report.namePlaceholder')"
          @keyup.enter="createReport"
        />
        <UiButton variant="primary" :loading="creating" @click="createReport">
          {{ t('report.create') }}
        </UiButton>
      </div>
      <UiLoading v-if="report.loading && !report.reports.length" class="mt-8" />
      <UiEmpty
        v-else-if="!report.reports.length"
        :title="t('report.empty')"
        :description="t('report.emptyHint')"
      />
      <div v-else class="grid grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-3">
        <div
          v-for="item in report.reports"
          :key="item.id"
          class="cursor-pointer panel-surface p-3 transition-colors hover:border-[var(--border-strong)]"
          @click="openReport(item.id)"
        >
          <div class="flex items-start justify-between gap-2">
            <div class="min-w-0">
              <div class="truncate text-sm font-semibold" style="color: var(--text-primary)">{{ item.name }}</div>
              <div class="mt-1 text-xs" style="color: var(--text-secondary)">
                {{ t('report.sectionCount', { n: item.sections.length }) }}
                <template v-if="item.scheduleArmed && item.cronExpr">
                  · {{ t('report.armedTag') }}
                </template>
              </div>
            </div>
            <UiIconButton
              icon="trash"
              size="sm"
              :title="t('report.delete')"
              @click.stop="removeTarget = { id: item.id, name: item.name }"
            />
          </div>
        </div>
      </div>
    </div>

    <!-- 详情态 -->
    <template v-else-if="!editing">
      <div class="flex flex-none items-center gap-2 border-b px-3 py-2">
        <UiIconButton icon="chevron-left" :title="t('report.back')" @click="router.push('/report')" />
        <div class="truncate text-sm font-semibold" style="color: var(--text-primary)">
          {{ current?.name ?? t('report.title') }}
        </div>
        <UiBadge v-if="current?.scheduleArmed" tone="success">{{ t('report.armedTag') }}</UiBadge>
        <div class="flex-1"></div>
        <UiButton size="sm" variant="primary" :loading="generating" :disabled="!current" @click="generateNow">
          {{ t('report.generate') }}
        </UiButton>
        <UiButton size="sm" :disabled="!current" @click="startEdit">{{ t('report.edit') }}</UiButton>
      </div>

      <div class="min-h-0 flex-1 overflow-y-auto p-4" style="background: var(--surface-sunken)">
        <UiLoading v-if="report.runsLoading && !report.runs.length" class="mt-8" />
        <UiEmpty
          v-else-if="!latestRun"
          :title="t('report.noRuns')"
          :description="t('report.noRunsHint')"
        />
        <template v-else>
          <!-- 最新报告（Markdown 结构化渲染） -->
          <div class="panel-surface p-4">
            <div class="mb-1 flex items-center gap-2">
              <UiBadge
                :tone="latestRun.narrationLevel === 'insight' ? 'success' : 'neutral'"
              >
                {{ latestRun.narrationLevel === 'insight' ? t('report.levelInsight') : t('report.levelTemplate') }}
              </UiBadge>
              <span class="text-xs" style="color: var(--text-secondary)">
                {{ timeStr(latestRun.startedAt) }} · {{ latestRun.trigger === 'cron' ? t('report.byCron') : t('report.byManual') }}
              </span>
            </div>
            <template v-for="(block, bi) in mdBlocks" :key="bi">
              <h2 v-if="block.kind === 'h2'" class="mb-2 mt-3 text-base font-bold" style="color: var(--text-primary)">
                {{ block.text }}
              </h2>
              <h3 v-else-if="block.kind === 'h3'" class="mb-2 mt-3 text-sm font-semibold" style="color: var(--text-primary)">
                {{ block.text }}
              </h3>
              <div
                v-else-if="block.kind === 'bold'"
                class="mb-2 mt-1 text-[13px] font-semibold"
                style="color: var(--text-primary)"
              >
                {{ block.text }}
              </div>
              <div v-else-if="block.kind === 'listItem'" class="mb-1 pl-4 text-[13px] leading-relaxed" style="color: var(--text-secondary)">
                · {{ block.text }}
              </div>
              <hr v-else-if="block.kind === 'sep'" class="my-3 border-0 border-t" style="border-color: var(--border-default)" />
              <table v-else-if="block.kind === 'table' && block.rows?.length" class="mb-3 mt-1 w-full text-[12px]">
                <thead>
                  <tr>
                    <th
                      v-for="(cell, ci) in block.rows[0]"
                      :key="ci"
                      class="border-b px-2 py-1 text-left font-semibold"
                      style="color: var(--text-secondary); border-color: var(--border-default)"
                    >
                      {{ cell }}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="(row, ri) in block.rows.slice(1)" :key="ri">
                    <td
                      v-for="(cell, ci) in row"
                      :key="ci"
                      class="border-b px-2 py-1"
                      style="color: var(--text-primary); border-color: var(--border-default)"
                    >
                      {{ cell }}
                    </td>
                  </tr>
                </tbody>
              </table>
              <p v-else-if="block.kind === 'text'" class="m-0 mb-1 text-[13px]" style="color: var(--text-secondary)">
                {{ block.text }}
              </p>
            </template>
            <div class="mt-3 flex items-center gap-2">
              <UiButton
                size="sm"
                :loading="repushing === latestRun.id"
                @click="repush(latestRun)"
              >
                {{ t('report.repush') }}
              </UiButton>
              <span v-if="latestRun.pushes.length" class="text-xs" style="color: var(--text-secondary)">
                <template v-for="(p, pi) in latestRun.pushes" :key="pi">
                  <span :style="{ color: p.ok ? 'var(--state-success)' : 'var(--state-danger)' }">
                    {{ p.channel }}: {{ p.message }}
                  </span>
                  <span v-if="pi < latestRun.pushes.length - 1"> · </span>
                </template>
              </span>
            </div>
          </div>

          <!-- 历史运行 -->
          <div v-if="report.runs.length > 1" class="mt-4">
            <div class="mb-2 text-xs font-semibold" style="color: var(--text-secondary)">{{ t('report.history') }}</div>
            <div
              v-for="run in report.runs.slice(1)"
              :key="run.id"
              class="panel-surface mb-2 cursor-pointer p-3"
              @click="expandedRunId = expandedRunId === run.id ? null : run.id"
            >
              <div class="flex items-center gap-2">
                <span :style="{ color: run.status === 'success' ? 'var(--state-success)' : 'var(--state-danger)' }">●</span>
                <span class="text-xs" style="color: var(--text-primary)">{{ timeStr(run.startedAt) }}</span>
                <UiBadge
                  :tone="run.narrationLevel === 'insight' ? 'success' : 'neutral'"
                >
                  {{ run.narrationLevel === 'insight' ? t('report.levelInsight') : t('report.levelTemplate') }}
                </UiBadge>
                <span class="text-xs" style="color: var(--text-secondary)">
                  {{ run.trigger === 'cron' ? t('report.byCron') : t('report.byManual') }}
                </span>
                <span v-if="run.error" class="truncate text-xs" style="color: var(--state-danger)">{{ run.error }}</span>
                <div class="flex-1"></div>
                <UiIconButton
                  icon="send"
                  size="sm"
                  :title="t('report.repush')"
                  :disabled="repushing === run.id"
                  @click.stop="repush(run)"
                />
              </div>
              <div v-if="expandedRunId === run.id" class="mt-2 border-t pt-2" style="border-color: var(--border-default)">
                <pre class="m-0 max-h-64 overflow-auto whitespace-pre-wrap text-[12px]" style="color: var(--text-secondary)">{{ run.markdown }}</pre>
              </div>
            </div>
          </div>
        </template>
      </div>
    </template>

    <!-- 编辑态 -->
    <template v-else>
      <div class="flex flex-none items-center gap-2 border-b px-3 py-2">
        <UiIconButton icon="chevron-left" :title="t('report.back')" @click="exitEdit" />
        <div class="text-sm font-semibold" style="color: var(--text-primary)">{{ t('report.edit') }}</div>
        <span v-if="report.dirty" class="text-xs" style="color: var(--state-warning)">● {{ t('report.unsavedTip') }}</span>
        <div class="flex-1"></div>
        <UiButton variant="primary" size="sm" :loading="saving" :disabled="!report.dirty" @click="saveEdit">
          {{ t('common.save') }}
        </UiButton>
      </div>

      <div v-if="report.draft" class="min-h-0 flex-1 overflow-y-auto p-4" style="background: var(--surface-sunken)">
        <div class="mx-auto flex max-w-3xl flex-col gap-4">
          <!-- 基本信息 -->
          <div class="panel-surface p-4">
            <div class="flex flex-col gap-3">
              <UiField :label="t('report.nameLabel')">
                <UiInput
                  :model-value="report.draft.name"
                  block
                  @update:model-value="(v: string) => { report.draft!.name = v; report.markDirty() }"
                />
              </UiField>
              <UiField :label="t('report.narration')">
                <UiSelect
                  :model-value="report.draft.narration"
                  :options="narrationOptions"
                  block
                  @update:model-value="(v: string | number) => { report.draft!.narration = v as 'insight' | 'template'; report.markDirty() }"
                />
              </UiField>
              <UiField v-if="report.draft.narration === 'insight'" :label="t('report.promptHint')" :hint="t('report.promptHintHint')">
                <UiInput
                  :model-value="report.draft.promptHint ?? ''"
                  block
                  :placeholder="t('report.promptHintPlaceholder')"
                  @update:model-value="(v: string) => { report.draft!.promptHint = v; report.markDirty() }"
                />
              </UiField>
            </div>
          </div>

          <!-- 数据段 -->
          <div class="panel-surface p-4">
            <div class="mb-3 flex items-center gap-2">
              <div class="text-sm font-semibold" style="color: var(--text-primary)">{{ t('report.sections') }}</div>
              <span class="text-xs" style="color: var(--text-secondary)">{{ report.draft.sections.length }}/10</span>
              <div class="flex-1"></div>
              <UiButton size="sm" variant="secondary" :disabled="report.draft.sections.length >= 10" @click="report.addSection()">
                + {{ t('report.addSection') }}
              </UiButton>
            </div>
            <div
              v-for="(s, si) in report.draft.sections"
              :key="si"
              class="mb-2 flex items-center gap-2 rounded-lg border p-2"
              style="border-color: var(--border-default)"
            >
              <span class="text-xs font-semibold" style="color: var(--text-secondary)">{{ si + 1 }}</span>
              <span class="min-w-0 flex-1 truncate text-[13px]" style="color: var(--text-primary)">{{ s.title }}</span>
              <UiIconButton icon="pencil" size="sm" :title="t('report.editSection')" @click="editSection(si)" />
              <UiIconButton icon="trash" size="sm" :title="t('report.removeSection')" @click="report.removeSection(si)" />
            </div>
          </div>

          <!-- 推送渠道 -->
          <div class="panel-surface p-4">
            <div class="mb-3 text-sm font-semibold" style="color: var(--text-primary)">{{ t('report.channels') }}</div>
            <UiField :label="t('report.webhookUrl')" :hint="t('report.webhookHint')">
              <div class="flex items-center gap-2">
                <UiInput
                  :model-value="report.draft.channels.webhookUrl ?? ''"
                  block
                  placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/…"
                  @update:model-value="(v: string) => { if (!report.draft!.channels.webhookUrl && !v) return; report.draft!.channels.webhookUrl = v; report.markDirty() }"
                />
                <UiButton
                  size="sm"
                  :loading="testingWebhook"
                  :disabled="!report.draft.channels.webhookUrl?.trim()"
                  @click="testWebhook"
                >
                  {{ t('report.testWebhook') }}
                </UiButton>
              </div>
            </UiField>
          </div>

          <!-- 定时排期 -->
          <div class="panel-surface p-4">
            <div class="mb-3 flex items-center gap-2">
              <div class="text-sm font-semibold" style="color: var(--text-primary)">{{ t('report.schedule') }}</div>
              <UiToggle v-model="scheduleOn" :label="t('report.armed')" show-label />
            </div>
            <UiCronBuilder
              v-if="scheduleOn"
              :model-value="report.draft.cronExpr ?? '0 9 * * *'"
              @update:model-value="patchCron"
            />
            <div v-else class="text-xs" style="color: var(--text-secondary)">{{ t('report.scheduleOffHint') }}</div>
          </div>
        </div>
      </div>
    </template>

    <!-- 数据段编辑弹窗 -->
    <UiDialog
      :open="Boolean(section)"
      :title="t('report.editSection')"
      :width="560"
      @close="section = null"
    >
      <div v-if="section" class="flex flex-col gap-3">
        <UiField :label="t('report.sectionTitle')">
          <UiInput
            :model-value="section.title"
            block
            @update:model-value="(v: string) => patchSection({ title: v })"
          />
        </UiField>
        <UiField :label="t('report.pickDatasource')" :hint="loadingColumns ? t('report.loadingColumns') : ''">
          <UiSelect
            :model-value="section.query.dataSourceId ?? ''"
            :options="dsOptions"
            block
            @update:model-value="(v: string | number) => patchSection({ query: { ...section!.query, kind: 'datasource', dataSourceId: String(v) } })"
          />
        </UiField>
        <template v-if="columnOptions.length">
          <div class="grid grid-cols-2 gap-3">
            <UiField :label="t('report.dimField')">
              <UiSelect
                :model-value="section.bind.category ?? ''"
                :options="[{ label: t('common.none'), value: '' }, ...columnOptions]"
                block
                @update:model-value="(v: string | number) => patchSection({ bind: { ...section!.bind, category: String(v) || undefined } })"
              />
            </UiField>
            <UiField :label="t('report.aggWay')">
              <UiSelect
                :model-value="section.bind.agg ?? 'sum'"
                :options="aggOptions"
                block
                @update:model-value="(v: string | number) => patchSection({ bind: { ...section!.bind, agg: v as ReportSection['bind']['agg'] } })"
              />
            </UiField>
          </div>
          <UiField :label="t('report.valueFields')" :hint="t('report.valueFieldsHint')">
            <div class="flex flex-wrap gap-1">
              <span
                v-for="col in columnOptions"
                :key="col.value"
                class="cursor-pointer rounded-full border px-2 py-0.5 text-[12px]"
                :style="
                  section.bind.value?.includes(col.value)
                    ? 'background: var(--surface-inverse); color: var(--text-inverse); border-color: var(--surface-inverse)'
                    : 'color: var(--text-secondary); border-color: var(--border-default)'
                "
                @click="toggleValueField(col.value)"
              >
                {{ col.label }}
              </span>
            </div>
          </UiField>
          <UiField :label="t('report.topN')">
            <UiInput
              :model-value="String(section.bind.topN ?? 0)"
              block
              type="number"
              @update:model-value="(v: string) => patchSection({ bind: { ...section!.bind, topN: Number(v) || 0 } })"
            />
          </UiField>
        </template>
        <div class="flex justify-end gap-2">
          <UiButton @click="section = null">{{ t('common.cancel') }}</UiButton>
          <UiButton variant="primary" :disabled="!section.query.dataSourceId" @click="applySection">
            {{ t('common.save') }}
          </UiButton>
        </div>
      </div>
    </UiDialog>

    <ConfirmDialog
      :open="Boolean(removeTarget)"
      :title="t('report.delete')"
      :description="t('report.deleteConfirm', { name: removeTarget?.name ?? '' })"
      :danger="true"
      @confirm="confirmRemove"
      @cancel="removeTarget = null"
    />
  </div>
</template>
