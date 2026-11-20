/**
 * 运行结果预览扫描：从任意输出值里找出可直接查看的 base64 图片与 HTML 文档。
 *
 * 场景：脚本 return 的数据里带 html2png 产物（image 是 base64、可能还有 html 字段），
 * 运行输出面板靠这里识别出它们，渲染成图片 / iframe 预览，JSON 文本里则截断长串。
 */

export interface Previewable {
  /** image = 位图（content 为 data URI）；html = HTML 文档（content 为源文本） */
  kind: 'image' | 'html'
  /** 字段路径，如 `output.image`、`rows[0].snapshot` */
  label: string
  content: string
  /** 原始字符串体积（字符数，近似字节） */
  bytes: number
}

/** data URI 形式的图片（允许 base64 中间夹空白） */
const IMAGE_DATA_URI = /^data:image\/(png|jpe?g|gif|webp|bmp|svg\+xml);base64,[A-Za-z0-9+/=\s]+$/

/** 常见图片格式的 base64 魔数前缀 */
const BASE64_MAGIC: Array<[prefix: string, mime: string]> = [
  ['iVBORw0KGgo', 'image/png'],
  ['/9j/', 'image/jpeg'],
  ['R0lGOD', 'image/gif'],
  ['UklGR', 'image/webp']
]

/** 魔数猜 MIME；认不出的兜底 png（img 标签会自行嗅探，标错也不影响显示） */
const sniffMime = (flat: string): string => {
  for (const [prefix, mime] of BASE64_MAGIC) if (flat.startsWith(prefix)) return mime
  return 'image/png'
}

/** 纯 base64 或 data URI 的图片字符串（<200 字符的短串不认，避免误判普通文本） */
const isBase64Image = (raw: string): boolean => {
  const flat = raw.trim().replace(/\s/g, '')
  if (flat.length < 200) return false
  if (IMAGE_DATA_URI.test(raw.trim())) return true
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(flat)) return false
  return BASE64_MAGIC.some(([prefix]) => flat.startsWith(prefix))
}

/** HTML 文档片段：任意标签开头 + 闭合标签结尾（40 字符以下不认） */
const isHtmlText = (raw: string): boolean => {
  const text = raw.trim()
  if (text.length < 40 || text.length > 2_000_000) return false
  return /^<[a-z!][^>]*>/i.test(text) && /<\/[a-z][^>]*>\s*$/i.test(text)
}

/**
 * 深度扫描输出值，收集可预览字段。
 * 防御：循环引用去重、深度 6 层封顶、最多返回 max 个。
 */
export function scanPreviewables(root: unknown, max = 12): Previewable[] {
  const out: Previewable[] = []
  const seen = new Set<object>()
  const visit = (value: unknown, path: string, depth: number): void => {
    if (out.length >= max || depth > 6) return
    if (typeof value === 'string') {
      if (isBase64Image(value)) {
        const flat = value.trim().replace(/\s/g, '')
        out.push({
          kind: 'image',
          label: path,
          content: flat.startsWith('data:') ? flat : `data:${sniffMime(flat)};base64,${flat}`,
          bytes: value.length
        })
      } else if (isHtmlText(value)) {
        out.push({ kind: 'html', label: path, content: value, bytes: value.length })
      }
      return
    }
    if (value !== null && typeof value === 'object') {
      if (seen.has(value)) return
      seen.add(value)
      if (Array.isArray(value)) {
        value.forEach((item, index) => visit(item, `${path}[${index}]`, depth + 1))
      } else {
        for (const [key, item] of Object.entries(value)) visit(item, path ? `${path}.${key}` : key, depth + 1)
      }
    }
  }
  visit(root, '', 0)
  return out
}

/**
 * JSON 展示文本压缩：data URI / 裸 base64 长串截断成「…[base64 图片 N KB]」占位，
 * 避免几千行 base64 淹没真正的数据（预览由 scanPreviewables 负责，JSON 只需可读）。
 */
export function compactJsonForDisplay(json: string): string {
  return json
    .replace(/data:image\/[\w+.]+;base64,[A-Za-z0-9+/=]{160,}/g, (match) => `${match.slice(0, 32)}…[base64 ${(match.length / 1024).toFixed(1)} KB]`)
    .replace(/"[A-Za-z0-9+/]{2400,}={0,2}"/g, (match) => `"${match.slice(1, 21)}…[base64 ${(match.length / 1024).toFixed(1)} KB]"`)
}

/**
 * 截断 JSON 文本的容错解析：丢弃残留半串、按栈补闭合，让展示端也能解析
 * 「外层预览被截断、内嵌 JSON 文本残缺」的串。与主进程 log-truncate 的
 * repairTruncatedJson 同思路（键名闭合不算完整值边界）。失败返回 null。
 */
function repairParseTruncatedJson(text: string): unknown | null {
  /** 扫描 base 得括号栈，补闭合并验证可解析；残留半串先补闭合引号再试（截断点前内容保住） */
  const attempt = (base: string, closedStr = false): unknown | null => {
    const stack: Array<'obj' | 'arr'> = []
    let inStr = false
    let esc = false
    for (let i = 0; i < base.length; i += 1) {
      const ch = base[i]
      if (esc) {
        esc = false
      } else if (ch === '\\') {
        if (inStr) esc = true
      } else if (ch === '"') {
        inStr = !inStr
      } else if (!inStr) {
        if (ch === '[') stack.push('arr')
        else if (ch === '{') stack.push('obj')
        else if (ch === ']' || ch === '}') stack.pop()
      }
    }
    if (inStr && !closedStr) return attempt(`${base}"`, true)
    if (inStr || stack.length === 0) return null
    const closes = [...stack].reverse().map((k) => (k === 'arr' ? ']' : '}')).join('')
    try {
      const parsed: unknown = JSON.parse(`${base}${closes}`)
      return typeof parsed === 'object' && parsed !== null ? parsed : null
    } catch {
      return null
    }
  }

  const direct = attempt(text)
  if (direct) return direct

  // 回退到最后一个完整「值」边界：区分键名与值（键名闭合不是边界，后面必有冒号）
  const kinds: Array<'obj' | 'arr'> = []
  let expectValue = false
  let inStr = false
  let esc = false
  let lastSafe = 0
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (esc) {
      esc = false
    } else if (ch === '\\') {
      if (inStr) esc = true
    } else if (ch === '"') {
      inStr = !inStr
      if (!inStr) {
        const inObj = kinds[kinds.length - 1] === 'obj'
        if (!inObj || expectValue) {
          lastSafe = i + 1
          expectValue = false
        }
      }
    } else if (!inStr) {
      if (ch === '[' || ch === '{') {
        kinds.push(ch === '{' ? 'obj' : 'arr')
        expectValue = false
      } else if (ch === ']' || ch === '}') {
        kinds.pop()
        expectValue = false
        lastSafe = i + 1
      } else if (ch === ',') {
        lastSafe = i + 1
        expectValue = false
      } else if (ch === ':') {
        expectValue = true
      }
    }
  }
  return attempt(text.slice(0, lastSafe).replace(/[\s,:]+$/, ''))
}

/** 剥掉叶子截断标记尾巴（「…[已截断，原 N 字符]」），截断点之前的部分用于修复解析 */
const LEAF_TRUNCATION_TAIL = /…\[已截断，原 \d+ 字符\]\s*$/

/**
 * 展示用 JSON 字符串解包：运行输出里「内容本身是 JSON 文本」的字符串
 * （脚本 return 了 stringify 结果、上游接口 body 是文本、深层截断预览串等）
 * 直接展示会变成一整段带转义的 \"{\\\"a\\\":1}\"；这里解析成对象再展示，转义就消失了。
 * 被截断导致非法的 JSON 会先做容错修复（补闭合括号），尽量恢复出可读结构。
 * 只影响显示，不改运行数据本身（下游引用拿到的仍是原字符串）。
 * 深度 / 长度 / 环引用三重上限，防止病态数据拖垮展示。
 */
export function unwrapJsonForDisplay(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') {
    const text = value.trim()
    if (text.length >= 2 && text.length <= 1_000_000) {
      // 省略标记 + JSON 文本（深层截断预览的「…[层级过深…] {…}」形态）：
      // 解析成功就把 JSON 提为对象、标记降为键名，转义彻底消失；截断/非法则原样保留
      const marked = text.match(/^(…\[[^\]]+\])\s*([\[{][\s\S]*)$/)
      if (marked && marked[2].length <= 1_000_000) {
        let parsed: unknown = null
        try {
          parsed = JSON.parse(marked[2])
        } catch {
          parsed = repairParseTruncatedJson(marked[2]) // 截断残缺的预览串补闭合后再解析
        }
        if (typeof parsed === 'object' && parsed !== null) {
          return { [marked[1]]: unwrapJsonForDisplay(parsed, depth + 1, seen) }
        }
      }
      if (text[0] === '{' || text[0] === '[') {
        let parsed: unknown = null
        try {
          parsed = JSON.parse(text)
        } catch {
          // 叶子截断串（尾部带「…[已截断…]」）或其它残缺 JSON：剥标记、补闭合再试
          const clipped = text.replace(LEAF_TRUNCATION_TAIL, '')
          parsed = clipped === text ? repairParseTruncatedJson(text) : repairParseTruncatedJson(clipped)
        }
        if (typeof parsed === 'object' && parsed !== null) return unwrapJsonForDisplay(parsed, depth, seen)
      }
    }
    return value
  }
  if (Array.isArray(value)) {
    // 深度上限与主进程 log-truncate 的 LOG_MAX_DEPTH 对齐：
    // 治理标记串常嵌在多层 JSON 文本里（外层先解析成对象、内层才是标记串），
    // 上限太浅会把深层标记串留成原始字符串，折叠单元格一 stringify 又全是转义
    if (depth >= 24 || seen.has(value)) return value
    seen.add(value)
    return value.map((item) => unwrapJsonForDisplay(item, depth + 1, seen))
  }
  if (typeof value === 'object' && value !== null) {
    if (depth >= 24 || seen.has(value)) return value
    seen.add(value)
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = unwrapJsonForDisplay(item, depth + 1, seen)
    }
    return out
  }
  return value
}
