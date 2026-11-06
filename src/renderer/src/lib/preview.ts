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
