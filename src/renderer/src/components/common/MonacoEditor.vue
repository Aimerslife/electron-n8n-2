<script setup lang="ts">
/**
 * Monaco 封装（**懒加载**）。
 *
 * 为什么必须懒加载：monaco 的 ESM 核心约 5MB，如果被编辑器路由静态引入，
 * 首屏就要等它读完并解析（实测在装有机上把首帧拖到 6s+，违反冷启动 ≤3s 的要求）。
 * 因此这里用动态 import 把它推到挂载之后，先渲染轻量占位。
 *
 * 设计取舍：语法高亮刻意保持「近单色」—— 注释灰斜体、关键字加粗白、字符串次级灰，
 * 让代码区仍然属于黑白骨架，而不是在界面里开一块彩色的洞。
 */
import { onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import type * as Monaco from 'monaco-editor/editor/editor.api'
import { isDark } from '@/design/theme'
import UiIcon from '@/ui/UiIcon.vue'

const props = withDefaults(
  defineProps<{
    modelValue: string
    language?: string
    readonly?: boolean
    minimap?: boolean
    wordWrap?: boolean
    fontSize?: number
  }>(),
  { language: 'javascript', minimap: false, wordWrap: true, fontSize: 12.5 }
)

const emit = defineEmits<{ 'update:modelValue': [value: string] }>()

const container = ref<HTMLElement | null>(null)
const ready = ref(false)
const editor = shallowRef<Monaco.editor.IStandaloneCodeEditor | null>(null)

let monacoRef: typeof Monaco | null = null
let loading: Promise<typeof Monaco> | null = null
let applyingExternal = false

function themeName(): string {
  return isDark.value ? 'flowpilot-dark' : 'flowpilot-light'
}

function defineThemes(monaco: typeof Monaco): void {
  monaco.editor.defineTheme('flowpilot-dark', {
    base: 'vs-dark',
    inherit: true,
    rules: [
      { token: 'comment', foreground: '6b6b6b', fontStyle: 'italic' },
      { token: 'keyword', foreground: 'ffffff', fontStyle: 'bold' },
      { token: 'string', foreground: '9a9a9a' },
      { token: 'number', foreground: 'ffffff' },
      { token: 'type', foreground: 'e6e6e6' },
      { token: 'delimiter', foreground: 'afafaf' }
    ],
    colors: {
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
      'editorOverviewRuler.border': '#00000000'
    }
  })

  monaco.editor.defineTheme('flowpilot-light', {
    base: 'vs',
    inherit: true,
    rules: [
      { token: 'comment', foreground: 'afafaf', fontStyle: 'italic' },
      { token: 'keyword', foreground: '000000', fontStyle: 'bold' },
      { token: 'string', foreground: '4b4b4b' },
      { token: 'number', foreground: '000000' },
      { token: 'type', foreground: '000000' },
      { token: 'delimiter', foreground: '4b4b4b' }
    ],
    colors: {
      'editor.background': '#ffffff',
      'editor.foreground': '#000000',
      'editorLineNumber.foreground': '#c9c9c9',
      'editorLineNumber.activeForeground': '#4b4b4b',
      'editor.selectionBackground': '#e2e2e2',
      'editor.lineHighlightBackground': '#f7f7f7',
      'editorCursor.foreground': '#000000',
      'editorIndentGuide.background1': '#efefef',
      'editorWidget.background': '#ffffff',
      'editorWidget.border': '#e2e2e2'
    }
  })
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
    await import('monaco-editor/basic-languages/monaco.contribution')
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

watch(isDark, () => {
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
</script>

<template>
  <div class="monaco-wrap">
    <div ref="container" class="monaco-host" />
    <div v-if="!ready" class="monaco-loading">
      <UiIcon name="spinner" class="spin" />
      <span>编辑器加载中…</span>
    </div>
  </div>
</template>

<style scoped>
.monaco-wrap {
  position: relative;
  width: 100%;
  height: 100%;
  min-height: 0;
  background: var(--surface-panel);
}

.monaco-host {
  width: 100%;
  height: 100%;
  min-height: 0;
}

.monaco-loading {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  background: var(--surface-panel);
  color: var(--text-tertiary);
  font-size: 11px;
}

.spin {
  animation: monaco-spin 0.9s linear infinite;
}

@keyframes monaco-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
