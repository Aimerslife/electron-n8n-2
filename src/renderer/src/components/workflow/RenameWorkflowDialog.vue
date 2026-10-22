<script setup lang="ts">
/**
 * 工作流重命名对话框（列表页与三类编辑器共用）。
 *
 * 名称修改走 workflow:update，与草稿保存互不影响；
 * 成功后 emit('renamed')，由调用方同步本地标题（编辑器标题不走 store.current，
 * 直接依赖父级重载会导致改名后标题滞后）。
 */
import { useI18n } from 'vue-i18n'
import UiButton from '@/ui/UiButton.vue'
import UiDialog from '@/ui/UiDialog.vue'
import UiField from '@/ui/UiField.vue'
import UiInput from '@/ui/UiInput.vue'
import { useWorkflowStore } from '@/stores/workflow'
import { useUiStore } from '@/stores/ui'

const props = defineProps<{
  open: boolean
  workflow: { id: string; name: string } | null
}>()

const emit = defineEmits<{
  'update:open': [value: boolean]
  renamed: [name: string]
}>()

const store = useWorkflowStore()
const ui = useUiStore()
const { t } = useI18n()
const name = ref('')
const saving = ref(false)

watch(
  () => props.open,
  (open) => {
    if (open) name.value = props.workflow?.name ?? ''
  }
)

async function submit(): Promise<void> {
  const next = name.value.trim()
  if (!props.workflow || !next) return
  if (next === props.workflow.name) {
    emit('update:open', false)
    return
  }
  saving.value = true
  try {
    await store.update(props.workflow.id, { name: next })
    ui.toast(t('workspace.toast.renamed'), 'success')
    emit('renamed', next)
    emit('update:open', false)
  } catch (error) {
    ui.toast(
      t('workspace.toast.renameFailed'),
      'danger',
      error instanceof Error ? error.message : String(error)
    )
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <UiDialog
    :open="open"
    :title="t('workspace.renameDialog.title')"
    :description="workflow ? t('workspace.renameDialog.current', { name: workflow.name }) : undefined"
    @close="emit('update:open', false)"
  >
    <div class="form">
      <UiField :label="t('workspace.renameDialog.newName')" required>
        <UiInput
          v-model="name"
          block
          :placeholder="t('workspace.renameDialog.placeholder')"
          @enter="submit"
        />
      </UiField>
    </div>

    <template #footer>
      <UiButton variant="secondary" :disabled="saving" @click="emit('update:open', false)">
        {{ t('common.cancel') }}
      </UiButton>
      <UiButton variant="primary" :disabled="!name.trim()" :loading="saving" @click="submit">
        {{ t('common.save') }}
      </UiButton>
    </template>
  </UiDialog>
</template>

<style scoped>
.form {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
</style>
