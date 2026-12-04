<script setup lang="ts">
/**
 * 工作流卡片编辑器：业务目标 + 抽象步骤 + 参考文档。
 * 卡片是用户与 AI 沟通的「业务说明书」——这里刻意只提供业务语言字段，
 * 不出现节点类型 / 选择器 / 代码等技术细节（技术实现只在工作流草稿里）。
 */
import { computed, reactive, watch } from 'vue'
import UiDialog from '@/ui/UiDialog.vue'
import UiField from '@/ui/UiField.vue'
import UiInput from '@/ui/UiInput.vue'
import UiButton from '@/ui/UiButton.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import { useI18n } from 'vue-i18n'
import type { WorkflowCardSpec } from '@shared/types'

const props = defineProps<{
  open: boolean
  /** null = 新建空白卡片 */
  card: WorkflowCardSpec | null
}>()

const emit = defineEmits<{
  close: []
  save: [spec: WorkflowCardSpec]
}>()

const { t } = useI18n()

function emptySpec(): WorkflowCardSpec {
  return { version: 1, goal: '', steps: [], docs: [] }
}

const draft = reactive<WorkflowCardSpec & { docs: Array<{ name: string; content: string; _key?: string }> }>(emptySpec())

watch(
  () => props.open,
  (open) => {
    if (!open) return
    const source = props.card ?? emptySpec()
    draft.version = 1
    draft.goal = source.goal
    draft.steps = source.steps.map((s) => ({ ...s }))
    draft.docs = source.docs.map((d) => ({ ...d, _key: `doc-${++docKeySeq}` }))
    draft.syncedAt = source.syncedAt
  },
  { immediate: true }
)

const stepCount = computed(() => draft.steps.length)

function addStep() {
  draft.steps.push({ id: `step-${Date.now().toString(36)}-${draft.steps.length}`, title: '' })
}

function removeStep(index: number) {
  draft.steps.splice(index, 1)
}

function moveStep(index: number, delta: -1 | 1) {
  const target = index + delta
  if (target < 0 || target >= draft.steps.length) return
  const [item] = draft.steps.splice(index, 1)
  draft.steps.splice(target, 0, item)
}

function addDoc() {
  // 行带稳定 key（编辑中不因插入/删除整段重建 DOM）；保存时剥掉
  draft.docs.push({ name: '', content: '', _key: `doc-${++docKeySeq}` })
}

let docKeySeq = 0

function removeDoc(index: number) {
  draft.docs.splice(index, 1)
}

/** goal 必填；步骤允许为空（交给 AI 在对话里补齐） */
const canSave = computed(() => draft.goal.trim().length > 0)

function onSave() {
  if (!canSave.value) return
  emit('save', {
    version: 1,
    goal: draft.goal.trim(),
    steps: draft.steps
      .filter((s) => s.title.trim())
      .map((s, index) => ({
        id: s.id || `step-${index + 1}`,
        title: s.title.trim(),
        ...(s.detail?.trim() ? { detail: s.detail.trim() } : {})
      })),
    docs: draft.docs
      .filter((d) => d.content.trim())
      .map((d) => ({ name: d.name.trim() || t('aiCard.docDefaultName'), content: d.content })),
    syncedAt: draft.syncedAt
  })
}
</script>

<template>
  <UiDialog
    :open="open"
    :title="t('aiCard.editorTitle')"
    :description="t('aiCard.editorDesc')"
    :width="640"
    @close="emit('close')"
  >
    <div class="flex flex-col gap-[var(--pad-row)]">
      <UiField :label="t('aiCard.goal')" required>
        <UiInput v-model="draft.goal" :placeholder="t('aiCard.goalPlaceholder')" fill />
      </UiField>

      <UiField :label="t('aiCard.steps')" :hint="t('aiCard.stepsHint', { n: stepCount })">
        <div class="flex flex-col gap-[var(--pad-chip)]">
          <div
            v-for="(step, index) in draft.steps"
            :key="step.id"
            class="card-step flex items-start gap-[var(--pad-chip)]"
          >
            <span class="step-no">{{ index + 1 }}</span>
            <div class="flex min-w-0 flex-1 flex-col gap-[4px]">
              <UiInput v-model="step.title" :placeholder="t('aiCard.stepTitlePlaceholder')" />
              <UiInput
                v-model="step.detail"
                :placeholder="t('aiCard.stepDetailPlaceholder')"
                multiline
                :rows="2"
              />
            </div>
            <div class="flex flex-none items-center gap-[2px] pt-[2px]">
              <UiIconButton
                icon="chevron-up"
                size="sm"
                :title="t('aiCard.moveUp')"
                :disabled="index === 0"
                @click="moveStep(index, -1)"
              />
              <UiIconButton
                icon="chevron-down"
                size="sm"
                :title="t('aiCard.moveDown')"
                :disabled="index === draft.steps.length - 1"
                @click="moveStep(index, 1)"
              />
              <UiIconButton
                icon="trash"
                size="sm"
                :title="t('aiCard.removeStep')"
                @click="removeStep(index)"
              />
            </div>
          </div>
          <UiButton variant="ghost" size="sm" icon="plus" @click="addStep">
            {{ t('aiCard.addStep') }}
          </UiButton>
        </div>
      </UiField>

      <UiField :label="t('aiCard.docs')" :hint="t('aiCard.docsHint')">
        <div class="flex flex-col gap-[var(--pad-chip)]">
          <div v-for="(doc, index) in draft.docs" :key="doc._key" class="card-doc flex flex-col gap-[4px]">
            <div class="flex items-center gap-[var(--pad-chip)]">
              <UiInput v-model="doc.name" :placeholder="t('aiCard.docNamePlaceholder')" class="min-w-0 flex-1" />
              <UiIconButton
                icon="trash"
                size="sm"
                :title="t('aiCard.removeDoc')"
                @click="removeDoc(index)"
              />
            </div>
            <UiInput v-model="doc.content" :placeholder="t('aiCard.docContentPlaceholder')" multiline :rows="4" fill />
          </div>
          <UiButton variant="ghost" size="sm" icon="plus" @click="addDoc">
            {{ t('aiCard.addDoc') }}
          </UiButton>
        </div>
      </UiField>
    </div>

    <template #footer>
      <div class="flex items-center justify-end gap-[8px]">
        <UiButton variant="ghost" @click="emit('close')">{{ t('common.cancel') }}</UiButton>
        <UiButton :disabled="!canSave" icon="check" @click="onSave">
          {{ t('common.save') }}
        </UiButton>
      </div>
    </template>
  </UiDialog>
</template>

<style scoped>
.card-step {
  padding: 6px 8px;
  border: 1px solid var(--border-default);
  border-radius: var(--r-card);
  background: var(--surface-panel);
}

.step-no {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 20px;
  height: 20px;
  margin-top: 3px;
  border-radius: 999px;
  background: var(--fill-neutral);
  color: var(--text-secondary);
  font-size: 11px;
  font-weight: 700;
}

.card-doc {
  padding: 8px;
  border: 1px solid var(--border-default);
  border-radius: var(--r-card);
  background: var(--surface-panel);
}
</style>
