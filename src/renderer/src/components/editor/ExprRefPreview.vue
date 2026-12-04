<script setup lang="ts">
/**
 * 输入框/脚本编辑器下方的引用数据预览：
 * - 文本框模式（默认）：值里写了 `{{run.x.y}}` / `{{input.x.y}}` 时，小字号显示该引用在
 *   最近一次测试运行里的实际数据，并可一键复制完整值；
 * - 脚本模式（bare）：数据加工流里直接写 `run.x.y` / `input.x.y`（无双花括号），同样预览。
 *
 * 仅编排上下文（?project=&node= 进入）且有引用时渲染；取值语义与引擎 runner 对齐。
 * 多个引用逐行显示；找不到的字段标黄提示，避免带着错误引用去发请求。
 */
import UiIconButton from '@/ui/UiIconButton.vue'
import { useI18n } from 'vue-i18n'
import { api } from '@/lib/api'
import { typeLabelOf } from '@/lib/expr-drop'
import { findWorkflowContext, fullText, loadInputPort, pickPath, previewText } from '@/lib/upstream-refs'

const props = defineProps<{
  /** 当前值（用于提取其中的引用表达式） */
  value: string
  projectId?: string
  nodeKey?: string
  /** 所属工作流：无编排上下文时反查它被哪个项目引用，独立编辑器也能预览 */
  workflowId?: string
  /** 显示在独立变量区域中的来源名称 */
  label?: string
  /** 脚本模式：匹配裸 input.x.y 引用（数据加工流 Monaco 里拖入的形式） */
  bare?: boolean
}>()

const { t } = useI18n()

/**
 * 文本框：{{run.x.y}} / {{input.x.y}}；脚本：run.x.y / input.x.y
 * （至少一级属性，避免把单词 input 误判）。两个根都用同一份预览数据取值：
 * 编排上下文里目标节点的上游数据，恰好既是它的 run，也是它所在工作流的 input。
 */
const EXPR_RE = /\{\{\s*((?:run|input)(?:\.[A-Za-z0-9_$]+)*)\s*\}\}/g
const BARE_RE = /\b(?:run|input)(?:\.[A-Za-z0-9_$]+)+\b/g

/** 值里出现的全部引用路径（去重，保持出现顺序） */
const refPaths = computed(() => {
  if (!props.value) return []
  const found: string[] = []
  const re = props.bare ? BARE_RE : EXPR_RE
  const group = props.bare ? 0 : 1
  for (const match of props.value.matchAll(re)) found.push(match[group])
  return [...new Set(found)]
})

type PortState =
  | 'idle'
  | 'loading'
  | 'no-upstream'
  | 'no-run'
  | 'no-project'
  | 'error'
  | 'ok'
const portState = ref<PortState>('idle')
/** 预览数据源：显式编排上下文，或按 workflowId 反查到的项目节点 */
const ctx = ref<{ projectId: string; nodeKey: string } | null>(null)
const inputData = ref<unknown>(null)
/** 上游完整输出（按端口展开）：input 端口取不到时的回退数据源 */
const fullOutput = ref<Record<string, unknown>>({})
/** 当前连线实际选中的上游端口名 */
const inputPortKey = ref<string | undefined>(undefined)
const copiedPath = ref('')
let copyTimer: ReturnType<typeof setTimeout> | undefined

async function reload(): Promise<void> {
  try {
    await reloadInner()
  } catch (error) {
    // 兜底：任何取数异常都以提示呈现，绝不让预览静默消失
    console.error('[expr-preview] 加载失败', error)
    portState.value = 'error'
  }
}

async function reloadInner(): Promise<void> {
  if (!refPaths.value.length) {
    portState.value = 'idle'
    return
  }
  if (props.projectId && props.nodeKey) {
    ctx.value = { projectId: props.projectId, nodeKey: props.nodeKey }
  } else if (props.workflowId) {
    ctx.value = await findWorkflowContext(props.workflowId)
    if (!ctx.value) {
      portState.value = 'no-project'
      return
    }
  } else {
    ctx.value = null
    portState.value = 'idle'
    return
  }
  portState.value = 'loading'
  const result = await loadInputPort(ctx.value.projectId, ctx.value.nodeKey)
  if (result.status === 'ok') {
    inputData.value = result.input
    fullOutput.value = result.fullOutput
    inputPortKey.value = result.inputPortKey
    portState.value = 'ok'
  } else {
    portState.value = result.status
  }
}

watch(
  () => [props.projectId, props.nodeKey, props.workflowId, refPaths.value.length],
  () => void reload(),
  { immediate: true }
)

interface Resolved {
  path: string
  found: boolean
  /** 值是否来自引擎装配的 input 端口；false = 从上游完整输出回退命中 */
  fromInputPort: boolean
  /** 回退命中时值所在的上游端口名（用于连线修正提示） */
  viaPort?: string
  /** 回退命中但连线端口不对：运行时将取空，需要用户改连线 */
  warn?: string
  /** 变量类型标签（object / array / string / number / boolean / 空） */
  typeLabel: string
  /** 单行摘要（截断） */
  text: string
  /** 完整值（复制与悬浮提示用） */
  full: string
}

/** 路径在上游完整输出里命中的最外层端口名：body.data → body */
function portOfPath(path: string, output: Record<string, unknown>): string | undefined {
  const segments = path.split('.').slice(1)
  for (let i = 1; i <= segments.length; i++) {
    const candidate = segments.slice(0, i).join('.')
    if (candidate in output) return candidate
  }
  return undefined
}

const resolvedList = computed<Resolved[]>(() => {
  if (portState.value !== 'ok') return []
  return refPaths.value.map((path) => {
    const value = pickPath(inputData.value, path)
    if (value !== undefined) {
      return {
        path,
        found: true,
        fromInputPort: true,
        typeLabel: typeLabelOf(value),
        text: previewText(value),
        full: fullText(value)
      }
    }
    // input 端口没有：回退到上游完整输出找。引擎的模板替换有同样的兜底
    // （见 RunContext.inputFallbacks），所以这里找到的值运行时也取得到，只是
    // input 本身被连线收窄了，值得提一句。
    const alt = pickPath(fullOutput.value, path)
    const viaPort = alt !== undefined ? portOfPath(path, fullOutput.value) : undefined
    return {
      path,
      found: alt !== undefined,
      fromInputPort: false,
      viaPort,
      warn:
        alt !== undefined
          ? t('editor.upstream.expr.viaPortWarn', { port: inputPortKey.value ?? t('editor.upstream.expr.noPort'), via: viaPort ?? '?' })
          : undefined,
      typeLabel: alt !== undefined ? typeLabelOf(alt) : '',
      text: alt !== undefined ? previewText(alt) : t('editor.upstream.expr.notFound'),
      full: alt !== undefined ? fullText(alt) : ''
    }
  })
})

async function copy(item: Resolved): Promise<void> {
  try {
    // 必须走主进程通道：Electron 44 已移除渲染进程剪贴板，navigator.clipboard 会静默失效
    await api.clipboard.writeText(item.full)
    copiedPath.value = item.path
    clearTimeout(copyTimer)
    copyTimer = setTimeout(() => (copiedPath.value = ''), 1200)
  } catch {
    /* 剪贴板不可用时静默失败：预览文本仍可手动选中 */
  }
}
</script>

<template>
  <div v-if="refPaths.length && (ctx || portState === 'no-project')" class="mt-[4px] flex flex-col gap-[2px]">
    <div v-if="label" class="source-label">{{ label }}</div>
    <template v-if="portState === 'ok'">
      <div v-for="item in resolvedList" :key="item.path" class="flex min-w-0 flex-col gap-[2px]">
        <div class="flex min-w-0 items-center gap-[var(--pad-chip)] text-[11px] leading-[1.5] text-3">
          <span v-if="bare" class="mono max-w-[45%] flex-none overflow-hidden text-ellipsis whitespace-nowrap text-2">{{ item.path }}</span>
          <span v-else class="mono max-w-[45%] flex-none overflow-hidden text-ellipsis whitespace-nowrap text-2">&#123;&#123;{{ item.path }}&#125;&#125;</span>
          <span v-if="item.found" class="flex-none rounded-[var(--r-xs)] bg-subtle px-[4px] text-[11px] leading-[1.5] text-3">{{ item.typeLabel }}</span>
          <span class="flex-none text-3">→</span>
          <span
            class="min-w-0 flex-1 cursor-text overflow-hidden text-ellipsis whitespace-nowrap"
            :class="!item.found && 'text-[var(--state-warning)]'"
            :title="item.found && item.full.length <= 120 ? item.full : undefined"
          >{{ item.text }}</span>
          <UiIconButton
            v-if="item.found"
            :icon="copiedPath === item.path ? 'check' : 'copy'"
            size="xs"
            variant="ghost"
            :icon-size="10"
            :title="t('editor.upstream.expr.copyValue', { path: item.path })"
            @click="copy(item)"
          />
        </div>
        <p v-if="item.warn" class="m-0 text-[11px] leading-[1.5] text-[var(--state-warning)]">{{ item.warn }}</p>
      </div>
    </template>

    <p v-else-if="portState === 'no-upstream'" class="m-0 text-[11px] leading-[1.5] text-3">
      {{ t('editor.upstream.expr.noUpstream') }}
    </p>

    <p v-else-if="portState === 'no-run'" class="m-0 text-[11px] leading-[1.5] text-3">
      {{ t('editor.upstream.expr.noRun') }}
    </p>

    <p v-else-if="portState === 'no-project'" class="m-0 text-[11px] leading-[1.5] text-3">
      {{ t('editor.upstream.expr.noProject') }}
    </p>

    <p v-else-if="portState === 'error'" class="m-0 text-[11px] leading-[1.5] text-3">
      {{ t('editor.upstream.expr.loadFailed') }}
    </p>
  </div>
</template>
