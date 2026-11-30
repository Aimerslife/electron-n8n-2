/**
 * 极简安全 Markdown 渲染（AI 聊天平铺展示用，零依赖）。
 *
 * 安全模型：所有文本先做 HTML 转义，之后再按块级结构包装 ——
 * 用户/AI 内容里的 `<script>`、`<img onerror>` 等只会被显示为文本，不存在注入面。
 * 支持：fences 代码块、行内代码、粗体/斜体、链接（仅 http/https）、
 * 无序/有序列表、# 标题（映射为 h3-h5）。足够覆盖 AI 回复的常见排版。
 */

const ESCAPE_MAP: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;'
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/g, (ch) => ESCAPE_MAP[ch])
}

export function renderMarkdown(src: string): string {
  if (!src) return ''

  // 1. 先摘出 fences 代码块，用占位符替代（占位符字符不会出现在正常转义文本中）
  const codeBlocks: string[] = []
  let text = src.replace(/```([\w+#.-]*)[ \t]*\r?\n?([\s\S]*?)(?:```|$)/g, (_m, _lang, code) => {
    codeBlocks.push(`<pre class="md-pre"><code>${escapeHtml(String(code).replace(/\n$/, ''))}</code></pre>`)
    return `\u0000${codeBlocks.length - 1}\u0000`
  })

  // 2. 整体转义后再做行内标记
  text = escapeHtml(text)
  text = text.replace(/`([^`\n]+)`/g, '<code class="md-code">$1</code>')
  text = text.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
  text = text.replace(/(^|[\s(（])\*([^*\n]+)\*(?=$|[\s.,;:!?)）、])/g, '$1<em>$2</em>')
  text = text.replace(
    /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g,
    '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>'
  )

  // 3. 行级块解析：段落 / 列表聚合 / 标题 / 代码块占位还原
  const out: string[] = []
  let para: string[] = []
  let list: { type: 'ul' | 'ol'; items: string[] } | null = null

  const flushPara = (): void => {
    if (para.length) {
      out.push(`<p>${para.join('<br>')}</p>`)
      para = []
    }
  }
  const flushList = (): void => {
    if (list) {
      out.push(`<${list.type}>${list.items.map((item) => `<li>${item}</li>`).join('')}</${list.type}>`)
      list = null
    }
  }

  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(/\s+$/, '')

    const blockMatch = line.match(/^\u0000(\d+)\u0000$/) // eslint-disable-line no-control-regex -- NUL 哨兵包裹代码块占位，故意使用控制字符
    if (blockMatch) {
      flushPara()
      flushList()
      out.push(codeBlocks[Number(blockMatch[1])] ?? '')
      continue
    }

    const heading = line.match(/^(#{1,4})\s+(.*)$/)
    if (heading) {
      flushPara()
      flushList()
      const level = Math.min(heading[1].length + 2, 5)
      out.push(`<h${level}>${heading[2]}</h${level}>`)
      continue
    }

    const ul = line.match(/^\s*[-*+]\s+(.*)$/)
    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/)
    if (ul || ol) {
      flushPara()
      const type = ul ? 'ul' : 'ol'
      if (!list || list.type !== type) {
        flushList()
        list = { type, items: [] }
      }
      list.items.push(ul ? ul[1] : ol![1])
      continue
    }

    if (!line.trim()) {
      flushPara()
      flushList()
      continue
    }

    flushList()
    para.push(line)
  }
  flushPara()
  flushList()

  return out.join('\n')
}
