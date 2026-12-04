<script setup lang="ts">
/**
 * 键帽。
 *
 * PrimeVue 5 已移除 v4 的 `Kbd` 组件：5.0.1 与 5.0.4 的包内都只有 keyfilter / knob，
 * 既没有 `primevue/kbd` 入口，也没有对应的 style 目录，官方组件在这里用不了。
 * 因此按它的用法自建一份 —— `<UiKbd>Ctrl</UiKbd>`，默认插槽 + size，
 * 将来官方恢复后只需替换实现，调用方不用改。
 *
 * 外观对齐系统快捷键提示（Cursor / VS Code 那一类）：浅灰实心面 + 一圈淡描边，
 * 底部留一道几乎看不出的落影，不做渐变和高光。颜色走 --keycap-* token。
 *
 * 尺寸写成静态类表：UnoCSS 只认源码里完整出现的类名。
 */
withDefaults(defineProps<{ size?: 'sm' | 'md' }>(), { size: 'sm' })

const SIZE_CLASS: Record<'sm' | 'md', string> = {
  sm: 'h-[18px] px-[var(--pad-chip)] text-[11px]',
  md: 'h-[22px] px-[8px] text-[11px]'
}
</script>

<template>
  <!-- 键帽是提示而不是操作：有轮廓但不参与文本选择，也别让鼠标误以为可点 -->
  <kbd class="kbd" :class="SIZE_CLASS[size]">
    <slot />
  </kbd>
</template>

<style scoped>
.kbd {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  white-space: nowrap;
  border: 1px solid var(--keycap-edge);
  /* 圆角约等于边高的 1/3：太圆像标签，太方像输入框 */
  border-radius: var(--r-chip);
  background: var(--keycap-face);
  color: var(--text-primary);
  /* 系统 UI 字族（不是等宽）：和截图里的「Tab」一致，Ctrl+V 这类短串也不发散 */
  font-family: var(--font-sans);
  font-weight: 500;
  line-height: 1;
  letter-spacing: 0;
  cursor: default;
  user-select: none;
  /* 只留一抹贴地落影，暗示它是贴在平面上的小方块 */
  box-shadow: 0 1px 0 var(--keycap-shadow);
}
</style>
