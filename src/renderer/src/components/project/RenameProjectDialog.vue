<script setup lang="ts">
/**
 * 项目重命名对话框（工作区列表用）。
 *
 * 名称修改走 project:update，与画布草稿互不影响；
 * 成功后 emit('renamed')，由调用方刷新项目列表。
 */
import { useI18n } from 'vue-i18n'
import UiButton from '@/ui/UiButton.vue'
import UiDialog from '@/ui/UiDialog.vue'
import UiField from '@/ui/UiField.vue'
import UiInput from '@/ui/UiInput.vue'
import { api } from '@/lib/api'
import { useUiStore } from '@/stores/ui'

const props = defineProps<{
  open: boolean
  project: { id: string; name: string } | null
}>()

const emit = defineEmits<{
  'update:open': [value: boolean]
  renamed: [name: string]
}>()

const ui = useUiStore()
const { t } = useI18n()
const name = ref('')
const saving = ref(false)

watch(
  () => props.open,
  (open) => {
    if (open) name.value = props.project?.name ?? ''
  }
)

async function submit(): Promise<void> {
  const next = name.value.trim()
  if (!props.project || !next) return
  if (next === props.project.name) {
    emit('update:open', false)
    return
  }
  saving.value = true
  try {
    await api.project.update({ id: props.project.id, name: next })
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
    :title="t('workspace.projectRenameDialog.title')"
    :description="project ? t('workspace.projectRenameDialog.current', { name: project.name }) : undefined"
    @close="emit('update:open', false)"
  >
    <div class="flex flex-col gap-[var(--pad-panel-md)]">
      <UiField :label="t('workspace.projectRenameDialog.newName')" required>
        <UiInput
          v-model="name"
          block
          :placeholder="t('workspace.projectRenameDialog.placeholder')"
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
