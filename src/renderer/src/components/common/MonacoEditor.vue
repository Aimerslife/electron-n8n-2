<script setup lang="ts">
/**
 * Monaco 封装（**懒加载**）。
 *
 * 为什么必须懒加载：monaco 的 ESM 核心约 5MB，如果被编辑器路由静态引入，
 * 首屏就要等它读完并解析（实测在装有机上把首帧拖到 6s+，违反冷启动 ≤3s 的要求）。
 * 因此这里用动态 import 把它推到挂载之后，先渲染轻量占位。
 *
 * 配色分两档（`syntax` prop）：
 * - mono（默认）：注释灰斜体、关键字加粗白、字符串次级灰，让代码区仍属于黑白骨架，
 *   适合「生成源码预览」这类只读辅助块，不抢视觉重心；
 * - color：完整的 JS/TS 语义配色（关键字蓝、字符串绿、数字橙、类型青…），
 *   给数据加工这类需要长时间书写脚本的编辑器用，靠色相而非字重分辨结构。
 */
import { onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type * as Monaco from 'monaco-editor/editor/editor.api'
import { isDark } from '@/design/theme'
import { registerMonacoInserter, releaseMonacoInserter } from '@/lib/expr-drop'
import UiIcon from '@/ui/UiIcon.vue'

const { t } = useI18n()

const props = withDefaults(
  defineProps<{
    modelValue: string
    language?: string
    readonly?: boolean
    minimap?: boolean
    wordWrap?: boolean
    fontSize?: number
    /** mono = 近单色（只读预览）；color = 语义着色（脚本编辑） */
    syntax?: 'mono' | 'color'
  }>(),
  { language: 'javascript', minimap: false, wordWrap: true, fontSize: 12.5, syntax: 'mono' }
)

const emit = defineEmits<{ 'update:modelValue': [value: string] }>()

const container = ref<HTMLElement | null>(null)
const ready = ref(false)
const editor = shallowRef<Monaco.editor.IStandaloneCodeEditor | null>(null)

let monacoRef: typeof Monaco | null = null
let loading: Promise<typeof Monaco> | null = null
let applyingExternal = false

type Mode = 'dark' | 'light'

/** 外壳配色：两档语法主题共用，保证代码区在不同调档下仍是同一块 surface */
const SHELL_COLORS: Record<Mode, Record<string, string>> = {
  dark: {
    'editor.background': '#0d0d0d',
    'editor.foreground': '#ffffff',
    'editorLineNumber.foreground': '#404040',
    'editorLineNumber.activeForeground': '#afafaf',
    'editor.selectionBackground': '#2a2a2a',
    'editor.inactiveSelectionBackground': '#1f1f1f',
    'editor.lineHighlightBackground': '#161616',
    'editorCursor.foreground': '#ffffff',
    'editorIndentGuide.background1': '#262626',
    'editorIndentGuide.activeBackground1': '#3d3d3d',
    'editorGutter.background': '#0d0d0d',
    'editorWidget.background': '#0d0d0d',
    'editorWidget.border': '#262626',
    'scrollbarSlider.background': '#262626aa',
    'scrollbarSlider.hoverBackground': '#3d3d3daa',
    'editorOverviewRuler.border': '#00000000',
    'editorBracketMatch.background': '#ffffff14',
    'editorBracketMatch.border': '#ffffff33'
  },
  light: {
    'editor.background': '#ffffff',
    'editor.foreground': '#000000',
    'editorLineNumber.foreground': '#c9c9c9',
    'editorLineNumber.activeForeground': '#4b4b4b',
    'editor.selectionBackground': '#e2e2e2',
    'editor.lineHighlightBackground': '#f7f7f7',
    'editorCursor.foreground': '#000000',
    'editorIndentGuide.background1': '#efefef',
    'editorWidget.background': '#ffffff',
    'editorWidget.border': '#e2e2e2',
    'editorBracketMatch.background': '#0000000f',
    'editorBracketMatch.border': '#00000026'
  }
}

/**
 * 近单色：只靠字重与灰度分层。
 * 字色仍沿用原来的取值，保证「生成源码」等只读块外观零变化。
 */
const MONO_RULES: Record<Mode, Monaco.editor.ITokenThemeRule[]> = {
  dark: [
    { token: 'comment', foreground: '6b6b6b', fontStyle: 'italic' },
    { token: 'keyword', foreground: 'ffffff', fontStyle: 'bold' },
    { token: 'string', foreground: '9a9a9a' },
    { token: 'number', foreground: 'ffffff' },
    { token: 'type', foreground: 'e6e6e6' },
    { token: 'delimiter', foreground: 'afafaf' }
  ],
  light: [
    { token: 'comment', foreground: 'afafaf', fontStyle: 'italic' },
    { token: 'keyword', foreground: '000000', fontStyle: 'bold' },
    { token: 'string', foreground: '4b4b4b' },
    { token: 'number', foreground: '000000' },
    { token: 'type', foreground: '000000' },
    { token: 'delimiter', foreground: '4b4b4b' }
  ]
}

/**
 * 语义配色：数据加工脚本用。
 *
 * 规则只覆盖 monaco 内置 JS/TS Monarch 语法**实际产出**的 token 名
 * （comment / keyword / identifier / type.identifier / string / number / regexp /
 *  delimiter / delimiter.bracket / invalid 及其子类），没有 operator、function、tag 这些
 * ——基础语法不做语义分析，函数名与变量名同为 identifier，多写规则只是不会生效的死配置。
 * 子类（number.hex、string.escape…）不必逐条列：theme 规则按前缀匹配，`number` 已覆盖。
 */
const CODE_RULES: Record<Mode, Monaco.editor.ITokenThemeRule[]> = {
  dark: [
    { token: 'comment', foreground: '6b7280', fontStyle: 'italic' },
    { token: 'comment.doc', foreground: '7d8590', fontStyle: 'italic' },
    { token: 'keyword', foreground: '7aa2f7', fontStyle: 'bold' },
    { token: 'keyword.other', foreground: 'bb9af7' },
    { token: 'identifier', foreground: 'c0caf5' },
    { token: 'type.identifier', foreground: '2ac3de' },
    { token: 'string', foreground: '9ece6a' },
    { token: 'string.escape', foreground: '73daca' },
    { token: 'string.invalid', foreground: 'f7768e' },
    { token: 'number', foreground: 'ff9e64' },
    { token: 'regexp', foreground: 'b4f9f8' },
    { token: 'regexp.escape', foreground: '73daca' },
    { token: 'delimiter', foreground: '89ddff' },
    { token: 'delimiter.bracket', foreground: 'a9b1d6' },
    { token: 'invalid', foreground: 'f7768e' }
  ],
  /**
   * 明亮 / chipGray 共用这一档。
   *
   * 白底上「看起来有没有上色」主要由**出现频率最高的 token** 决定，而不是少数几个字面量：
   * 一段 JS 里逗号、括号、点、=> 的个数远超关键字与字符串。所以这里照抄暗色档的色相分工，
   * 关键是给 delimiter（运算符/标点）也上色（sky），而不是像上一版那样留灰；
   * 同时把字面量从 GitHub 深色档（#0550ae 深蓝、#116329 墨绿、#953800 棕）提到 600/700 级饱和色
   * ——那三个亮度够、彩度太低，在白底上都读成近黑。换后每个 token 白底对比度仍 ≥ 4.8:1。
   */
  light: [
    { token: 'comment', foreground: '6e7781', fontStyle: 'italic' },
    { token: 'comment.doc', foreground: '57606a', fontStyle: 'italic' },
    { token: 'keyword', foreground: '1d4ed8', fontStyle: 'bold' },
    { token: 'keyword.other', foreground: '7e22ce' },
    { token: 'identifier', foreground: '1f2328' },
    { token: 'type.identifier', foreground: '0f766e' },
    { token: 'string', foreground: '15803d' },
    { token: 'string.escape', foreground: '0770a8' },
    { token: 'string.invalid', foreground: 'cf222e', fontStyle: 'underline' },
    { token: 'number', foreground: 'c2410c' },
    { token: 'regexp', foreground: '0f766e' },
    { token: 'regexp.escape', foreground: '0770a8' },
    { token: 'delimiter', foreground: '0369a1' },
    { token: 'delimiter.bracket', foreground: '64748b' },
    { token: 'invalid', foreground: 'cf222e', fontStyle: 'underline' }
  ]
}

/** 主题名与 `syntax` 一一对应：mono 保持原名，color 追加 -code 后缀 */
function themeName(): string {
  return `flowpilot-${isDark.value ? 'dark' : 'light'}${props.syntax === 'color' ? '-code' : ''}`
}

function defineThemes(monaco: typeof Monaco): void {
  const modes: Mode[] = ['dark', 'light']
  for (const mode of modes) {
    const base = mode === 'dark' ? 'vs-dark' : 'vs'
    monaco.editor.defineTheme(`flowpilot-${mode}`, {
      base,
      inherit: true,
      rules: MONO_RULES[mode],
      colors: SHELL_COLORS[mode]
    })
    monaco.editor.defineTheme(`flowpilot-${mode}-code`, {
      base,
      inherit: true,
      rules: CODE_RULES[mode],
      colors: SHELL_COLORS[mode]
    })
  }
}

async function loadMonaco(): Promise<typeof Monaco> {
  if (monacoRef) return monacoRef
  if (loading) return loading

  loading = (async () => {
    const [api, workerModule] = await Promise.all([
      import('monaco-editor/editor/editor.api'),
      import('monaco-editor/editor/editor.worker?worker')
    ])
    const EditorWorker = workerModule.default
    ;(self as unknown as { MonacoEnvironment?: unknown }).MonacoEnvironment = {
      getWorker: () => new EditorWorker()
    }
    // 不用 editor.main 全量入口：它静态引入 160 个模块——80 种语言 monarch、4 个语义服务
    // （css/html/json/typescript，经 ?worker 让 Vite 空产出 4 个 worker chunk 共约 17MB——
    // 运行时 getWorker 恒返基础 worker，语义服务本就从未加载过，砍掉零行为损失）、
    // LSP 客户端与 diff 编辑器（本应用均未使用）。改为手工 contrib 清单（与 main 功能对等）：
    // 编辑功能全集 + 本项目实际使用的 javascript/typescript 两个 monarch 注册。
    await import('@/lib/monaco-editor-contribs')
    defineThemes(api)
    monacoRef = api
    return api
  })()

  return loading
}

onMounted(async () => {
  if (!container.value) return
  const monaco = await loadMonaco()
  // 组件可能在等待期间被卸载
  if (!container.value) return

  editor.value = monaco.editor.create(container.value, {
    value: props.modelValue,
    language: props.language,
    theme: themeName(),
    readOnly: props.readonly,
    // 0.52+ 默认用 EditContext API（native-edit-context div）替代隐藏 textarea 驱动输入，
    // 实测有丢字符竞态：space 的 keydown 偶发被内部 preventDefault（无 keypress/beforeinput），
    // 快速键入/连续编辑时真实键盘同样会中招。关掉回退经典 textarea 输入管线（行为同旧版）。
    editContext: false,
    automaticLayout: true,
    minimap: { enabled: props.minimap },
    wordWrap: props.wordWrap ? 'on' : 'off',
    fontSize: props.fontSize,
    fontFamily: "'JetBrains Mono', 'Cascadia Mono', Consolas, monospace",
    lineNumbersMinChars: 3,
    scrollBeyondLastLine: false,
    padding: { top: 10, bottom: 10 },
    renderLineHighlight: 'line',
    smoothScrolling: true,
    tabSize: 2,
    scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10 },
    overviewRulerLanes: 0,
    contextmenu: true,
    fixedOverflowWidgets: true
  })

  editor.value.onDidChangeModelContent(() => {
    if (applyingExternal) return
    emit('update:modelValue', editor.value?.getValue() ?? '')
  })

  ready.value = true
})

watch(
  () => props.modelValue,
  (next) => {
    const current = editor.value?.getValue() ?? ''
    if (next === current) return
    applyingExternal = true
    editor.value?.setValue(next)
    applyingExternal = false
  }
)

// 明暗切换或语法调档变化时都重挂主题；主题在 loadMonaco 里已全部注册，这里只是切换名字
watch([isDark, () => props.syntax], () => {
  if (monacoRef && editor.value) monacoRef.editor.setTheme(themeName())
})

watch(
  () => props.readonly,
  (next) => editor.value?.updateOptions({ readOnly: next })
)

onBeforeUnmount(() => {
  editor.value?.getModel()?.dispose()
  editor.value?.dispose()
  editor.value = null
})

/**
 * 在鼠标坐标处插入文本（上游数据拖拽引用等外部交互用）；
 * 坐标拿不到位置时退到当前光标。只读编辑器拒绝插入。
 */
function insertAt(clientX: number, clientY: number, text: string): boolean {
  const ed = editor.value
  if (!ed || !monacoRef || props.readonly) return false
  const position = ed.getTargetAtClientPoint(clientX, clientY)?.position ?? ed.getPosition()
  if (!position) return false
  const { lineNumber, column } = position
  ed.executeEdits('external-drop', [
    { range: new monacoRef.Range(lineNumber, column, lineNumber, column), text }
  ])
  ed.focus()
  ed.setPosition({ lineNumber, column: column + text.length })
  return true
}

defineExpose({ insertAt })

/*
 * 点击插入（面板字段点击时落点为「最近聚焦的输入目标」）：
 * 本编辑器聚焦时把自己注册为 Monaco 插入目标——在当前光标处插文本；
 * 失焦不改注册（页面上通常只有一个代码编辑器），卸载时注销。
 */
function insertAtCursor(text: string): boolean {
  const ed = editor.value
  if (!ed || !monacoRef || props.readonly) return false
  const position = ed.getPosition()
  if (!position) return false
  const { lineNumber, column } = position
  ed.executeEdits('click-insert', [
    { range: new monacoRef.Range(lineNumber, column, lineNumber, column), text }
  ])
  ed.setPosition({ lineNumber, column: column + text.length })
  return true
}

watch(ready, (ok) => {
  if (ok) registerMonacoInserter(insertAtCursor)
})
onBeforeUnmount(() => {
  releaseMonacoInserter(insertAtCursor)
})
</script>

<template>
  <div class="relative h-full w-full min-h-0 bg-surface">
    <div ref="container" class="h-full w-full min-h-0" />
    <div
      v-if="!ready"
      class="absolute inset-0 flex items-center justify-center gap-[8px] bg-surface text-[11px] text-3"
    >
      <UiIcon name="spinner" class="animate-spin" />
      <span>{{ t('editor.common.editorLoading') }}</span>
    </div>
  </div>
</template>
