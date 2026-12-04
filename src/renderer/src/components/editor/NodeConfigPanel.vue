<script setup lang="ts">
/**
 * 节点配置：按 shared/node-spec 的字段声明自动渲染表单 ——
 * 新增节点类型只需在 node-spec 里加字段，面板无需改动。
 */
import { selectorFallbackChain, type SelectorCandidate } from '@shared/browser'
import type { WorkflowNode } from '@shared/types'
import { getNodeSpec, isCustomNodeType, type CustomNodeDef, type NodeFieldSpec } from '@shared/node-spec'
import { useCustomNodesStore } from '@/stores/customNodes'
import ExprRefPreview from '@/components/editor/ExprRefPreview.vue'
import MonacoEditor from '@/components/common/MonacoEditor.vue'
import UiField from '@/ui/UiField.vue'
import UiInput from '@/ui/UiInput.vue'
import UiSelect from '@/ui/UiSelect.vue'
import UiToggle from '@/ui/UiToggle.vue'
import UiButton from '@/ui/UiButton.vue'
import UiDialog from '@/ui/UiDialog.vue'
import UiBadge from '@/ui/UiBadge.vue'
import UiEmpty from '@/ui/UiEmpty.vue'
import UiMeter from '@/ui/UiMeter.vue'
import UiMono from '@/ui/UiMono.vue'
import UiIcon from '@/ui/UiIcon.vue'
import { useI18n } from 'vue-i18n'
import { api } from '@/lib/api'

const { t } = useI18n()

const props = defineProps<{
  node: WorkflowNode | null
  candidates: SelectorCandidate[]
  /** 是否已连接内嵌浏览器（决定「重新拾取」是否可用） */
  canPick: boolean
  /** 编排上下文（?project=&node= 进入时才有）：字段值里 {{run.x}} 引用的预览数据源 */
  exprProjectId?: string
  exprNodeKey?: string
  /** 所属工作流：无编排上下文时反查归属项目，独立编辑器也能预览 */
  exprWorkflowId?: string
  /** flow.loop：循环体里的步骤数（body 存在 config 里，字段区渲染不出来，得单独开一块） */
  loopBodyCount?: number
}>()

const emit = defineEmits<{
  change: []
  remove: [id: string]
  repick: []
  /** 修复建议（R2）：失效选择器按相似元素重新生成候选 */
  fix: []
  /** 单步调试（M4 P1）：只执行到当前节点（含上游） */
  debug: []
  /** 打开循环体子图编排（仅 flow.loop） */
  editLoop: []
}>()

const spec = computed(() => (props.node ? getNodeSpec(props.node.type) : undefined))
const fields = computed<NodeFieldSpec[]>(() => spec.value?.fields ?? [])

/* ---------------- 自定义节点：脚本体（定义级）就地查看 / 编辑 ---------------- */

const ui = inject<{ toast: (title: string, tone?: string, detail?: string) => void } | null>('ui-store', null)
const customNodes = useCustomNodesStore()

/** 节点类型对应的自定义节点定义；非 custom.* 类型为 null（面板不渲染脚本体区） */
const customDef = computed<CustomNodeDef | null>(() => {
  if (!props.node || !isCustomNodeType(props.node.type)) return null
  const id = props.node.type.slice('custom.'.length)
  return customNodes.defs.find((def) => def.id === id) ?? null
})

/** 编辑缓冲：选中节点时从定义加载，显式保存后才写回定义 */
const customScript = ref('')
const customScriptDirty = ref(false)
const savingCustomScript = ref(false)

watch(customDef, (def) => {
  customScript.value = def?.script ?? ''
  customScriptDirty.value = false
}, { immediate: true })

// 定义列表可能尚未加载（直接刷新进编辑器的场景）：选中 custom 节点时补拉一次
watch(
  () => props.node?.type,
  (type) => {
    if (type && isCustomNodeType(type) && !customNodes.loaded) {
      void customNodes.ensureLoaded().catch(() => {})
    }
  },
  { immediate: true }
)

async function saveCustomScript(): Promise<void> {
  const def = customDef.value
  if (!def || !customScriptDirty.value || savingCustomScript.value) return
  savingCustomScript.value = true
  try {
    // 脚本属于节点定义（所有同类节点实例共享），保存即同步注册表与 palette
    await customNodes.save({ ...def, script: customScript.value })
    customScriptDirty.value = false
    ui?.toast(t('editor.config.customScriptSaved'), 'success')
  } catch (error) {
    ui?.toast(
      t('editor.config.customScriptSaveFailed'),
      'danger',
      error instanceof Error ? error.message : String(error)
    )
  } finally {
    savingCustomScript.value = false
  }
}

/* ---------------- 脚本体：整段逻辑开独立 Monaco 界面 ---------------- */

/**
 * 面板里的 textarea 只够改两行，整段脚本交给 Monaco（对话框叠在编辑器上）。
 * 应用只写回编辑缓冲并置脏，落库仍走「保存脚本」（与 CustomNodeManagerDialog 同模式）。
 */
const scriptStudioOpen = ref(false)
const scriptDraft = ref('')

function openScriptStudio(): void {
  scriptDraft.value = customScript.value
  scriptStudioOpen.value = true
}

function applyScriptDraft(): void {
  customScript.value = scriptDraft.value
  customScriptDirty.value = true
  scriptStudioOpen.value = false
}

function cancelScriptStudio(): void {
  scriptStudioOpen.value = false
}

/** 标题带上节点名：同时开着多个节点时知道自己改的是哪个 */
const scriptStudioTitle = computed(() =>
  customDef.value?.name
    ? `${t('customNode.scriptEditorTitle')} · ${customDef.value.name}`
    : t('customNode.scriptEditorTitle')
)

/** datasource 字段类型的下拉选项：来自数据源管理页的已存数据源 */
const dataSourceOptions = ref<Array<{ value: string; label: string }>>([])

onMounted(async () => {
  if (!fields.value.some((field) => field.kind === 'datasource')) return
  try {
    const items = await api.datasource.list()
    dataSourceOptions.value = items.map((item) => ({
      value: item.id,
      label: `${item.name}（${item.type}）`
    }))
  } catch {
    dataSourceOptions.value = []
  }
})

function valueOf(field: NodeFieldSpec): unknown {
  return props.node?.config?.[field.key]
}

function setValue(field: NodeFieldSpec, value: unknown): void {
  if (!props.node) return
  props.node.config[field.key] = value
  emit('change')
}

function asString(field: NodeFieldSpec): string {
  const value = valueOf(field)
  return value === undefined || value === null ? '' : String(value)
}

function asNumber(field: NodeFieldSpec): number {
  const value = Number(valueOf(field))
  return Number.isFinite(value) ? value : 0
}

function asBoolean(field: NodeFieldSpec): boolean {
  return valueOf(field) === true
}

/** 本地文件字段的「浏览」：走主进程系统对话框，渲染层拿不到 fs */
async function browseFile(field: NodeFieldSpec): Promise<void> {
  try {
    const picked = await api.app.pickFile({
      title: t('editor.config.pickFileTitle'),
      filters: [{ name: t('datasource.pick.allFiles'), extensions: ['*'] }]
    })
    if (picked) setValue(field, picked)
  } catch {
    // 用户取消或对话框失败：保持原值
  }
}

function applyCandidate(candidate: SelectorCandidate): void {
  if (!props.node) return
  props.node.config.selector = candidate.selector
  /**
   * 换主选择器后重算降级链：原来的主选择器降为备选，
   * 其余候选按分数续接，避免链里残留已失效的老选择器
   */
  const rest = props.candidates.filter((item) => item.selector !== candidate.selector)
  props.node.config.selectorFallbacks = selectorFallbackChain(rest, candidate.selector)
  emit('change')
}

/** 该候选是否已作为备用项写入节点配置（运行期降级时依次尝试） */
function isFallback(candidate: SelectorCandidate): boolean {
  const list = props.node?.config?.selectorFallbacks
  return Array.isArray(list) && list.includes(candidate.selector)
}

function toneOf(score: number): 'success' | 'warning' | 'danger' {
  if (score >= 0.8) return 'success'
  if (score >= 0.5) return 'warning'
  return 'danger'
}

/* ---------------- 高级设置：节点级重试与超时（引擎 runner 直接消费这些字段） ---------------- */

const advancedOpen = ref(false)

// 切换选中节点时收起，避免上一个节点的展开状态串扰
watch(
  () => props.node?.id,
  () => {
    advancedOpen.value = false
  }
)

function formatMs(ms: number): string {
  return ms >= 1000 ? `${Math.round(ms / 100) / 10}s` : `${ms}ms`
}

/** 摘要徽标：一眼看到该节点已配置的策略 */
const advancedSummary = computed(() => {
  const parts: string[] = []
  if (props.node?.retry?.count) parts.push(t('editor.config.summaryRetry', { count: props.node.retry.count }))
  if (props.node?.timeoutMs) parts.push(t('editor.config.summaryTimeout', { time: formatMs(props.node.timeoutMs) }))
  return parts.join(' · ')
})

function setTimeoutMs(raw: string | number): void {
  if (!props.node) return
  const value = Math.floor(Number(raw))
  if (Number.isFinite(value) && value > 0) props.node.timeoutMs = value
  else delete props.node.timeoutMs
  emit('change')
}

function setRetryCount(raw: string | number): void {
  if (!props.node) return
  const value = Math.max(0, Math.floor(Number(raw)) || 0)
  if (value > 0) {
    props.node.retry = { count: value, intervalMs: props.node.retry?.intervalMs ?? 0 }
  } else {
    delete props.node.retry
  }
  emit('change')
}

function setRetryIntervalMs(raw: string | number): void {
  if (!props.node?.retry) return
  const value = Math.max(0, Math.floor(Number(raw)) || 0)
  props.node.retry = { ...props.node.retry, intervalMs: value }
  emit('change')
}

function resetAdvanced(): void {
  if (!props.node) return
  delete props.node.retry
  delete props.node.timeoutMs
  emit('change')
}
</script>

<template>
  <div v-if="node && spec" class="flex h-full min-h-0 flex-col scroll-area">
    <header class="flex flex-none items-center gap-[8px] border-b border-hairline p-[var(--pad-panel-sm)]">
      <UiIcon :name="spec.icon" class="text-[15px] text-2" />
      <div class="flex min-w-0 flex-1 flex-col">
        <span class="text-[12px] font-500 text-1">{{ node.name }}</span>
        <span class="font-[var(--font-mono)] text-[11px] text-3">{{ node.type }}</span>
      </div>
      <UiButton
        variant="secondary"
        size="sm"
        icon="play"
        :title="t('editor.config.debugTitle')"
        @click="emit('debug')"
      >
        {{ t('editor.config.runTo') }}
      </UiButton>
      <UiButton variant="danger" size="sm" icon="trash" @click="emit('remove', node.id)">
        {{ t('editor.config.deleteNode') }}
      </UiButton>
    </header>

    <div class="flex flex-col gap-[var(--pad-row)] px-[var(--pad-panel-sm)] pb-[24px] pt-[var(--pad-panel-md)]">
      <!-- 自定义节点：脚本体属于节点定义（所有同类实例共享、params 之外的计算逻辑都在这），就地展示并允许修改 -->
      <UiField
        v-if="customDef"
        :label="t('editor.config.customScriptLabel')"
        :hint="t('editor.config.customScriptHint')"
      >
        <!-- 整段脚本写起来还是整屏 Monaco 舒服；textarea 留给小改 -->
        <template #action>
          <UiButton
            variant="bare"
            size="sm"
            icon="expand"
            class="inline-flex shrink-0 items-center gap-[4px] whitespace-nowrap text-[11px] font-500 text-[var(--text-secondary)] transition-colors duration-[var(--t-fast)] hover:text-[var(--text-primary)]"
            @click="openScriptStudio"
          >
            {{ t('editor.config.customScriptOpen') }}
          </UiButton>
        </template>
        <UiInput
          :model-value="customScript"
          multiline
          mono
          block
          :rows="14"
          @update:model-value="
            customScript = $event;
            customScriptDirty = true
          "
        />
        <div class="mt-[8px] flex items-center gap-[8px]">
          <UiButton size="sm" :disabled="!customScriptDirty || savingCustomScript" @click="saveCustomScript">
            <span class="text-[11px] mx-[8px]">{{ savingCustomScript ? t('editor.config.customScriptSaving') : t('editor.config.customScriptSave') }}</span>
          </UiButton>
          <span class="text-[11px] leading-[1.5] text-3">{{ t('editor.config.customScriptScope') }}</span>
        </div>
      </UiField>

      <template v-for="field in fields" :key="field.key">
        <!-- 选择器：附候选列表与置信度 -->
        <UiField v-if="field.kind === 'selector'" :label="field.label" :hint="field.hint">
          <div class="flex items-center gap-[var(--pad-chip)]">
            <UiInput
              :model-value="asString(field)"
              mono
              block
              :placeholder="t('editor.config.selectorPlaceholder')"
              @update:model-value="setValue(field, $event)"
            />
            <UiButton
              variant="secondary"
              size="sm"
              :disabled="!canPick"
              @click="emit('repick')"
            >
              <div class="flex items-center gap-[2px] mx-[4px]">
                <UiIcon name="bullseye" />
                <span class="text-[11px]">{{ t('editor.config.pick') }}</span>
              </div>
            </UiButton>
            <UiButton
              variant="secondary"
              size="sm"
              :disabled="!canPick"
              @click="emit('fix')"
            >
              <div class="flex items-center gap-[2px] mx-[4px]">
                <UiIcon name="search-plus" />
                <span class="text-[11px]">{{ t('editor.config.fix') }}</span>
              </div>
            </UiButton>
          </div>
          <UiMono v-if="asString(field)" :text="asString(field)" copyable class="mt-[5px] block" />
        </UiField>

        <UiField v-else-if="field.kind === 'select'" :label="field.label" :hint="field.hint">
          <UiSelect
            block
            :model-value="asString(field)"
            :options="field.options ?? []"
            @update:model-value="setValue(field, $event)"
          />
        </UiField>

        <!-- 数据源选择：选项动态来自 datasource:list -->
        <UiField v-else-if="field.kind === 'datasource'" :label="field.label" :hint="field.hint">
          <UiSelect
            block
            :model-value="asString(field)"
            :options="dataSourceOptions"
            :placeholder="t('editor.config.selectDatasource')"
            @update:model-value="setValue(field, $event)"
          />
          <p v-if="!dataSourceOptions.length" class="m-0 mt-[4px] text-[11px] leading-[1.5] text-3">
            {{ t('editor.config.dsEmpty') }}
          </p>
        </UiField>

        <!-- 本地文件：路径 + 系统文件对话框 -->
        <UiField v-else-if="field.kind === 'file'" :label="field.label" :hint="field.hint">
          <div class="flex items-center gap-[var(--pad-chip)]">
            <UiInput
              :model-value="asString(field)"
              mono
              block
              placeholder="C:\path\to\file.xlsx"
              @update:model-value="setValue(field, $event)"
            />
            <UiButton variant="secondary" size="md" icon="folder" @click="browseFile(field)">
              {{ t('editor.config.browse') }}
            </UiButton>
          </div>
          <UiMono v-if="asString(field)" :text="asString(field)" copyable class="mt-[5px] block" />
        </UiField>

        <UiField v-else-if="field.kind === 'boolean'" :label="field.label" :hint="field.hint">
          <UiToggle :model-value="asBoolean(field)" @update:model-value="setValue(field, $event)" />
        </UiField>

        <UiField v-else-if="field.kind === 'number'" :label="field.label" :hint="field.hint">
          <UiInput
            type="number"
            block
            :model-value="asNumber(field)"
            @update:model-value="setValue(field, $event === '' ? 0 : Number($event))"
          />
        </UiField>

        <UiField
          v-else-if="field.kind === 'textarea' || field.kind === 'code' || field.kind === 'json'"
          :label="field.label"
          :hint="field.hint"
        >
          <UiInput
            multiline
            mono
            :rows="field.kind === 'code' ? 12 : 4"
            block
            :model-value="asString(field)"
            @update:model-value="setValue(field, $event)"
          />
          <!-- 值里的 {{run.x}} 引用：下方小字显示实际数据，可复制 -->
          <ExprRefPreview
            :value="asString(field)"
            :workflow-id="exprWorkflowId"
            :project-id="exprProjectId"
            :node-key="exprNodeKey"
          />
        </UiField>

        <UiField v-else :label="field.label" :hint="field.hint">
          <UiInput
            block
            :model-value="asString(field)"
            :placeholder="field.placeholder"
            @update:model-value="setValue(field, $event)"
          />
          <!-- 同上：URL / 填充值等文本字段的引用预览 -->
          <ExprRefPreview
            :value="asString(field)"
            :workflow-id="exprWorkflowId"
            :project-id="exprProjectId"
            :node-key="exprNodeKey"
          />
        </UiField>
      </template>

      <!-- 循环体：flow.loop 的步骤存在 config.body 里，字段列表只能表达「循环什么」，
           表达不了「循环里做什么」，必须给一条进子图的通道 -->
      <section v-if="node.type === 'flow.loop'" class="loop-body">
        <div class="loop-body-head">
          <span class="loop-body-title">{{ t('editor.page.loop.bodyTitle') }}</span>
          <span class="loop-body-count">
            {{ t('editor.page.loop.stepCount', { count: loopBodyCount ?? 0 }) }}
          </span>
        </div>
        <p class="loop-body-desc">{{ t('editor.page.loop.bodyDesc') }}</p>
        <UiButton variant="secondary" size="sm" block icon="list" @click="emit('editLoop')">
          {{ t('editor.page.loop.edit') }}
        </UiButton>
      </section>

      <!-- 选择器候选 -->
      <section v-if="candidates.length" class="flex flex-col gap-[4px]">
        <h4 class="mb-[var(--pad-chip)] text-[11px] font-500 text-3">{{ t('editor.config.candidatesTitle') }}</h4>
        <UiButton
          v-for="(candidate, index) in candidates"
          :key="candidate.selector"
          variant="bare"
          class="flex cursor-pointer items-center gap-[8px] border rounded-[var(--r-btn)] bg-surface px-[8px] py-[var(--pad-chip)] text-left transition-colors duration-[var(--t-fast)] [border-color:var(--border-subtle)] hover:border-[var(--text-tertiary)]"
          :class="candidate.selector === node.config.selector && '!border-[var(--border-strong)] bg-subtle'"
          @click="applyCandidate(candidate)"
        >
          <span class="w-[14px] flex-none font-[var(--font-mono)] text-[11px] text-3">{{ index + 1 }}</span>
          <span class="flex min-w-0 flex-1 flex-col gap-[4px]">
            <span class="overflow-hidden text-ellipsis whitespace-nowrap font-[var(--font-mono)] text-[11px] text-2">{{ candidate.selector }}</span>
            <UiMeter :value="candidate.score * 100" :max="100" :height="2" :tone="toneOf(candidate.score)" />
          </span>
          <!-- AI 兜底候选的来源徽标：strategy === 'ai' 即模型生成（规则式候选无此徽标） -->
          <UiBadge v-if="candidate.strategy === 'ai'" size="sm" tone="running" icon="sparkles">
            {{ t('editor.config.aiSource') }}
          </UiBadge>
          <!-- 备用徽标：该候选已进入运行期降级链（主选择器失效时按分数依次尝试） -->
          <UiBadge v-if="isFallback(candidate)" size="sm" tone="neutral">
            {{ t('editor.config.fallbackBadge') }}
          </UiBadge>
          <UiBadge size="sm" :tone="candidate.unique ? 'success' : 'warning'">
            {{ candidate.unique ? t('editor.config.unique') : t('editor.config.notUnique') }}
          </UiBadge>
          <span class="flex-none font-[var(--font-mono)] text-[11px] text-3">{{ (candidate.score * 100).toFixed(0) }}%</span>
        </UiButton>
        <p class="m-0 mt-[4px] text-[11px] leading-[1.6] text-3">
          {{ t('editor.config.strategyNote') }}
        </p>
      </section>

      <section class="border-t pt-[4px] [border-top-color:var(--border-subtle)]">
        <UiButton
          variant="bare"
          class="flex w-full cursor-pointer items-center gap-[var(--pad-chip)] px-0 py-[2px] text-[11px] font-600 text-2 hover:text-[var(--text-primary)]"
          @click="advancedOpen = !advancedOpen"
        >
          <span class="inline-block text-[11px] text-3 transition-transform duration-150" :class="advancedOpen && 'rotate-90'">▸</span>
          {{ t('editor.config.advancedTitle') }}
          <UiBadge v-if="advancedSummary" size="sm" tone="neutral">{{ advancedSummary }}</UiBadge>
        </UiButton>
        <div v-if="advancedOpen" class="flex flex-col gap-[var(--pad-panel-sm)] px-0 pb-[4px] pt-[8px]">
          <UiField :label="t('editor.config.timeoutLabel')" :hint="t('editor.config.timeoutHint')">
            <UiInput
              type="number"
              block
              :model-value="node.timeoutMs ?? 0"
              @update:model-value="setTimeoutMs($event)"
            />
          </UiField>
          <div class="grid grid-cols-2 gap-[var(--pad-panel-md)]">
            <UiField :label="t('editor.config.retryCountLabel')" :hint="t('editor.config.retryCountHint')">
              <UiInput
                type="number"
                block
                :model-value="node.retry?.count ?? 0"
                @update:model-value="setRetryCount($event)"
              />
            </UiField>
            <UiField :label="t('editor.config.retryIntervalLabel')" :hint="t('editor.config.retryIntervalHint')">
              <UiInput
                type="number"
                block
                :disabled="!node.retry"
                :model-value="node.retry?.intervalMs ?? 0"
                @update:model-value="setRetryIntervalMs($event)"
              />
            </UiField>
          </div>
          <div class="flex items-start justify-between gap-[var(--pad-panel-md)]">
            <p class="m-0 mt-[4px] flex-1 text-[11px] leading-[1.6] text-3">
              {{ t('editor.config.engineNote') }}
            </p>
            <UiButton variant="ghost" size="sm" @click="resetAdvanced()">{{ t('editor.config.resetDefaults') }}</UiButton>
          </div>
        </div>
      </section>
    </div>

    <!-- 脚本体独立编辑界面：叠在编辑器之上，应用后回填面板缓冲，落库仍走「保存脚本」 -->
    <UiDialog
      :open="scriptStudioOpen"
      :title="scriptStudioTitle"
      :description="t('editor.config.customScriptHint')"
      :width="1060"
      @close="cancelScriptStudio"
    >
      <div
        class="h-[min(72vh,660px)] min-h-0 overflow-hidden rounded-[var(--r-card)] border border-hairline"
        @keydown.ctrl.s.prevent="applyScriptDraft"
        @keydown.meta.s.prevent="applyScriptDraft"
      >
        <MonacoEditor v-model="scriptDraft" language="javascript" syntax="color" :minimap="false" />
      </div>
      <template #footer>
        <div class="flex items-center justify-end gap-[8px]">
          <span class="mr-auto text-[11px] text-3">{{ t('customNode.scriptShortcut') }}</span>
          <UiButton variant="bare" size="md" @click="cancelScriptStudio">{{ t('common.cancel') }}</UiButton>
          <UiButton variant="primary" size="md" @click="applyScriptDraft">
            {{ t('customNode.scriptApply') }}
          </UiButton>
        </div>
      </template>
    </UiDialog>
  </div>

  <UiEmpty
    v-else
    icon="eye-dropper"
    :title="t('editor.config.noneSelectedTitle')"
    :description="t('editor.config.noneSelectedDesc')"
  />
</template>

<style scoped>
/* 循环体区块：与字段区同宽同节奏，视觉上像「一个多出来的字段」而不是外挂面板 */
.loop-body {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 9px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--r-card);
  background: var(--surface-sunken);
}

.loop-body-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.loop-body-title {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-primary);
}

.loop-body-count {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-tertiary);
}

.loop-body-desc {
  margin: 0;
  font-size: 11px;
  line-height: 1.6;
  color: var(--text-tertiary);
}
</style>
