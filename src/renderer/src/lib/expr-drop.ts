/**
 * 上游数据引用（n8n 式）的拖拽协议与落点处理。
 *
 * 数据流：上游节点的输出 → 引擎喂给下游节点的 `input` 端口 →
 * 下游文本配置写 `{{run.a.b}}` 引用（脚本里直接 `run.a.b`），
 * 这是「本节点最近的数据」；工作流入参写 `{{input.a.b}}`（全局，循环体内也可用）。
 * 这里提供「把字段拖进输入框自动插入表达式」的通用落点逻辑。
 */
import { PORT_TYPE_LABEL } from '@shared/port'

/** 文本框（URL / 填充值 / Header 值…）插入的表达式形式：{{run.a.b}} */
export const EXPR_MIME = 'application/x-expr'
/** 脚本编辑器插入的引用形式：run.a.b */
export const SCRIPT_EXPR_MIME = 'application/x-script-expr'

export interface UpstreamField {
  /** 引用路径（不含双花括号），如 run.a.b / input.a.b / out.node.a.b */
  path: string
  typeLabel: string
  preview: string
}

/** 值的类型标签（引用预览、拖拽面板共用） */
export function typeLabelOf(value: unknown): string {
  if (value === null || value === undefined) return '空'
  if (Array.isArray(value)) return PORT_TYPE_LABEL.array
  if (typeof value === 'object') return PORT_TYPE_LABEL.object
  if (typeof value === 'string') return PORT_TYPE_LABEL.string
  if (typeof value === 'number') return PORT_TYPE_LABEL.number
  return PORT_TYPE_LABEL.boolean
}

function previewOf(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (Array.isArray(value)) return `[${value.length}]`
  if (typeof value === 'object') {
    const keys = Object.keys(value as Record<string, unknown>)
    return `{${keys.length}}`
  }
  const text = String(value)
  return text.length > 48 ? `${text.slice(0, 48)}…` : text
}

/**
 * 把上游输出拍平成可拖拽的字段行（n8n 的 schema 面板做法）。
 * - 跳过 `__` 开头的旁挂数据（编排执行器会塞 `__steps` 步骤明细）；
 * - 数组只展开前几个元素，深层截断，避免一条大响应把面板撑爆。
 */
export function flattenFields(
  value: unknown,
  prefix = 'run',
  depth = 3,
  max = 60
): UpstreamField[] {
  const rows: UpstreamField[] = [{ path: prefix, typeLabel: typeLabelOf(value), preview: previewOf(value) }]
  walk(value, prefix, depth)
  return rows.slice(0, max)

  function walk(current: unknown, path: string, left: number): void {
    if (rows.length >= max) return
    if (current === null || current === undefined || typeof current !== 'object') return
    if (left <= 0) return

    const entries: Array<[string, unknown]> = Array.isArray(current)
      ? current.slice(0, 5).map((item, index) => [String(index), item])
      : Object.entries(current as Record<string, unknown>).filter(([key]) => !key.startsWith('__'))

    for (const [key, child] of entries) {
      if (rows.length >= max) return
      const childPath = `${path}.${key}`
      rows.push({ path: childPath, typeLabel: typeLabelOf(child), preview: previewOf(child) })
      walk(child, childPath, left - 1)
    }
  }
}

function insertAtCursor(field: HTMLInputElement | HTMLTextAreaElement, text: string): void {
  const start = field.selectionStart ?? field.value.length
  const end = field.selectionEnd ?? start
  field.setRangeText(text, start, end, 'end')
  // 通知 v-model：setRangeText 不触发 input 事件
  field.dispatchEvent(new Event('input', { bubbles: true }))
  field.focus()
}

/** 可插入的字段：排除只读/禁用，以及 Monaco 自己的隐藏输入框（它不承载真实内容） */
function isRealField(el: HTMLInputElement | HTMLTextAreaElement): boolean {
  if (el.disabled || el.readOnly) return false
  return !el.closest('.monaco-editor')
}

/**
 * 「最近聚焦的输入目标」追踪：点击插入的落点。
 * 面板字段拖拽是唯一的引用方式时发现性差，点击插入是普通人更顺手的路径；
 * 两类目标：原生输入框（input/textarea）与 Monaco 代码编辑器（聚焦时经
 * registerMonacoInserter 注册自己的光标插入）。组件卸载时释放监听。
 */
type FocusTarget =
  | { kind: 'none' }
  | { kind: 'field'; el: HTMLInputElement | HTMLTextAreaElement }
  | { kind: 'monaco' }

class FocusTracker {
  private target: FocusTarget = { kind: 'none' }

  private handler = (event: FocusEvent): void => {
    const el = event.target as HTMLElement | null
    const field = el?.closest?.('input, textarea') as HTMLInputElement | HTMLTextAreaElement | null
    if (field && isRealField(field)) {
      this.target = { kind: 'field', el: field }
    } else if (el?.closest('.monaco-editor')) {
      // Monaco 的隐藏输入框不承载真实内容；焦点进了 Monaco 就把目标切过去
      this.target = { kind: 'monaco' }
    }
    // 焦点落到面板/按钮等非输入区时保留原目标（用户只是点了一下别处）
  }

  constructor() {
    document.addEventListener('focusin', this.handler, true)
  }

  get isMonaco(): boolean {
    return this.target.kind === 'monaco'
  }

  latestField(): HTMLInputElement | HTMLTextAreaElement | null {
    const target = this.target
    if (target.kind !== 'field') return null
    // 目标可能已被 v-if 卸载，用前确认还挂在文档里
    return target.el.isConnected ? target.el : null
  }

  release(): void {
    document.removeEventListener('focusin', this.handler, true)
    this.target = { kind: 'none' }
  }
}

/** 页面级共享实例：编辑器视图同时只有一个，面板销毁时释放 */
let sharedFocusTracker: FocusTracker | null = null
function sharedTracker(): FocusTracker {
  if (!sharedFocusTracker) sharedFocusTracker = new FocusTracker()
  return sharedFocusTracker
}

/** 最近聚焦的 Monaco 注册的插入函数（MonacoEditor 聚焦时注册，卸载时注销） */
let monacoInserter: ((text: string) => boolean) | null = null

export function registerMonacoInserter(fn: (text: string) => boolean): void {
  monacoInserter = fn
}

export function releaseMonacoInserter(fn: (text: string) => boolean): void {
  if (monacoInserter === fn) monacoInserter = null
}

/**
 * 面板字段行的「点击插入」：把表达式插进最近聚焦的输入目标光标处
 * （原生输入框，或最近聚焦过的 Monaco 代码编辑器）。
 * 没有可用目标（用户还没点过任何输入框）返回 false，由调用方提示。
 */
export function clickInsertExpr(expr: string): boolean {
  const tracker = sharedTracker()
  const field = tracker.latestField()
  if (field) {
    insertAtCursor(field, expr)
    return true
  }
  if (tracker.isMonaco && monacoInserter) {
    return monacoInserter(expr)
  }
  return false
}

/**
 * 字段行点击的完整兜底链：插入成功即返回；没有可插入目标时复制到剪贴板
 * 并回调提示（文案由调用方决定——两个面板的 i18n key 不同）。
 * NodeInputPanel / UpstreamDataPanel 共用（此前两处逐字重复，2026-12-03 收敛）。
 */
export function clickInsertOrCopy(
  path: string,
  notifyCopied: (path: string) => void
): void {
  const expr = `{{${path}}}`
  if (clickInsertExpr(expr)) return
  void navigator.clipboard.writeText(expr)
  notifyCopied(path)
}

/** 释放共享追踪器（编辑器视图卸载时调用；面板不知道视图生命周期） */
export function releaseExprFocusTracker(): void {
  sharedFocusTracker?.release()
  sharedFocusTracker = null
}

/**
 * 容器级表达式落点：拖到任意原生 input / textarea 上时，在光标处插入 `{{input.x}}`。
 * 用在编辑器外层容器即可覆盖该编辑器全部输入框（UiInput / KeyValueEditor 都是原生控件）。
 * 根元素可能随 v-if 延迟出现，这里跟随响应式 getter 动态绑定。
 */
export function useExprDrop(getRoot: () => HTMLElement | null): void {
  function onDragOver(event: DragEvent): void {
    // 不 preventDefault 的话浏览器根本不会派发 drop
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
  }

  function onDrop(event: DragEvent): void {
    const dt = event.dataTransfer
    const expr = dt?.getData(EXPR_MIME) || dt?.getData('text/plain') || ''
    // 兜底阻止默认行为（Electron 里 text/plain 落到非输入区可能触发导航）
    event.preventDefault()
    if (!expr) return
    event.stopPropagation()

    const target = event.target as HTMLElement | null
    const field = target?.closest('input, textarea') as HTMLInputElement | HTMLTextAreaElement | null
    if (!field || field.disabled || field.readOnly) return
    insertAtCursor(field, expr)
  }

  let bound: HTMLElement | null = null

  watch(
    () => getRoot(),
    (root) => {
      if (root === bound) return
      bound?.removeEventListener('dragover', onDragOver)
      bound?.removeEventListener('drop', onDrop)
      bound = root
      root?.addEventListener('dragover', onDragOver)
      root?.addEventListener('drop', onDrop)
    },
    { immediate: true }
  )

  onBeforeUnmount(() => {
    bound?.removeEventListener('dragover', onDragOver)
    bound?.removeEventListener('drop', onDrop)
    bound = null
  })
}
