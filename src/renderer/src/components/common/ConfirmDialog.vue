<script setup lang="ts">
/** 确认对话框：8/12px 圆角 + 反色主按钮，危险操作使用红色文字按钮。 */
import UiButton from '@/ui/UiButton.vue'
import { useI18n } from 'vue-i18n'

const props = defineProps<{
  open: boolean
  title: string
  description?: string
  confirmText?: string
  cancelText?: string
  danger?: boolean
  busy?: boolean
}>()

const { t } = useI18n()

/** 未传按钮文案时回退到当前语言的通用确认/取消 */
const confirmLabel = computed(() => props.confirmText ?? t('common.confirm'))
const cancelLabel = computed(() => props.cancelText ?? t('common.cancel'))

const emit = defineEmits<{ confirm: []; cancel: [] }>()
</script>

<template>
  <Teleport to="body">
    <Transition name="fade">
      <div v-if="open" class="scrim" @click.self="emit('cancel')">
        <div class="dialog shadow-2" role="dialog" aria-modal="true">
          <h3 class="title">{{ title }}</h3>
          <p v-if="description" class="desc">{{ description }}</p>
          <div v-if="$slots.default" class="extra"><slot /></div>
          <div class="actions">
            <UiButton variant="secondary" :disabled="busy" @click="emit('cancel')">
              {{ cancelLabel }}
            </UiButton>
            <UiButton :variant="danger ? 'danger' : 'primary'" :loading="busy" @click="emit('confirm')">
              {{ confirmLabel }}
            </UiButton>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.scrim {
  position: fixed;
  inset: 0;
  z-index: var(--z-dialog);
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--surface-scrim);
}

.dialog {
  width: 420px;
  max-width: calc(100vw - 48px);
  padding: 20px;
  border: 1px solid var(--border-default);
  border-radius: var(--r-feature);
  background: var(--surface-panel);
}

.title {
  font-size: 15px;
  font-weight: 600;
  color: var(--text-primary);
}

.desc {
  margin: 8px 0 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-secondary);
}

.extra {
  margin-top: 12px;
}

.actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 20px;
}
</style>
