/**
 * HTML → 元素块状结构树。
 *
 * 放在渲染层解析（而不是主进程）：主进程只负责抓 outerHTML，
 * 把解析、路径计算、折叠状态这些「视图关注点」留在渲染层，避免 IPC 传一棵巨大的对象树。
 */

export interface TreeElement {
  key: string
  tag: string
  id: string | null
  classes: string[]
  text: string
  depth: number
  childCount: number
  /** 用于在页面里高亮该元素的 CSS 选择器 */
  cssPath: string
  /**
   * 结构定位键：`/html[1]/body[1]/div[3]/button[1]`
   * 与主进程 picker 脚本生成的规则完全一致（同名兄弟序号），用于双向定位。
   */
  treePath: string
  children: TreeElement[]
}

export interface ParseResult {
  root: TreeElement | null
  nodeCount: number
  truncated: boolean
}

const SKIP_TAGS = new Set(['script', 'style', 'noscript', 'template', 'link', 'meta', 'head'])
const VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr'
])

export interface ParseOptions {
  maxDepth?: number
  maxNodes?: number
  maxChildren?: number
}

function stableClasses(element: Element): string[] {
  const out: string[] = []
  for (const name of Array.from(element.classList)) {
    if (name.length > 40) continue
    if (/[0-9a-f]{6,}/i.test(name)) continue
    out.push(name)
    if (out.length >= 3) break
  }
  return out
}

function nthOfType(element: Element): number {
  let index = 1
  let sibling = element.previousElementSibling
  while (sibling) {
    if (sibling.tagName === element.tagName) index += 1
    sibling = sibling.previousElementSibling
  }
  return index
}

function segmentFor(element: Element): { segment: string; anchored: boolean } {
  const id = element.getAttribute('id')
  if (id && id.length <= 60 && !/[0-9a-f]{8,}/i.test(id)) {
    return { segment: `#${CSS.escape(id)}`, anchored: true }
  }
  const classes = stableClasses(element)
  if (classes.length) {
    return {
      segment: `${element.tagName.toLowerCase()}${classes.map((c) => `.${CSS.escape(c)}`).join('')}`,
      anchored: false
    }
  }
  return {
    segment: `${element.tagName.toLowerCase()}:nth-of-type(${nthOfType(element)})`,
    anchored: false
  }
}

/** 可见文本摘要：取直接文本，最多 80 字 */
function textSummary(element: Element): string {
  const raw = (element.textContent ?? '').replace(/\s+/g, ' ').trim()
  if (!raw) return ''
  if (VOID_TAGS.has(element.tagName.toLowerCase())) {
    const value = element.getAttribute('value') ?? element.getAttribute('placeholder')
    return (value ?? '').slice(0, 80)
  }
  return raw.slice(0, 80)
}

export function parseDomTree(html: string, options: ParseOptions = {}): ParseResult {
  const maxDepth = options.maxDepth ?? 22
  const maxNodes = options.maxNodes ?? 4000
  const maxChildren = options.maxChildren ?? 400

  let root: TreeElement | null = null
  let nodeCount = 0
  let truncated = false

  try {
    const doc = new DOMParser().parseFromString(html, 'text/html')
    const rootEl = doc.documentElement

    const walk = (
      element: Element,
      depth: number,
      parentCssPath: string,
      parentTreePath: string
    ): TreeElement | null => {
      if (nodeCount >= maxNodes) {
        truncated = true
        return null
      }
      const tag = element.tagName.toLowerCase()
      if (SKIP_TAGS.has(tag)) return null

      const { segment, anchored } = segmentFor(element)
      const cssPath = anchored || !parentCssPath ? segment : `${parentCssPath} > ${segment}`
      // treePath 与 cssPath 的锚定策略无关：始终按真实 DOM 层级累加，保证与页面侧一致
      const treePath = `${parentTreePath}/${tag}[${nthOfType(element)}]`

      nodeCount += 1
      const node: TreeElement = {
        key: `${nodeCount}-${tag}`,
        tag,
        id: element.getAttribute('id'),
        classes: Array.from(element.classList).slice(0, 6),
        text: textSummary(element),
        depth,
        childCount: element.children.length,
        cssPath,
        treePath,
        children: []
      }

      if (depth >= maxDepth || VOID_TAGS.has(tag)) return node

      let index = 0
      for (const child of Array.from(element.children)) {
        if (index >= maxChildren) {
          truncated = true
          break
        }
        const childNode = walk(child, depth + 1, cssPath, treePath)
        if (childNode) {
          node.children.push(childNode)
          index += 1
        }
        if (nodeCount >= maxNodes) {
          truncated = true
          break
        }
      }
      return node
    }

    root = walk(rootEl, 0, '', '')
  } catch {
    return { root: null, nodeCount: 0, truncated: false }
  }

  return { root, nodeCount, truncated }
}

/** 默认展开的前 2 层，避免一打开就是一棵全折叠的树（列表版按 node.key 记展开态） */
export function defaultExpandedKeys(root: TreeElement | null, depth = 2): string[] {
  const keys: string[] = []
  const visit = (node: TreeElement): void => {
    if (node.depth >= depth) return
    if (node.children.length) keys.push(node.key)
    node.children.forEach(visit)
  }
  if (root) visit(root)
  return keys
}

/**
 * 默认展开的前 N 层，返回 treePath。
 * 结构图（DomFlowPanel）的折叠状态统一以 treePath 为键（与页面定位、祖先展开一致），
 * 不能复用按 key 的 defaultExpandedKeys，否则自动展开会全部落空、只剩 html 一个节点。
 */
export function defaultExpandedPaths(root: TreeElement | null, depth = 3): string[] {
  const paths: string[] = []
  const visit = (node: TreeElement): void => {
    if (node.depth >= depth) return
    if (node.children.length) paths.push(node.treePath)
    node.children.forEach(visit)
  }
  if (root) visit(root)
  return paths
}

export function flattenVisible(
  root: TreeElement | null,
  expanded: Set<string>,
  filter = ''
): TreeElement[] {
  const out: TreeElement[] = []
  const keyword = filter.trim().toLowerCase()

  const matches = (node: TreeElement): boolean => {
    if (!keyword) return true
    if (node.tag.includes(keyword)) return true
    if ((node.id ?? '').toLowerCase().includes(keyword)) return true
    if (node.classes.some((c) => c.toLowerCase().includes(keyword))) return true
    if (node.text.toLowerCase().includes(keyword)) return true
    return node.children.some(matches)
  }

  const visit = (node: TreeElement): void => {
    if (!matches(node)) return
    out.push(node)
    if (keyword && node.children.length) {
      // 搜索态强制展开命中分支
      node.children.forEach(visit)
      return
    }
    if (expanded.has(node.key)) node.children.forEach(visit)
  }

  if (root) visit(root)
  return out
}

/* ---------------- 结构定位（页面元素 ↔ 结构图节点） ---------------- */

export interface DomTreeIndex {
  root: TreeElement | null
  byPath: Map<string, TreeElement>
  parentOf: Map<string, string | null>
}

export function indexDomTree(root: TreeElement | null): DomTreeIndex {
  const byPath = new Map<string, TreeElement>()
  const parentOf = new Map<string, string | null>()

  const visit = (node: TreeElement, parent: string | null): void => {
    byPath.set(node.treePath, node)
    parentOf.set(node.treePath, parent)
    node.children.forEach((child) => visit(child, node.treePath))
  }

  if (root) visit(root, null)
  return { root, byPath, parentOf }
}

/** 父路径：`/html[1]/body[1]/div[2]`；根返回 null */
export function parentPathOf(treePath: string): string | null {
  const segments = treePath.split('/').filter(Boolean)
  if (segments.length <= 1) return null
  return `/${segments.slice(0, -1).join('/')}`
}

/** 祖先路径，从根到父（不含自身） */
export function ancestorPathsOf(treePath: string): string[] {
  const segments = treePath.split('/').filter(Boolean)
  const out: string[] = []
  let current = ''
  for (let i = 0; i < segments.length - 1; i += 1) {
    current += `/${segments[i]}`
    out.push(current)
  }
  return out
}

/**
 * 精确匹配失败时逐级向上找最近祖先。
 * 页面在快照之后又插入了包裹层时，这是唯一还能命中的路径。
 */
export function resolveNearestNode(
  index: DomTreeIndex,
  treePath: string
): { node: TreeElement; dropped: number } | null {
  let current = treePath.replace(/\/+$/, '')
  let dropped = 0
  while (current) {
    const node = index.byPath.get(current)
    if (node) return { node, dropped }
    const parent = parentPathOf(current)
    if (!parent) break
    current = parent
    dropped += 1
  }
  return null
}

/** 可见节点：根 + 所有「父链已展开」的后代 */
export function collectVisibleNodes(
  root: TreeElement | null,
  expanded: Set<string>
): TreeElement[] {
  const out: TreeElement[] = []
  const visit = (node: TreeElement): void => {
    out.push(node)
    if (!expanded.has(node.treePath)) return
    node.children.forEach(visit)
  }
  if (root) visit(root)
  return out
}

export interface DomSearchResult {
  /** 需要展示的节点（命中节点 + 其全部祖先） */
  visible: Set<string>
  /** 自身直接命中的节点 */
  matched: Set<string>
}

/** 搜索：命中节点的整条祖先链都要露出来，否则图上看不到它们在树里的位置 */
export function searchDomTree(
  root: TreeElement | null,
  keyword: string
): DomSearchResult | null {
  const needle = keyword.trim().toLowerCase()
  if (!needle) return null

  const visible = new Set<string>()
  const matched = new Set<string>()

  const selfMatch = (node: TreeElement): boolean =>
    node.tag.toLowerCase().includes(needle) ||
    (node.id ?? '').toLowerCase().includes(needle) ||
    node.classes.some((c) => c.toLowerCase().includes(needle)) ||
    node.text.toLowerCase().includes(needle)

  const visit = (node: TreeElement): boolean => {
    const hit = selfMatch(node)
    if (hit) matched.add(node.treePath)
    const childHit = node.children.map(visit).some(Boolean)
    if (hit || childHit) visible.add(node.treePath)
    return hit || childHit
  }

  if (root) visit(root)
  return { visible, matched }
}
