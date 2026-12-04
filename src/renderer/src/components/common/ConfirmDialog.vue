<script setup lang="ts">
/** 确认对话框：16px 圆角 + 反色主按钮，危险操作使用红色文字按钮。 */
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
      <div
        v-if="open"
        class="fixed inset-0 z-[var(--z-dialog)] flex items-center justify-center bg-[var(--surface-scrim)]"
        @click.self="emit('cancel')"
      >
        <div
          class="w-[420px] max-w-[calc(100vw-48px)] border border-hairline rounded-[var(--r-feature)] bg-surface p-[20px] shadow-[var(--shadow-2)]"
          role="dialog"
          aria-modal="true"
        >
          <h3 class="text-[15px] font-600 text-1">{{ title }}</h3>
          <p v-if="description" class="mt-[8px] text-[12px] leading-[1.6] text-2">{{ description }}</p>
          <div v-if="$slots.default" class="mt-[var(--pad-panel-md)]"><slot /></div>
          <div class="mt-[20px] flex justify-end gap-[8px]">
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
