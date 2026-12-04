<script setup lang="ts">
/**
 * HTTP 编辑器「缓存数据」栏（响应缓存 http_cache 的只读展示）。
 *
 * 从 HttpEditor 拆出的独立子组件：编辑器主文件过大时语言服务的类型
 * 实例化会进入损坏状态（对 config.xxx 全量误报 2339），拆出后两边的
 * 类型图都变小；同时缓存栏自成边界 —— 列表/匹配/诊断/删除都在这里。
 *
 * props.config 传编辑器的 reactive 代理，属性读取实时联动。
 * 写入/失效完全由执行器按请求语义管理，这里只做展示、删除与自诊断。
 */
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { HttpCacheRecord } from '@shared/types'
import type { HttpRequestConfig } from '@shared/http-config'
import JsonTree from '@/components/common/JsonTree.vue'
import UiIcon from '@/ui/UiIcon.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import { useUiStore } from '@/stores/ui'
import { api } from '@/lib/api'
import { formatRelative } from '@/lib/format'

const props = defineProps<{
  /** 编辑器的 reactive 配置代理：读 method/url/cacheKey/cacheVar/saveToFile/outputMappings */
  config: HttpRequestConfig
  /** 最近一次发送的响应状态；null = 还没有发送过 */
  status: number | null
  /** 最近一次发送是否失败（网络错误等，无有效状态） */
  hasError: boolean
}>()

const ui = useUiStore()
const { t } = useI18n()

const cacheRecords = ref<HttpCacheRecord[]>([])

/** 主进程 http_cache 表全量列表（只读：写入/失效由执行器按请求语义管理） */
async function loadCache(): Promise<void> {
  if (!props.config.cacheEnabled) {
    cacheRecords.value = []
    return
  }
  cacheRecords.value = (await api.http.cacheList().catch(() => [])) as HttpCacheRecord[]
}

/** 删除单条缓存：注意「写通」语义——删除后下一次运行直连，成功后又会重新写入缓存 */
async function removeCache(record: HttpCacheRecord): Promise<void> {
  try {
    await api.http.cacheRemove(record.key)
  } catch (error) {
    // 不吞错：通道缺失（主进程未重启）等静默失败必须让用户看见
    ui.toast(
      t('editor.http.cacheRemoveFailed'),
      'danger',
      error instanceof Error ? error.message : String(error)
    )
    return
  }
  await loadCache()
  // 复核：记录仍在列表 = 删除没落到库里（典型：主进程未重启，新通道未注册）
  if (cacheRecords.value.some((item) => item.key === record.key)) {
    ui.toast(t('editor.http.cacheRemoveFailed'), 'warning', t('editor.http.cacheRemoveStaleHint'))
    return
  }
  ui.toast(t('editor.http.cacheRemoved'), 'neutral', t('editor.http.cacheRemovedHint'))
}

/**
 * 当前请求能复用的缓存条目。缓存键在运行期才最终确定（模板变量、请求前后脚本
 * 都会改写 body），编辑器侧做**尽力对齐**：
 *  - 显式存储 key 精确匹配（与执行器的 `key:` 前缀一致）；
 *  - 自动键按「方法 + URL」对齐；URL 带模板变量时，库里存的是运行期解析后的地址，
 *    全等必然失配 —— 退化为「模板尾巴」匹配（取最后一个 }} 之后的静态部分做包含判断）。
 */
const cacheMatches = computed(() => {
  const custom = props.config.cacheKey.trim()
  if (custom) return cacheRecords.value.filter((record) => record.key === `key:${custom}`)
  return cacheRecords.value.filter(
    (record) =>
      record.method === props.config.method && urlLooseMatch(props.config.url, record.url)
  )
})

function urlLooseMatch(configUrl: string, recordUrl: string): boolean {
  if (recordUrl === configUrl) return true
  if (!configUrl.includes('{{')) return false
  const tail = (configUrl.split('}}').pop() ?? '').trim()
  return tail.length > 1 && recordUrl.includes(tail)
}

/** 缓存栏元信息行展示的存储 key：显式 key 去掉前缀原样显示；自动键显示 sha1 前 8 位 */
function keyLabel(key: string): string {
  return key.startsWith('key:') ? key.slice(4) : `${key.slice(0, 8)}…`
}

/**
 * 栏内常驻提示：把「为什么没写进去 / 怎么确认命中」直接说清楚，
 * 不用再去翻运行日志 —— 这三个原因覆盖了缓存不生效的全部情况。
 */
const cacheHints = computed(() => {
  const hints: string[] = []
  if (props.config.saveToFile) hints.push(t('editor.http.cacheHintFile'))
  if (props.config.cacheVar)
    hints.push(t('editor.http.cacheHintVar', { name: props.config.cacheVar }))
  hints.push(t('editor.http.cacheHintHit'))
  return hints
})

/**
 * 自诊断：缓存开着却没写进去时，给出**当前可判定的具体原因**（按优先级取第一条）。
 *  - 「保存到文件」互斥；
 *  - 上次发送的响应状态非 2xx/3xx（失败响应不缓存）；
 *  - 缓存变量不在输出顶层键里（输出 = status/body/headers/cookies/raw + 映射键）；
 *  - 旧命名缓存（映射/缓存变量改名不追溯旧记录，命中时下游拿到旧端口名）。
 */
const cacheDiagnosis = computed(() => {
  const config = props.config
  if (!config.cacheEnabled) return ''
  if (config.saveToFile) return t('editor.http.cacheHintFile')
  if (props.status !== null && !props.hasError) {
    if (props.status < 200 || props.status >= 400) {
      return t('editor.http.cacheDiagStatus', { status: props.status })
    }
  }
  // 缓存变量检查与「是否显式存储 key」无关——键决定存哪，变量决定存什么，两者独立
  if (config.cacheVar) {
    const known = [
      'status',
      'body',
      'headers',
      'cookies',
      'raw',
      ...config.outputMappings.map((mapping) => mapping.key.trim()).filter(Boolean)
    ]
    if (!known.includes(config.cacheVar)) {
      return t('editor.http.cacheDiagVar', { name: config.cacheVar, keys: known.join('、') })
    }
  }
  // 旧命名检测：缓存是写入那一刻的快照，映射/缓存变量改名不会追溯旧记录——
  // 命中时返回的是旧端口名，下游按新名取值会落空，需删旧记录重新生成
  const expectKeys = config.cacheVar
    ? [config.cacheVar]
    : config.outputMappings.map((mapping) => mapping.key.trim()).filter(Boolean)
  if (expectKeys.length) {
    for (const record of cacheMatches.value) {
      const outKeys = Object.keys(record.output ?? {})
      if (outKeys.length && !outKeys.some((k) => expectKeys.includes(k))) {
        return t('editor.http.cacheDiagStale', { keys: outKeys.join('、'), expect: expectKeys.join('、') })
      }
    }
  }
  return ''
})

// 配置变化（开关/存储 key/方法/URL）即刷新列表；挂载时立即拉一次
watch(
  () => [props.config.cacheEnabled, props.config.cacheKey, props.config.method, props.config.url],
  () => void loadCache(),
  { immediate: true }
)

/** 供父组件在「发送」结束后主动刷新（运行可能刚写入/续期了缓存） */
defineExpose({ refresh: loadCache })
</script>

<template>
  <!-- 橙黄标题提示「这是上次存的数据」 -->
  <div
    class="flex flex-col gap-[var(--pad-chip)] rounded-[var(--r-inner)] bg-recessed px-[var(--pad-panel-sm)] py-[9px] [border:1px_solid_var(--border-subtle)]">
    <div class="flex items-center gap-[var(--pad-chip)]">
      <span class="flex flex-1 items-center gap-[5px] text-[11px] font-600 text-[var(--state-warning-text)]">
        <UiIcon name="database" />
        {{ t('editor.http.cacheTitle') }}
      </span>
      <span v-if="cacheMatches.length" class="font-[var(--font-mono)] text-[11px] text-3">
        {{ cacheMatches.length }}
      </span>
      <UiIconButton icon="refresh" size="xs" variant="ghost" :title="t('editor.http.cacheRefresh')"
        @click="loadCache" />
    </div>

    <template v-if="cacheMatches.length">
      <div v-for="record in cacheMatches" :key="record.key"
      class="flex flex-col gap-[4px] rounded-[var(--r-field)] bg-surface p-[8px] [border:1px_solid_var(--border-subtle)]">
      <div class="flex items-center gap-[8px] text-[11px] text-2">
        <span class="flex-none font-[var(--font-mono)] font-600">{{ record.method }}</span>
        <span class="min-w-0 flex-1 truncate font-[var(--font-mono)] text-3" :title="record.url">
          {{ record.url }}
        </span>
        <span
          class="flex-none max-w-[110px] truncate font-[var(--font-mono)] text-3"
          :title="`${t('editor.http.cacheKeyLabel')}：${record.key}`"
        >
          {{ keyLabel(record.key) }}
        </span>
        <span class="flex-none tabular text-3">
          {{ t('editor.http.cacheAt', { time: formatRelative(record.createdAt) }) }}
        </span>
        <span class="flex-none tabular"
          :class="record.expiresAt ? 'text-3' : 'text-[var(--state-warning-text)]'">
          {{
            record.expiresAt
              ? t('editor.http.cacheExpiresIn', { time: formatRelative(new Date(record.expiresAt).toISOString()) })
              : t('editor.http.cacheNeverExpires')
          }}
        </span>
        <UiIconButton icon="times" size="xs" variant="ghost" class="flex-none"
          :title="t('editor.http.cacheDelete')" @click="removeCache(record)" />
      </div>
      <div
        class="max-h-[160px] overflow-auto rounded-[var(--r-field)] bg-surface p-[var(--pad-chip)] [border:1px_solid_var(--border-subtle)]">
        <JsonTree :data="record.output" :expand-depth="1" />
      </div>
      </div>
    </template>

    <p v-else class="m-0 text-[11px] leading-[1.5] text-3">
      {{ t('editor.http.cacheEmpty') }}
    </p>

    <!-- 自诊断：缓存开着却没写进去时，橙黄字给出具体原因 -->
    <p v-if="cacheDiagnosis"
      class="m-0 rounded-[var(--r-field)] bg-[var(--state-warning-tint)] px-[8px] py-[var(--pad-chip)] text-[11px] leading-[1.5] text-[var(--state-warning-text)]">
      {{ cacheDiagnosis }}
    </p>

    <!-- 常驻提示：写入条件与命中验证，不用翻运行日志 -->
    <ul class="m-0 flex list-none flex-col gap-[2px] p-0">
      <li v-for="hint in cacheHints" :key="hint" class="text-[11px] leading-[1.5] text-3">
        · {{ hint }}
      </li>
    </ul>
  </div>
</template>
