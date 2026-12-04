/**
 * 数据加工流脚本错误定位。
 *
 * 沙盒里用户代码被包进固定 preamble 的 async 包装（见 sandbox.ts 的 wrapped），
 * V8 报错的行列对着包装后的整体源码 —— 直接把行号甩给用户会指到 preamble，
 * 摸不着头脑。这里负责：
 *  1. 从错误 stack 里找指向用户代码的帧（filename 固定为 workflow-script.js）；
 *  2. 减去 preamble 行数映射回用户代码行；
 *  3. 产出「脚本第 N 行出错：…」+ 出错行片段，运行日志里可直接对上代码。
 */

/** wrapped 包装里用户代码之前的行数（子进程与进程内两条路径保持一致） */
export const SCRIPT_PREAMBLE_LINES = 9

/** 沙盒脚本在 V8 栈帧里的文件名（vm.runInContext 的 filename 选项） */
const SCRIPT_FILENAME = 'workflow-script.js'

/** 模式串固定（filename 是常量），模块级编译一次：错误路径不必每次 new RegExp */
const FRAME_RE = new RegExp(`${SCRIPT_FILENAME.replace('.', '\\.')}:(\\d+):(\\d+)`, 'g')
const SYNTAX_RE = new RegExp(
  `^${SCRIPT_FILENAME.replace('.', '\\.')}:(\\d+)\\n.*\\n([^\\n]*\\^)`
)

export interface ScriptErrorLocation {
  line: number
  column: number
}

/**
 * 取 stack 中最深（第一个）落在用户代码范围内的帧。
 * 两种 V8 格式：
 *  1. 运行期帧：`at workflow-script.js:LINE:COL` —— 取第一个落在用户代码里的；
 *     指向 preamble（映射后 <1）或 wrapped 收尾（越界）的帧不是用户代码，跳过继续找。
 *  2. 编译期（SyntaxError，displayErrors）：stack 头部是
 *     `workflow-script.js:LINE\n<源码行>\n<^指示行>`，无列号帧，从 ^ 行反推列。
 */
export function locateScriptError(stack: string | undefined, codeLines: number): ScriptErrorLocation | null {
  if (!stack) return null
  FRAME_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = FRAME_RE.exec(stack)) !== null) {
    const line = Number(match[1]) - SCRIPT_PREAMBLE_LINES
    if (line >= 1 && line <= codeLines) return { line, column: Number(match[2]) }
  }
  const syntaxMatch = SYNTAX_RE.exec(stack)
  if (syntaxMatch) {
    const line = Number(syntaxMatch[1]) - SCRIPT_PREAMBLE_LINES
    if (line >= 1 && line <= codeLines) return { line, column: syntaxMatch[2].indexOf('^') + 1 }
  }
  return null
}

/** 生成带定位的错误文案；定位不到就原样返回（超时/内存超限等合成错误不受影响） */
export function formatScriptError(error: string, stack: string | undefined, code: string): string {
  const sourceLines = code.split(/\r?\n/)
  const loc = locateScriptError(stack, sourceLines.length)
  if (!loc) return error

  const width = String(sourceLines.length).length
  const gutterPrefix = ` ${' '.repeat(width)} | `
  const parts = [`脚本第 ${loc.line} 行出错：${error}`]
  const from = Math.max(1, loc.line - 1)
  const to = Math.min(sourceLines.length, loc.line + 1)
  for (let n = from; n <= to; n++) {
    const text = sourceLines[n - 1]
    parts.push(`${n === loc.line ? '>' : ' '} ${String(n).padStart(width)} | ${text}`)
    if (n === loc.line && loc.column >= 1) {
      const caretAt = Math.min(loc.column - 1, Math.max(text.length - 1, 0))
      parts.push(`${gutterPrefix}${' '.repeat(caretAt)}^`)
    }
  }
  return parts.join('\n')
}
