<script setup lang="ts">
/**
 * 飞书私聊接收人编辑器（报告 / 看板告警 / 看板快照三处共用）。
 *
 * 每行 = 显示名 + open_id + 启用开关 + 测试/删除；值直改父级传入的数组
 * （通过 update:modelValue 回传新数组），落库前由调用方 cleanPushTargets 清洗。
 * 「测试」走 feishu:test：缺省只验证凭据，带 openId 则真发一条私聊卡片。
 */
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { ReportPushTarget } from '@shared/types'
import { api } from '@/lib/api'
import { newPushTargetId } from '@/lib/push-targets'
import { useUiStore } from '@/stores/ui'
import UiButton from '@/ui/UiButton.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiInput from '@/ui/UiInput.vue'
import UiToggle from '@/ui/UiToggle.vue'

const props = defineProps<{
  modelValue?: ReportPushTarget[]
  /** 应用机器人是否可用（未配置时给出引导文案，不阻断编辑） */
  appReady?: boolean
  disabled?: boolean
}>()

const emit = defineEmits<{ 'update:modelValue': [value: ReportPushTarget[]] }>()

const { t } = useI18n()
const ui = useUiStore()

const rows = computed(() => props.modelValue ?? [])
const testingId = ref<string | null>(null)

/** 写回：整数组替换（父级是 reactive 对象字段，替换后 markDirty 由父级负责） */
function write(next: ReportPushTarget[]): void {
  emit('update:modelValue', next)
}

function addRow(): void {
  write([
    ...rows.value,
    { id: newPushTargetId(), name: '', openId: '', enabled: true }
  ])
}

function patchRow(id: string, patch: Partial<ReportPushTarget>): void {
  write(rows.value.map((r) => (r.id === id ? { ...r, ...patch } : r)))
}

function removeRow(id: string): void {
  write(rows.value.filter((r) => r.id !== id))
}

async function testRow(row: ReportPushTarget): Promise<void> {
  if (!row.openId.trim()) {
    ui.toast(t('feishu.openIdRequired'), 'neutral')
    return
  }
  testingId.value = row.id
  try {
    const result = await api.feishu.test({ openId: row.openId.trim() })
    if (result.ok) ui.toast(t('feishu.testOk', { name: row.name || row.openId.slice(0, 8) }), 'success')
    else ui.toast(t('feishu.testFail'), 'danger', result.message)
  } catch (error) {
    ui.toast(t('feishu.testFail'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    testingId.value = null
  }
}
</script>

<template>
  <div class="flex flex-col gap-[var(--pad-chip)]">
    <div
      v-for="row in rows"
      :key="row.id"
      class="flex items-center gap-[8px] border border-hairline rounded-[var(--r-input)] bg-surface px-[10px] py-[7px]"
    >
      <UiToggle
        :model-value="row.enabled !== false"
        :disabled="disabled"
        :label="t('feishu.enabled')"
        @update:model-value="(v: boolean) => patchRow(row.id, { enabled: v })"
      />
      <UiInput
        :model-value="row.name"
        class="w-[110px] flex-none"
        size="sm"
        :disabled="disabled"
        :placeholder="t('feishu.namePlaceholder')"
        @update:model-value="(v: string) => patchRow(row.id, { name: v })"
      />
      <UiInput
        :model-value="row.openId"
        class="min-w-0 flex-1"
        size="sm"
        mono
        :disabled="disabled"
        :placeholder="t('feishu.openIdPlaceholder')"
        @update:model-value="(v: string) => patchRow(row.id, { openId: v })"
      />
      <UiButton
        size="sm"
        :loading="testingId === row.id"
        :disabled="disabled || !row.openId.trim()"
        @click="testRow(row)"
      >
        {{ t('feishu.test') }}
      </UiButton>
      <UiIconButton
        icon="trash"
        size="sm"
        :disabled="disabled"
        :title="t('feishu.remove')"
        @click="removeRow(row.id)"
      />
    </div>
    <div class="flex items-center gap-[8px]">
      <UiButton size="sm" icon="plus" :disabled="disabled" @click="addRow">{{ t('feishu.add') }}</UiButton>
      <span v-if="!appReady" class="text-[11px] leading-[1.5] text-3">{{ t('feishu.notReady') }}</span>
    </div>
  </div>
</template>
