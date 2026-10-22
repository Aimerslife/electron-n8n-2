<script setup lang="ts">
/**
 * 节点配置：按 shared/node-spec 的字段声明自动渲染表单 ——
 * 新增节点类型只需在 node-spec 里加字段，面板无需改动。
 */
import type { SelectorCandidate } from '@shared/browser'
import type { WorkflowNode } from '@shared/types'
import { getNodeSpec, type NodeFieldSpec } from '@shared/node-spec'
import ExprRefPreview from '@/components/editor/ExprRefPreview.vue'
import UiField from '@/ui/UiField.vue'
import UiInput from '@/ui/UiInput.vue'
import UiSelect from '@/ui/UiSelect.vue'
import UiToggle from '@/ui/UiToggle.vue'
import UiButton from '@/ui/UiButton.vue'
import UiBadge from '@/ui/UiBadge.vue'
import UiEmpty from '@/ui/UiEmpty.vue'
import UiMeter from '@/ui/UiMeter.vue'
import UiMono from '@/ui/UiMono.vue'
import { useI18n } from 'vue-i18n'
import { api } from '@/lib/api'

const { t } = useI18n()

const props = defineProps<{
  node: WorkflowNode | null
  candidates: SelectorCandidate[]
  /** 是否已连接内嵌浏览器（决定「重新拾取」是否可用） */
  canPick: boolean
  /** 编排上下文（?project=&node= 进入时才有）：字段值里 {{input.x}} 引用的预览数据源 */
  exprProjectId?: string
  exprNodeKey?: string
  /** 所属工作流：无编排上下文时反查归属项目，独立编辑器也能预览 */
  exprWorkflowId?: string
}>()

const emit = defineEmits<{
  change: []
  remove: [id: string]
  repick: []
  /** 单步调试（M4 P1）：只执行到当前节点（含上游） */
  debug: []
}>()

const spec = computed(() => (props.node ? getNodeSpec(props.node.type) : undefined))
const fields = computed<NodeFieldSpec[]>(() => spec.value?.fields ?? [])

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
  emit('change')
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
  <div v-if="node && spec" class="node-config scroll-area">
    <header class="head hairline-b">
      <span :class="spec.icon" class="icon" />
      <div class="titles">
        <span class="name">{{ node.name }}</span>
        <span class="type mono">{{ node.type }}</span>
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

    <div class="fields">
      <template v-for="field in fields" :key="field.key">
        <!-- 选择器：附候选列表与置信度 -->
        <UiField v-if="field.kind === 'selector'" :label="field.label" :hint="field.hint">
          <div class="selector-row">
            <UiInput
              :model-value="asString(field)"
              mono
              block
              :placeholder="t('editor.config.selectorPlaceholder')"
              @update:model-value="setValue(field, $event)"
            />
            <UiButton
              variant="secondary"
              size="md"
              icon="bullseye"
              :disabled="!canPick"
              @click="emit('repick')"
            >
              {{ t('editor.config.pick') }}
            </UiButton>
          </div>
          <UiMono v-if="asString(field)" :text="asString(field)" copyable class="selector-echo" />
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
          <p v-if="!dataSourceOptions.length" class="ds-empty">
            {{ t('editor.config.dsEmpty') }}
          </p>
        </UiField>

        <!-- 本地文件：路径 + 系统文件对话框 -->
        <UiField v-else-if="field.kind === 'file'" :label="field.label" :hint="field.hint">
          <div class="selector-row">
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
          <UiMono v-if="asString(field)" :text="asString(field)" copyable class="selector-echo" />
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
          <!-- 值里的 {{input.x}} 引用：下方小字显示实际数据，可复制 -->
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

      <!-- 选择器候选 -->
      <section v-if="candidates.length" class="candidates">
        <h4 class="block-title">{{ t('editor.config.candidatesTitle') }}</h4>
        <button
          v-for="(candidate, index) in candidates"
          :key="candidate.selector"
          class="candidate"
          :class="{ chosen: candidate.selector === node.config.selector }"
          @click="applyCandidate(candidate)"
        >
          <span class="rank mono">{{ index + 1 }}</span>
          <span class="cand-main">
            <span class="cand-selector mono">{{ candidate.selector }}</span>
            <UiMeter :value="candidate.score * 100" :max="100" :height="2" :tone="toneOf(candidate.score)" />
          </span>
          <UiBadge size="sm" :tone="candidate.unique ? 'success' : 'warning'">
            {{ candidate.unique ? t('editor.config.unique') : t('editor.config.notUnique') }}
          </UiBadge>
          <span class="mono score">{{ (candidate.score * 100).toFixed(0) }}%</span>
        </button>
        <p class="footnote">
          {{ t('editor.config.strategyNote') }}
        </p>
      </section>

      <section class="advanced">
        <button type="button" class="advanced-toggle" @click="advancedOpen = !advancedOpen">
          <span class="advanced-caret" :class="{ open: advancedOpen }">▸</span>
          {{ t('editor.config.advancedTitle') }}
          <UiBadge v-if="advancedSummary" size="sm" tone="neutral">{{ advancedSummary }}</UiBadge>
        </button>
        <div v-if="advancedOpen" class="advanced-body">
          <UiField :label="t('editor.config.timeoutLabel')" :hint="t('editor.config.timeoutHint')">
            <UiInput
              type="number"
              block
              :model-value="node.timeoutMs ?? 0"
              @update:model-value="setTimeoutMs($event)"
            />
          </UiField>
          <div class="advanced-row">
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
          <div class="advanced-foot">
            <p class="footnote">
              {{ t('editor.config.engineNote') }}
            </p>
            <UiButton variant="ghost" size="sm" @click="resetAdvanced()">{{ t('editor.config.resetDefaults') }}</UiButton>
          </div>
        </div>
      </section>
    </div>
  </div>

  <UiEmpty
    v-else
    icon="eye-dropper"
    :title="t('editor.config.noneSelectedTitle')"
    :description="t('editor.config.noneSelectedDesc')"
  />
</template>

<style scoped>
.node-config {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}

.head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
  padding: 10px;
}

.icon {
  font-size: 15px;
  color: var(--text-secondary);
}

.titles {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
}

.name {
  font-size: 12px;
  font-weight: 500;
  color: var(--text-primary);
}

.type {
  font-size: 11px;
  color: var(--text-tertiary);
}

.fields {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 12px 10px 24px;
}

.selector-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.selector-echo {
  margin-top: 5px;
  display: block;
}

.candidates {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.block-title {
  margin: 0 0 6px;
  font-size: 11px;
  font-weight: 500;
  color: var(--text-tertiary);
}

.candidate {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--r-btn);
  background: var(--surface-panel);
  font-family: inherit;
  text-align: left;
  cursor: pointer;
  transition: border-color var(--t-fast) var(--ease), background var(--t-fast) var(--ease);
}

.candidate:hover {
  border-color: var(--text-tertiary);
}

.candidate.chosen {
  border-color: var(--border-strong);
  background: var(--surface-chip);
}

.rank {
  flex: none;
  width: 14px;
  font-size: 11px;
  color: var(--text-tertiary);
}

.cand-main {
  display: flex;
  flex-direction: column;
  gap: 4px;
  flex: 1;
  min-width: 0;
}

.cand-selector {
  font-size: 11px;
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.score {
  flex: none;
  font-size: 11px;
  color: var(--text-tertiary);
}

.footnote {
  margin: 4px 0 0;
  font-size: 11px;
  line-height: 1.6;
  color: var(--text-tertiary);
}

.advanced {
  padding-top: 4px;
  border-top: 1px solid var(--border-subtle);
}

.advanced-toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 2px 0;
  border: none;
  background: none;
  font-size: 11px;
  font-weight: 600;
  color: var(--text-secondary);
  cursor: pointer;
}

.advanced-toggle:hover {
  color: var(--text-heading);
}

.advanced-caret {
  display: inline-block;
  font-size: 11px;
  color: var(--text-tertiary);
  transition: transform 0.15s ease;
}

.advanced-caret.open {
  transform: rotate(90deg);
}

.advanced-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 8px 0 4px;
}

.advanced-row {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}

.advanced-foot {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.advanced-foot .footnote {
  flex: 1;
  margin: 4px 0 0;
}

.ds-empty {
  margin: 4px 0 0;
  color: var(--text-tertiary);
  font-size: 11px;
  line-height: 1.5;
}
</style>
