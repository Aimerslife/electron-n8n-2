<script setup lang="ts">
/**
 * 自定义节点管理（P2 开放）：列表 + 编辑 + 删除确认。
 * 入口在页面编辑器的节点面板（palette「自定义」组旁）；
 * 定义存 workspace 库，保存后立即同步 NodeSpec 注册表 —— palette 与
 * 配置面板因此无需感知存储，拿到 type 就能渲染。
 */
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { CustomNodeDef, CustomNodeFieldDef } from '@shared/node-spec'
import { useCustomNodesStore } from '@/stores/customNodes'
import { useUiStore } from '@/stores/ui'
import UiButton from '@/ui/UiButton.vue'
import UiDialog from '@/ui/UiDialog.vue'
import UiField from '@/ui/UiField.vue'
import UiIcon from '@/ui/UiIcon.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import UiInput from '@/ui/UiInput.vue'
import UiSelect from '@/ui/UiSelect.vue'
import UiToggle from '@/ui/UiToggle.vue'
import ConfirmDialog from '@/components/common/ConfirmDialog.vue'

const props = defineProps<{ open: boolean }>()
const emit = defineEmits<{ close: [] }>()

const { t } = useI18n()
const store = useCustomNodesStore()
const ui = useUiStore()

const ICON_OPTIONS = [
  'code',
  'arrow-right-arrow-left',
  'globe',
  'bullseye',
  'pencil',
  'eye',
  'eye-dropper',
  'stopwatch',
  'comment',
  'camera',
  'download',
  'upload',
  'th-large',
  'database',
  'share-alt',
  'sync',
  'image'
].map((value) => ({ value, label: value }))

const KIND_OPTIONS = [
  { value: 'text', label: () => t('customNode.kindText') },
  { value: 'textarea', label: () => t('customNode.kindTextarea') },
  { value: 'number', label: () => t('customNode.kindNumber') },
  { value: 'boolean', label: () => t('customNode.kindBoolean') }
] as Array<{ value: CustomNodeFieldDef['kind']; label: string | (() => string) }>

const SCRIPT_TEMPLATE = '// 可用：input（上游数据）、params（节点参数）\nreturn input;'

const mode = ref<'list' | 'edit'>('list')
const editing = ref<CustomNodeDef | null>(null)
const busy = ref(false)
const confirmRemove = ref<CustomNodeDef | null>(null)
const removeBusy = ref(false)

watch(
  () => props.open,
  (open) => {
    if (open) {
      mode.value = 'list'
      void store.ensureLoaded()
    }
  }
)

const iconModel = computed({
  get: () => editing.value?.icon ?? 'code',
  set: (value: string) => {
    if (editing.value) editing.value.icon = value as CustomNodeDef['icon']
  }
})

function emptyDef(): CustomNodeDef {
  return {
    id: '',
    name: '',
    description: '',
    icon: 'code',
    script: SCRIPT_TEMPLATE,
    timeoutMs: 10000,
    memoryMb: 512,
    supportedIn: ['page', 'http', 'script'],
    fields: [],
    createdAt: '',
    updatedAt: ''
  }
}

function startCreate(): void {
  editing.value = emptyDef()
  mode.value = 'edit'
}

function startEdit(def: CustomNodeDef): void {
  editing.value = JSON.parse(JSON.stringify(def)) as CustomNodeDef
  mode.value = 'edit'
}

function addField(): void {
  if (!editing.value) return
  editing.value.fields.push({ key: '', label: '', kind: 'text' })
}

function removeField(index: number): void {
  editing.value?.fields.splice(index, 1)
}

function toggleSupported(kind: CustomNodeDef['supportedIn'][number], value: boolean): void {
  const def = editing.value
  if (!def) return
  const set = new Set(def.supportedIn)
  if (value) set.add(kind)
  else set.delete(kind)
  def.supportedIn = (['page', 'http', 'script'] as const).filter((k) => set.has(k))
}

function supportedChecked(kind: CustomNodeDef['supportedIn'][number]): boolean {
  return editing.value?.supportedIn.includes(kind) ?? false
}

async function save(): Promise<void> {
  const def = editing.value
  if (!def || busy.value) return
  busy.value = true
  try {
    await store.save(def)
    ui.toast(t('customNode.saved'), 'success', def.name)
    mode.value = 'list'
    editing.value = null
  } catch (error) {
    ui.toast(t('customNode.saveFailed'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    busy.value = false
  }
}

async function doRemove(): Promise<void> {
  const def = confirmRemove.value
  if (!def || removeBusy.value) return
  removeBusy.value = true
  try {
    await store.remove(def.id)
    ui.toast(t('customNode.deleted'), 'success', def.name)
    confirmRemove.value = null
  } catch (error) {
    ui.toast(t('customNode.deleteFailed'), 'danger', error instanceof Error ? error.message : String(error))
  } finally {
    removeBusy.value = false
  }
}

function close(): void {
  mode.value = 'list'
  editing.value = null
  emit('close')
}

function fieldLabel(option: { label: string | (() => string) }): string {
  return typeof option.label === 'function' ? option.label() : option.label
}
</script>

<template>
  <UiDialog
    :open="props.open"
    :title="mode === 'edit' ? t('customNode.edit') : t('customNode.manage')"
    :description="mode === 'edit' ? t('customNode.scriptHint') : t('customNode.manageDesc')"
    :width="640"
    @close="close"
  >
    <!-- 列表 -->
    <div v-if="mode === 'list'" class="flex flex-col gap-[10px]">
      <div v-if="!store.defs.length" class="flex flex-col items-center gap-[6px] py-[28px] text-center">
        <UiIcon name="th-large" class="text-[22px] text-3" />
        <p class="text-[13px] font-500 text-2">{{ t('customNode.empty') }}</p>
        <p class="text-[12px] text-3">{{ t('customNode.emptyHint') }}</p>
      </div>

      <div
        v-for="def in store.defs"
        :key="def.id"
        class="flex items-center gap-[10px] border border-hairline rounded-[var(--r-card)] bg-surface p-[10px]"
      >
        <UiIcon :name="def.icon" class="shrink-0 text-[15px] text-2" />
        <div class="min-w-0 flex-1">
          <p class="truncate text-[13px] font-500 text-1">{{ def.name }}</p>
          <p class="truncate text-[11px] text-3">{{ def.description || def.fields.map((f) => f.key).join(' · ') }}</p>
        </div>
        <UiIconButton icon="pencil" size="sm" variant="ghost" :title="t('customNode.edit')" @click="startEdit(def)" />
        <UiIconButton
          icon="times-circle"
          size="sm"
          variant="ghost"
          :title="t('common.delete')"
          @click="confirmRemove = def"
        />
      </div>

      <UiButton variant="secondary" size="md" icon="file-plus" @click="startCreate">
        {{ t('customNode.create') }}
      </UiButton>
    </div>

    <!-- 编辑 -->
    <div v-else-if="editing" class="flex flex-col gap-[14px]">
      <div class="grid grid-cols-2 gap-[10px]">
        <UiField :label="t('customNode.nameLabel')">
          <UiInput v-model="editing.name" size="sm" :placeholder="t('customNode.namePlaceholder')" />
        </UiField>
        <UiField :label="t('customNode.iconLabel')">
          <UiSelect v-model="iconModel" size="sm" :options="ICON_OPTIONS" />
        </UiField>
      </div>

      <UiField :label="t('customNode.descLabel')">
        <UiInput v-model="editing.description" size="sm" :placeholder="t('customNode.descPlaceholder')" />
      </UiField>

      <UiField :label="t('customNode.supportedLabel')">
        <div class="flex items-center gap-[14px]">
          <UiToggle
            :model-value="supportedChecked('page')"
            :label="t('customNode.typePage')"
            @update:model-value="(v: boolean) => toggleSupported('page', v)"
          />
          <UiToggle
            :model-value="supportedChecked('http')"
            :label="t('customNode.typeHttp')"
            @update:model-value="(v: boolean) => toggleSupported('http', v)"
          />
          <UiToggle
            :model-value="supportedChecked('script')"
            :label="t('customNode.typeScript')"
            @update:model-value="(v: boolean) => toggleSupported('script', v)"
          />
        </div>
      </UiField>

      <!-- 参数表单声明 -->
      <UiField :label="t('customNode.fieldsLabel')" :hint="t('customNode.fieldsHint')">
        <div class="flex flex-col gap-[8px]">
          <div
            v-for="(field, index) in editing.fields"
            :key="index"
            class="grid grid-cols-[1fr_1fr_auto] items-end gap-[6px] rounded-[var(--r-card)] border border-hairline bg-surface p-[8px]"
          >
            <div class="flex flex-col gap-[6px]">
              <UiInput v-model="field.key" size="sm" mono :placeholder="t('customNode.fieldKey')" />
              <UiInput v-model="field.label" size="sm" :placeholder="t('customNode.fieldLabel')" />
            </div>
            <div class="flex flex-col gap-[6px]">
              <UiSelect
                :model-value="field.kind"
                size="sm"
                :options="KIND_OPTIONS.map((o) => ({ value: o.value, label: fieldLabel(o) }))"
                @update:model-value="(v: string) => (field.kind = v as CustomNodeFieldDef['kind'])"
              />
              <UiInput
                v-if="field.kind === 'text' || field.kind === 'textarea'"
                v-model="field.defaultValue as string | undefined"
                size="sm"
                :placeholder="t('customNode.fieldDefault')"
              />
              <UiInput
                v-else-if="field.kind === 'number'"
                :model-value="field.defaultValue as number | undefined"
                size="sm"
                type="number"
                :placeholder="t('customNode.fieldDefault')"
                @update:model-value="(v: string) => (field.defaultValue = v === '' ? undefined : Number(v))"
              />
              <div v-else class="flex h-[32px] items-center">
                <UiToggle
                  :model-value="field.defaultValue === true"
                  :label="t('customNode.fieldDefault')"
                  @update:model-value="(v: boolean) => (field.defaultValue = v)"
                />
              </div>
            </div>
            <div class="flex flex-col items-end gap-[6px] pb-[2px]">
              <UiToggle v-model="field.required" size="sm" :label="t('customNode.fieldRequired')" />
              <UiIconButton
                icon="times-circle"
                size="sm"
                variant="ghost"
                :title="t('common.delete')"
                @click="removeField(index)"
              />
            </div>
          </div>
          <UiButton variant="bare" size="sm" icon="file-plus" class="self-start" @click="addField">
            {{ t('customNode.addField') }}
          </UiButton>
        </div>
      </UiField>

      <!-- 脚本体 -->
      <UiField :label="t('customNode.scriptLabel')" :hint="t('customNode.scriptHint')">
        <UiInput v-model="editing.script" multiline :rows="10" mono block fill />
      </UiField>

      <div class="grid grid-cols-2 gap-[10px]">
        <UiField :label="t('customNode.timeoutLabel')">
          <UiInput
            :model-value="String(editing.timeoutMs)"
            size="sm"
            type="number"
            @update:model-value="(v: string) => (editing!.timeoutMs = Number(v) || 0)"
          />
        </UiField>
        <UiField :label="t('customNode.memoryLabel')">
          <UiInput
            :model-value="String(editing.memoryMb)"
            size="sm"
            type="number"
            @update:model-value="(v: string) => (editing!.memoryMb = Number(v) || 0)"
          />
        </UiField>
      </div>

      <div class="flex items-center justify-end gap-[8px]">
        <UiButton variant="bare" size="md" @click="mode = 'list'">{{ t('common.back') }}</UiButton>
        <UiButton variant="primary" size="md" icon="check-circle" :busy="busy" @click="save">
          {{ t('common.save') }}
        </UiButton>
      </div>
    </div>
  </UiDialog>

  <ConfirmDialog
    :open="!!confirmRemove"
    :title="t('customNode.deleteConfirmTitle')"
    :description="t('customNode.deleteConfirmDesc', { name: confirmRemove?.name ?? '' })"
    :confirm-text="t('common.delete')"
    danger
    :busy="removeBusy"
    @confirm="doRemove"
    @cancel="confirmRemove = null"
  />
</template>
