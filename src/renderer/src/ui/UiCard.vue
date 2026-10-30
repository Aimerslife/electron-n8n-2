<script setup lang="ts">
/**
 * 卡片容器：包装 PrimeVue Card，把 Aura 默认的「白底 + 内边距 + 阴影」
 * 收敛到本项目的设计令牌（hairline 描边 / --r-card 圆角 / 无阴影）。
 *
 * 为什么包一层而不是直接用 `<Card>`：
 *  - 视图里不需要知道 `pt` 的写法，也不需要重复十几次同样的类；
 *  - 以后换主题或换组件库，只改这里一处。
 */
import Card from 'primevue/card'
</script>

<template>
  <Card
    class="ui-card"
    :pt="{
      body: { class: 'ui-card-body' },
      content: { class: 'ui-card-content' }
    }"
  >
    <template #content>
      <slot />
    </template>
  </Card>
</template>
