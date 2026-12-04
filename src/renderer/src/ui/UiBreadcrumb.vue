<script setup lang="ts">
/**
 * 面包屑：PrimeVue Breadcrumb 的薄封装（二级页用它表达层级，取代「返回」按钮）。
 *
 * 手写 RouterLink + chevron 的版本丢了三样东西：nav/ol 结构语义、末级的 aria-current="page"、
 * 以及键盘焦点环。这里把层级交给 Breadcrumb，样式仍旧吃项目 token。
 *
 * 视觉约定（对齐参考稿：⌂ > Components > Form >）：
 *   · 首级常用「空间面板」这种结构性节点，给 icon + iconOnly，只留一个 ⌂ 图标省宽度；
 *   · 可跳转项统一橙黄（--state-warning）明示可点，hover 提亮作反馈；当前位置（末级/无 to）
 *     保持二级灰、不可点；分隔符浅灰；
 *   · 分隔符是浅灰的 angle-right，两侧各 6px，末尾再拖一个同样的箭头示意「还有下文」；
 *   · 层级超过 max 时中间折成 ⋯，点一下就地展开（不再有第二个 popover 要管）。
 *
 * items 的最后一项（以及没有 to 的项）按「当前位置」渲染。
 */
import type { CSSProperties } from 'vue'
import Breadcrumb from 'primevue/breadcrumb'
import type { MenuItem } from 'primevue/menuitem'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'
import type { Crumb } from './breadcrumb'
import UiIcon from './UiIcon.vue'

/** MenuItem 没有这些字段，补上供 #item 模板分支 */
type BreadcrumbItem = MenuItem & {
  current?: boolean
  iconOnly?: boolean
  /** 折叠出来的 ⋯ */
  collapsed?: boolean
}

const props = withDefaults(
  defineProps<{
    items: Crumb[]
    /** sm：塞进 compact 工具条（48px）用的小号 */
    size?: 'sm' | 'md'
    /** 超过几节就折叠中间层级（含 ⋯ 本身） */
    max?: number
    /** 末尾是否再拖一个箭头（参考稿样式，示意路径未完） */
    trailing?: boolean
  }>(),
  { size: 'md', max: 5, trailing: true }
)

const router = useRouter()
const { t } = useI18n()

/** 折叠后点 ⋯ 就地展开；层级内容变了就重置，避免上一页的展开态串到下一页 */
const expanded = ref(false)
const chain = computed(() => props.items.map((crumb) => `${crumb.label ?? ''}@${crumb.to ?? ''}`).join('>'))
watch(chain, () => {
  expanded.value = false
})

/** 折叠策略：留首节定锚 + 末尾连续几节给上下文，中间一律 ⋯ */
type Shown = { crumb: Crumb; index: number } | { collapsed: true }

const shown = computed<Shown[]>(() => {
  const list = props.items
  if (expanded.value || list.length <= props.max) {
    return list.map((crumb, index) => ({ crumb, index }))
  }
  const tail = Math.max(props.max - 2, 1)
  return [
    { crumb: list[0], index: 0 },
    { collapsed: true },
    ...list.slice(list.length - tail).map((crumb, i) => ({
      crumb,
      index: list.length - tail + i
    }))
  ]
})

const model = computed<BreadcrumbItem[]>(() =>
  shown.value.map((entry) => {
    if ('collapsed' in entry) {
      return {
        text: t('editor.common.expandBreadcrumb'),
        collapsed: true,
        /* 占位 href 只为让它可聚焦、能被键盘打开；点击由 @click.prevent 挡掉默认跳转 */
        url: '#',
        command: () => {
          expanded.value = true
        }
      }
    }
    const { crumb, index } = entry
    const current = index === props.items.length - 1 || !crumb.to
    return {
      /*
       * 刻意不用 MenuItem 的 label / icon：它们的类型是 `string | 函数` / `string | 组件`，
       * 模板里取出来还得再收窄一次。text / glyph 是自定义字段（MenuItem 带索引签名），
       * 值就是我们自己的类型，模板拿到即用。
       */
      text: crumb.label ?? '',
      glyph: crumb.icon,
      iconOnly: crumb.iconOnly,
      current,
      /* url 只为了拿到 <a href>：可聚焦、可中键、读屏能当链接读，点下去仍走 router */
      url: crumb.to,
      command: current ? undefined : () => void router.push(crumb.to as string)
    }
  })
)

/*
 * 字号必须以 inline style 钉在**链接元素**上，有两层原因：
 * 1. Aura 主题给 .p-breadcrumb-item-link 注入了 font-size（--p-navigation-item-label-font-size，
 *    实测 14px），从容器继承的任何字号都会被它截断 —— 只改容器字号永远无效（浏览器实测踩坑）；
 * 2. UnoCSS 任意值类靠扫描生成，dev 下新值偶尔进不了样式表。inline style 两层都绕开。
 * 图标与分隔符是固定 px 的工具类，不随字号联动（base.css 的 .p-icon 有 12px 下限）。
 */
const SIZE_STYLE: Record<'sm' | 'md', CSSProperties> = {
  sm: { fontSize: '11px', lineHeight: 1 },
  md: { fontSize: '12px', lineHeight: 1 }
}
</script>

<template>
  <!-- 外面再包一层放拖尾箭头：Breadcrumb 的 nav 内部结构不可插入 -->
  <div class="flex min-w-0 items-center">
    <Breadcrumb
      :model="model"
      :class="[
        'min-w-0 !overflow-hidden',
        /* PrimeVue 的 list 默认 wrap + 自带内外边距，工具条里必须压成单行贴边 */
        '[&_.p-breadcrumb-list]:!m-0 [&_.p-breadcrumb-list]:!flex-nowrap [&_.p-breadcrumb-list]:!items-center [&_.p-breadcrumb-list]:!gap-0 [&_.p-breadcrumb-list]:!p-0',
        '[&_.p-breadcrumb-item]:!min-w-0',
        /* 字重双保险：即便某处给链接塞了 500/600，也压回常规 */
        '[&_.p-breadcrumb-item-link]:!font-400'
      ]"
    >
      <template #item="{ item, props: itemProps }">
        <!-- v-bind 拿到 Breadcrumb 提供的 class/onClick/aria；href 保可聚焦，跳转交给 router -->
        <a
          v-bind="itemProps.action"
          :href="item.url"
          :style="item.current ? SIZE_STYLE[size] : { ...SIZE_STYLE[size], color: 'var(--state-warning)' }"
          @click.prevent
          :aria-current="item.current ? 'page' : undefined"
          :aria-label="item.iconOnly || item.collapsed ? item.text : undefined"
          :title="item.iconOnly || item.collapsed ? item.text : undefined"
          :class="[
            'inline-flex min-w-0 items-center !gap-[4px] whitespace-nowrap !font-400 transition-all duration-[var(--t-fast)]',
            /* 只放图标的节点视觉上只有 12px，靠 padding + 负 margin 把热区撑到 18px 而不动布局 */
            item.iconOnly || item.collapsed ? '-m-[3px] p-[3px]' : '',
            /*
             * 颜色必须带 ! 或走 inline style —— PrimeVue 的 .p-breadcrumb-item-link 是运行时注入的样式，
             * 优先级压过普通工具类。可跳转项用橙黄（--state-warning，暗色自动换 #fbbf24）明示「这里能点」；
             * 颜色走 inline style 是因为 UnoCSS 任意值类 dev 下偶尔进不了样式表（字号注释同理）。
             * hover 提亮（brightness）作反馈；当前位置保持二级灰、不可点。
             */
            item.current ? 'cursor-default !text-2' : 'cursor-pointer hover:brightness-110'
          ]"
        >
          <!-- 图标固定 px，不跟字号走：base.css 的 .p-icon 有 12px 下限，用 em 反而调不准 -->
          <UiIcon
            v-if="item.collapsed"
            name="ellipsis-h"
            size="12px"
            class="shrink-0"
          />
          <template v-else>
            <UiIcon
              v-if="item.glyph"
              :name="item.glyph"
              size="12px"
              class="shrink-0"
            />
            <span v-if="!item.iconOnly && item.text" class="truncate">{{ item.text }}</span>
          </template>
        </a>
      </template>
      <template #separator>
        <!-- 分隔符统一「向右」：一种箭头、与文字同色（!text-2），13px 保证小字号下仍清晰 -->
        <UiIcon name="angle-right" size="13px" class="mx-[var(--pad-chip)] !text-2" />
      </template>
    </Breadcrumb>
    <!-- 拖尾箭头：和分隔符同款同色，示意路径未完（trailing=false 可关） -->
    <UiIcon
      v-if="trailing"
      name="angle-right"
      size="13px"
      class="ml-[var(--pad-chip)] flex-none !text-2"
    />
  </div>
</template>

<style scoped>
/*
 * Aura 给链接内图标钉死了尺寸与颜色（.p-breadcrumb-item-link svg →
 * width/height: var(--p-breadcrumb-item-icon-size) 实测 14px、color: 主题图标灰），
 * specificity（0-1-1）同时压过 base.css 的 .p-icon（0-1-0）和 <a> 的继承色：
 *   · ⌂ 被放大到 14px，比 11px 文字大一圈，行内观感「顶到上沿、没居中」；
 *   · 可跳转项的图标不变橙（inline color 只作用到 <a> 文字层）。
 * 用 :deep 提高优先级（0-2-1）一次性压回：尺寸恢复 12px 与文字协调，
 * 颜色继承链接 —— 橙黄=可点、灰=当前位置，hover 提亮也一并作用于图标。
 * 走 scoped 样式而非 UnoCSS 任意变体，绕开 dev 下任意值类偶发不生成的问题。
 */
:deep(.p-breadcrumb-item-link svg) {
  margin-bottom: 3px;
  width: 12px;
  height: 12px;
  color: inherit;
}
</style>
