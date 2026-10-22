<script setup lang="ts">
/**
 * 统一图标出口 —— 全应用唯一的图标渲染入口。
 *
 * 解决的问题：`@primeicons/vue` 是「一图标一组件」，而本项目大量场景需要
 * 「图标名作为字符串在数据里流转」（导航项、节点类型、徽标、按钮的 icon prop…）。
 * 这个组件把「字符串 → 组件」的解析收敛到一处：
 *
 *   · 静态场景：  <UiIcon name="plus" />
 *   · 动态场景：  <UiIcon :name="item.icon" />      // item.icon: IconName
 *   · 传参场景：  <UiButton icon="cog" />            // 原子组件的 icon prop 收 IconName
 *
 * 尺寸与颜色的约定（与旧版 UnoCSS 图标行为保持连续，见 base.css 的 .p-icon）：
 *   · 不传 size：跟随父级字号（1em），最小 12px —— 绝大多数场景靠父级 font-size 控制；
 *   · 传 size：  走 PrimeIcons 官方的 --px-icon-size，此时不再受最小下限约束；
 *   · 颜色：     图标 path 是 fill="currentColor"，自动继承父级 color，无需任何配置。
 */
import { ICONS, type IconName } from './icons'

const props = defineProps<{
  name: IconName
  /** 显式尺寸（number 按 px，string 原样透传如 '1.25em'）；不传则跟随父级字号 */
  size?: string | number
}>()

/** 同一个名字只提醒一次，避免列表渲染时刷屏 */
const warned = new Set<string>()

const resolved = computed(() => {
  const icon = ICONS[props.name]
  if (icon) return icon
  // 类型系统已挡住静态拼写错误；这里兜住运行时脏值（例如来自数据库的节点类型）
  if (!warned.has(props.name)) {
    warned.add(props.name)
    console.warn(`[UiIcon] 未登记的图标名「${props.name}」，请在 ui/icons.ts 的 ICONS 中登记`)
  }
  return null
})
</script>

<template>
  <component :is="resolved" v-if="resolved" :size="size" />
</template>
