<script setup lang="ts">
import type { RunSample } from '@shared/types'
import { formatMemory } from '@/lib/format'
import { useI18n } from 'vue-i18n'

const props = defineProps<{
  samples: RunSample[]
  peak?: number | null
}>()

const { t } = useI18n()

const CHART_W = 100
const CHART_H = 32
const PAD = 2

/**
 * 曲线按「本次采样的最小/最大值」归一化，而不是从 0 起：
 * 一次运行的常驻内存通常在 200–400MB 之间，从 0 起画只会得到一条贴在顶部的直线，
 * 看不出内存爬升（而这正是排查泄漏时要看的东西）。
 */
const shape = computed(() => {
  const points = props.samples
  if (points.length < 2) return null
  const values = points.map((item) => item.memoryMb)
  const rawMin = Math.min(...values)
  const rawMax = Math.max(...values)
  // 至少留 10MB 的纵向跨度，避免 1–2MB 的抖动被放大成剧烈波动
  const min = Math.min(rawMin, rawMax - 10)
  const max = rawMax
  const span = Math.max(1, max - min)
  const step = (CHART_W - PAD * 2) / (points.length - 1)

  const coords = values.map((value, index) => {
    const x = PAD + index * step
    const y = CHART_H - PAD - ((value - min) / span) * (CHART_H - PAD * 2)
    return { x, y }
  })

  const line = coords.map((point) => `${point.x.toFixed(2)},${point.y.toFixed(2)}`).join(' ')
  const area = `M ${PAD},${CHART_H - PAD} L ${coords
    .map((point) => `${point.x.toFixed(2)},${point.y.toFixed(2)}`)
    .join(' L ')} L ${CHART_W - PAD},${CHART_H - PAD} Z`

  return { line, area, min: rawMin, max: rawMax, first: values[0], last: values[values.length - 1] }
})
</script>

<template>
  <section class="chart-block">
    <div class="chart-head">
      <h4 class="block-title">{{ t('logs.chart.title') }}</h4>
      <span v-if="shape" class="mono peak">
        {{ t('logs.chart.peak', { value: formatMemory(peak ?? shape.max) }) }}
      </span>
    </div>

    <template v-if="shape">
      <svg
        class="chart"
        :viewBox="`0 0 ${CHART_W} ${CHART_H}`"
        preserveAspectRatio="none"
        role="img"
        :aria-label="t('logs.chart.ariaLabel')"
      >
        <defs>
          <linearGradient id="mem-fill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="var(--accent)" stop-opacity="0.28" />
            <stop offset="100%" stop-color="var(--accent)" stop-opacity="0.02" />
          </linearGradient>
        </defs>
        <line
          v-for="ratio in [0.25, 0.5, 0.75]"
          :key="ratio"
          :x1="0"
          :x2="CHART_W"
          :y1="CHART_H * ratio"
          :y2="CHART_H * ratio"
          class="grid"
        />
        <path :d="shape.area" fill="url(#mem-fill)" />
        <polyline :points="shape.line" class="line" />
      </svg>
      <div class="chart-foot">
        <span class="mono">
          {{ t('logs.chart.start', { value: formatMemory(shape.first) }) }}
        </span>
        <span class="mono">{{ t('logs.chart.samples', { count: samples.length }) }}</span>
        <span class="mono">{{ t('logs.chart.end', { value: formatMemory(shape.last) }) }}</span>
      </div>
    </template>
    <p v-else class="chart-empty">{{ t('logs.chart.empty') }}</p>
  </section>
</template>

<style scoped>
.chart-block {
  margin-top: 16px;
}

.chart-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}

.peak {
  font-size: 11px;
  color: var(--text-secondary);
}

.chart {
  width: 100%;
  height: 72px;
  margin-top: 6px;
  border: 1px solid var(--border-subtle);
  border-radius: 8px;
  background: var(--surface-sunken);
}

.grid {
  stroke: var(--border-subtle);
  stroke-width: 0.3;
  vector-effect: non-scaling-stroke;
}

.line {
  fill: none;
  stroke: var(--accent);
  stroke-width: 1.4;
  stroke-linejoin: round;
  stroke-linecap: round;
  vector-effect: non-scaling-stroke;
}

.chart-foot {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  margin-top: 4px;
  font-size: 11px;
  color: var(--text-tertiary);
}

.chart-empty {
  margin: 8px 0 0;
  font-size: 11px;
  color: var(--text-tertiary);
}
</style>
