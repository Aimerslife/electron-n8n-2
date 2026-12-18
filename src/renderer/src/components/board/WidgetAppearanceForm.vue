<script setup lang="ts">
/**
 * 卡片外观表单（标题区 / 标题框 / 背景 / 边框与间距）。
 *
 * 卡片配置抽屉与板级「默认外观」弹窗共用同一套控件 —— 字段只在这一处维护，
 * 避免「卡片能配、板级不能配」这种两套表单漂移（Tableau 的工作表格式 vs 卡片格式同构）。
 * 组件只发 patch 事件，合并逻辑留在调用方（卡片写 widget.appearance，板级写 defaults.appearance）。
 *
 * compact：板级默认用 —— 副标题/标题图标是卡片级内容，不适合做板级默认，隐藏。
 */
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import type { WidgetAppearance } from '@shared/types'
import UiField from '@/ui/UiField.vue'
import UiSelect from '@/ui/UiSelect.vue'
import UiInput from '@/ui/UiInput.vue'
import UiToggle from '@/ui/UiToggle.vue'
import UiSegmented from '@/ui/UiSegmented.vue'
import UiColorPicker from '@/ui/UiColorPicker.vue'
import UiIcon from '@/ui/UiIcon.vue'
import type { IconName } from '@/ui/icons'

const props = withDefaults(
  defineProps<{
    value: WidgetAppearance
    /** 显示「忽略板级默认外观」开关（仅卡片级有意义） */
    showLock?: boolean
    /** 板级默认模式：隐去副标题/标题图标等内容型字段 */
    compact?: boolean
  }>(),
  { showLock: false, compact: false }
)

const emit = defineEmits<{ patch: [part: Partial<WidgetAppearance>] }>()
const { t } = useI18n()

/** 写入助手：空串/undefined 交给调用方按「删除键」处理（跟随主题/板级） */
function set(part: Partial<WidgetAppearance>): void {
  emit('patch', part)
}

const bgModeItems = computed(() => [
  { label: t('board.bgTheme'), value: 'theme' },
  { label: t('board.bgSolid'), value: 'solid' },
  { label: t('board.bgGradient'), value: 'gradient' },
  { label: t('board.bgTransparent'), value: 'transparent' }
])
const alignItems = computed(() => [
  { label: t('board.alignLeft'), value: 'left' },
  { label: t('board.alignCenter'), value: 'center' },
  { label: t('board.alignRight'), value: 'right' }
])
const weightItems = computed(() => [
  { label: t('board.weightNormal'), value: 'normal' },
  { label: t('board.weightMedium'), value: 'medium' },
  { label: t('board.weightSemibold'), value: 'semibold' },
  { label: t('board.weightBold'), value: 'bold' }
])
const shadowItems = computed(() => [
  { label: t('board.shadowNone'), value: 'none' },
  { label: t('board.shadowSm'), value: 'sm' },
  { label: t('board.shadowMd'), value: 'md' },
  { label: t('board.shadowLg'), value: 'lg' }
])
const borderStyleItems = computed(() => [
  { label: t('board.borderSolid'), value: 'solid' },
  { label: t('board.borderDashed'), value: 'dashed' },
  { label: t('board.borderDotted'), value: 'dotted' }
])

/** 标题图标候选（PrimeIcons 注册表里已登记的名字；空串 = 无图标） */
const titleIconChoices: Array<IconName | ''> = [
  '',
  'chart-bar',
  'chart-line',
  'chart-pie',
  'chart-scatter',
  'table',
  'dollar',
  'money-bill',
  'percentage',
  'shopping-cart',
  'users',
  'tag',
  'truck',
  'filter',
  'flag',
  'calculator',
  'wallet',
  'briefcase',
  'megaphone',
  'heart',
  'thumbs-up',
  'building',
  'list-check',
  'wrench',
  'box',
  'database',
  'calendar',
  'clock',
  'bolt',
  'star',
  'check-circle',
  'info',
  'globe'
]
</script>

<template>
  <div class="flex flex-col gap-2.5">
    <!-- —— 标题区 —— -->
    <div class="text-[11px] font-600" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.secTitle') }}</div>
    <UiToggle :model-value="value.titleShow ?? true" :label="t('board.cfgShowTitle')" show-label @update:model-value="(v: boolean) => set({ titleShow: v })" />
    <UiField v-if="!compact" :label="t('board.cfgSubtitle')">
      <UiInput block :model-value="value.subtitle ?? ''" @update:model-value="(v: string) => set({ subtitle: v })" />
    </UiField>
    <div class="grid grid-cols-2 gap-2">
      <UiField :label="t('board.cfgTitleAlign')">
        <!-- 段高 30px + 上下 3px 内边距 = 36px，与同行的 UiSelect（--h-input）等高；双类名变体保证压过 sm 档内置高度 -->
        <UiSegmented
          block
          class="[&_.p-togglebutton.p-togglebutton]:!h-[30px]"
          :model-value="value.titleAlign ?? 'left'"
          :items="alignItems"
          size="sm"
          @update:model-value="(v: string) => set({ titleAlign: v as WidgetAppearance['titleAlign'] })"
        />
      </UiField>
      <UiField :label="t('board.cfgTitleWeight')">
        <UiSelect block :model-value="value.titleWeight ?? 'medium'" :options="weightItems" @update:model-value="(v: string) => set({ titleWeight: v as WidgetAppearance['titleWeight'] })" />
      </UiField>
    </div>
    <div class="grid grid-cols-2 gap-2">
      <UiField :label="t('board.cfgTitleSize')">
        <UiInput block :model-value="String(value.titleSize ?? 12)" type="number" @update:model-value="(v: string) => set({ titleSize: Number(v) || 12 })" />
      </UiField>
      <UiField :label="t('board.cfgTitleColor')">
        <UiColorPicker :model-value="value.titleColor ?? ''" @update:model-value="(v: string) => set({ titleColor: v })" />
      </UiField>
    </div>
    <UiToggle :model-value="Boolean(value.titleDivider)" :label="t('board.cfgTitleDivider')" show-label @update:model-value="(v: boolean) => set({ titleDivider: v })" />

    <!-- 标题图标（内容型字段，板级默认不提供） -->
    <UiField v-if="!compact" :label="t('board.cfgTitleIcon')">
      <div class="flex flex-wrap gap-1">
        <button
          v-for="ic in titleIconChoices"
          :key="ic || 'none'"
          type="button"
          class="flex h-7 w-7 items-center justify-center rounded-md border transition-colors"
          :class="(value.titleIcon ?? '') === ic ? 'is-selected' : ''"
          style="border-color: var(--border-default); color: var(--text-secondary)"
          :title="ic || t('board.cfgTitleIconNone')"
          @click="set({ titleIcon: ic || undefined })"
        >
          <UiIcon v-if="ic" :name="ic" :size="14" />
          <UiIcon v-else name="ban" :size="13" />
        </button>
      </div>
    </UiField>

    <!-- —— 标题框 —— -->
    <div class="text-[11px] font-600" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.secTitleFrame') }}</div>
    <div class="grid grid-cols-2 gap-2">
      <UiField :label="t('board.cfgTitleBorderWidth')">
        <UiInput
          block
          type="number"
          :model-value="String(value.titleBorderWidth ?? 0)"
          @update:model-value="(v: string) => set({ titleBorderWidth: Math.max(0, Number(v) || 0) })"
        />
      </UiField>
      <UiField :label="t('board.cfgTitleBorderStyle')">
        <UiSelect block :model-value="value.titleBorderStyle ?? 'solid'" :options="borderStyleItems" @update:model-value="(v: string) => set({ titleBorderStyle: v as WidgetAppearance['titleBorderStyle'] })" />
      </UiField>
    </div>
    <div class="grid grid-cols-2 gap-2">
      <UiField :label="t('board.cfgTitleRadius')">
        <UiInput
          block
          type="number"
          :model-value="String(value.titleRadius ?? 8)"
          @update:model-value="(v: string) => set({ titleRadius: Math.max(0, Number(v) || 0) })"
        />
      </UiField>
      <UiField :label="t('board.cfgTitlePadding')">
        <UiInput
          block
          type="number"
          :model-value="value.titlePadding === undefined ? '' : String(value.titlePadding)"
          :placeholder="'6 / 8'"
          @update:model-value="(v: string) => set({ titlePadding: v === '' ? undefined : Math.max(0, Number(v) || 0) })"
        />
      </UiField>
    </div>
    <div class="grid grid-cols-2 gap-2">
      <UiField :label="t('board.cfgTitleBorderColor')">
        <UiColorPicker :model-value="value.titleBorderColor ?? ''" @update:model-value="(v: string) => set({ titleBorderColor: v })" />
      </UiField>
      <UiField :label="t('board.cfgTitleBg')">
        <UiColorPicker :model-value="value.titleBgColor ?? ''" @update:model-value="(v: string) => set({ titleBgColor: v })" />
      </UiField>
    </div>
    <UiField :label="t('board.cfgTitleShadow')">
      <UiSelect
        block
        :model-value="value.titleShadow ?? 'none'"
        :options="shadowItems"
        @update:model-value="(v: string) => set({ titleShadow: v as WidgetAppearance['titleShadow'] })"
      />
    </UiField>

    <div class="my-1 h-px" style="background: var(--border-default)"></div>

    <!-- —— 背景 —— -->
    <div class="text-[11px] font-600" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.secBackground') }}</div>
    <UiField :label="t('board.cfgBgMode')">
      <UiSegmented block :model-value="value.bgMode ?? 'theme'" :items="bgModeItems" size="sm" @update:model-value="(v: string) => set({ bgMode: v as WidgetAppearance['bgMode'] })" />
    </UiField>
    <UiField v-if="value.bgMode === 'solid'" :label="t('board.cfgBgColor')">
      <UiColorPicker :model-value="value.bgColor ?? ''" :theme-fallback="false" @update:model-value="(v: string) => set({ bgColor: v })" />
    </UiField>
    <template v-if="value.bgMode === 'gradient'">
      <UiField :label="t('board.cfgGradientFrom')">
        <UiColorPicker :model-value="value.bgGradient?.[0] ?? ''" :theme-fallback="false" @update:model-value="(v: string) => set({ bgGradient: [v, value.bgGradient?.[1] ?? '#ffffff'] })" />
      </UiField>
      <UiField :label="t('board.cfgGradientTo')">
        <UiColorPicker :model-value="value.bgGradient?.[1] ?? ''" :theme-fallback="false" @update:model-value="(v: string) => set({ bgGradient: [value.bgGradient?.[0] ?? '#6366f1', v] })" />
      </UiField>
    </template>

    <div class="my-1 h-px" style="background: var(--border-default)"></div>

    <!-- —— 边框与间距 —— -->
    <div class="text-[11px] font-600" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.secBorder') }}</div>
    <div class="grid grid-cols-2 gap-2">
      <UiField :label="t('board.cfgBorderWidth')">
        <UiInput block :model-value="String(value.borderWidth ?? 0)" type="number" @update:model-value="(v: string) => set({ borderWidth: Math.max(0, Number(v) || 0) })" />
      </UiField>
      <UiField :label="t('board.cfgBorderStyle')">
        <UiSelect block :model-value="value.borderStyle ?? 'solid'" :options="borderStyleItems" @update:model-value="(v: string) => set({ borderStyle: v as WidgetAppearance['borderStyle'] })" />
      </UiField>
    </div>
    <UiField :label="t('board.cfgBorderColor')">
      <UiColorPicker :model-value="value.borderColor ?? ''" @update:model-value="(v: string) => set({ borderColor: v })" />
    </UiField>
    <div class="grid grid-cols-2 gap-2">
      <UiField :label="t('board.cfgRadius')">
        <UiInput block :model-value="String(value.radius ?? 8)" type="number" @update:model-value="(v: string) => set({ radius: Math.max(0, Number(v) || 0) })" />
      </UiField>
      <UiField :label="t('board.cfgPadding')">
        <UiInput block :model-value="String(value.padding ?? 0)" type="number" @update:model-value="(v: string) => set({ padding: Math.max(0, Number(v) || 0) })" />
      </UiField>
    </div>
    <UiField :label="t('board.cfgShadow')">
      <UiSegmented block :model-value="value.shadow ?? 'sm'" :items="shadowItems" size="sm" @update:model-value="(v: string) => set({ shadow: v as WidgetAppearance['shadow'] })" />
    </UiField>

    <!-- 板级默认锁定（仅卡片级） -->
    <template v-if="props.showLock">
      <div class="my-1 h-px" style="background: var(--border-default)"></div>
      <UiToggle :model-value="Boolean(value.lockDefaults)" :label="t('board.lockDefaults')" show-label @update:model-value="(v: boolean) => set({ lockDefaults: v || undefined })" />
      <div class="text-[11px]" style="color: var(--text-tertiary, var(--text-secondary))">{{ t('board.lockDefaultsHint') }}</div>
    </template>
  </div>
</template>
