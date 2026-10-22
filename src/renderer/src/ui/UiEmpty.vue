<script setup lang="ts">
/**
 * 空状态。Aura 禁止在 chrome 里放插画与装饰图形 —— 这里只用「柔和底方块 + 线性图标」，
 * 标题走分节尺度（18px / 600），不抢页标题的位置。
 */
import UiIcon from './UiIcon.vue'
import type { IconName } from './icons'

withDefaults(
  defineProps<{ title: string; description?: string; icon?: IconName; compact?: boolean }>(),
  { icon: 'inbox' }
)
</script>

<template>
  <div class="ui-empty" :class="{ compact }">
    <div class="art">
      <UiIcon :name="icon" />
    </div>
    <h2 class="title">{{ title }}</h2>
    <p v-if="description" class="desc">{{ description }}</p>
    <div v-if="$slots.default" class="actions"><slot /></div>
  </div>
</template>

<style scoped>
.ui-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 48px 24px;
  text-align: center;
}

.ui-empty.compact {
  padding: 24px 16px;
}

/* 32×32 图标砖 + 8px 圆角：Aura 里用于统计卡与空状态的统一容器 */
.art {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 48px;
  height: 48px;
  margin-bottom: 8px;
  border-radius: var(--r-inner);
  background: var(--surface-inset);
  color: var(--text-tertiary);
  font-size: 20px;
}

.compact .art {
  width: 36px;
  height: 36px;
  font-size: 16px;
}

.title {
  font-size: 16px;
  font-weight: 600;
  line-height: 1.3;
  color: var(--text-primary);
}

.compact .title {
  font-size: 13px;
}

.desc {
  max-width: 420px;
  margin: 0;
  font-size: 13px;
  line-height: 1.5;
  color: var(--text-secondary);
}

.compact .desc {
  font-size: 12px;
}

.actions {
  margin-top: 8px;
}
</style>
