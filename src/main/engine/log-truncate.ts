/**
 * 运行日志的叶子截断。
 *
 * 背景：run_node_event.payload_json 与 run_record.context_json 实测膨胀到数百 MB
 * （单个大节点的输入快照/输出全量直接 JSON.stringify 落库，单条可达 20MB+）。
 * 整体 summarize（超阈值变 preview）会把字段结构一并丢掉 —— 「本节点收取」「上游数据」
 * 面板靠 flattenFields 拍平字段路径给用户拖引用，结构丢了引用就断了。
 *
 * 所以按「结构保留、叶子截断」治理：对象/数组继续递归，超长字符串叶子截断并留标记；
 * 超过深度上限的子树不再整体丢弃，而是保留一段紧凑 JSON 预览（限长 + 敏感键打码），
 * 「数据输出结果」面板里深层内容仍可见，又不破坏体积预算。
 * 截断只影响日志存储与展示，运行时数据（runScope/端口值）从不经过这里。
 */

/**
 * 单个字符串叶子的保留上限（字符）。16K：token / 中等接口回包叶子完整保留 ——
 * 编辑器试运行会把 nodeOutputs 当真实 input 回注脚本（resolveTestInput → run.start），
 * 值被截断脚本就拿假值；巨大 base64 / 超长文本仍截断控体积。
 */
export const LOG_LEAF_LIMIT = 16384
/**
 * 递归深度上限，超过后子树退化为紧凑预览。24：业务数据（body.data.list[0].lines[0]…）
 * 很少超过 24 层。历史事故：曾经是 6，深层子树被退化成预览字符串后，脚本里
 * input.x.y.z 下钻全变 undefined —— 深度退化本身就是结构性破坏，宁可贵一点也要保结构。
 */
export const LOG_MAX_DEPTH = 24
/** 深层子树紧凑预览保留的字符数 */
export const LOG_DEPTH_PREVIEW_CHARS = 600
/**
 * 数组最多保留前 N 项。200：真机事故（2026-11-23）——21 项的飞书表被截成
 * 20 项+哨兵后，编辑器试运行把 nodeOutputs 回注为脚本输入，第 21 项变成
 * 哨兵字符串，脚本 map 里 item.fields 直接 undefined（报 reading 'SKU'）。
 * 20 太贴近真实业务表规模；200 覆盖常见表，体积由叶子/整体兜底护栏控制。
 * 超过 200 的大数组仍会截 —— 试运行回注前由渲染层 stripLogSentinels 清洗哨兵兜底。
 */
export const LOG_MAX_ITEMS = 200
/** 截断后整体仍超此大小时，退化为整体 preview（防字段数爆炸的极端情况） */
export const LOG_WHOLE_LIMIT = 4 * 1024 * 1024
/** prune 里「超大历史载荷」的判定阈值（字节），超过且早于 24h 的直接清空 */
export const LOG_PAYLOAD_LIMIT = 256 * 1024

/**
 * 敏感键名（脱敏）：键名命中即打码，防 token/密码等凭据明文随日志落库。
 * 实测运行上下文里存有用户 token —— 日志库应与凭据库同等对待。
 * 覆盖范围是结构化键名；URL query 里内嵌的凭据无法可靠识别，属于节点配置责任。
 */
const SENSITIVE_KEY_RE =
  /(password|passwd|pwd|secret|token|api[-_]?key|apikey|authorization|credential|cookie)/i
const REDACTED = '***[已脱敏]'

/**
 * 深层预览的敏感键打码：结构化脱敏走不到这里（预览是纯字符串），
 * 对 `"敏感键名": "值"` 整体做保守替换；URL query 内嵌凭据无法可靠识别，属节点配置责任。
 */
const DEEP_PREVIEW_REDACT_RE =
  /"(?:[^"]*(?:password|passwd|pwd|secret|token|api[-_]?key|apikey|authorization|credential|cookie)[^"]*)"\s*:\s*"(?:[^"\\]|\\.)*"/gi

/**
 * 截断 JSON 文本修复：把 slice 截断的 JSON 补成可解析形态。
 * 策略：对候选文本重新扫描（栈状态必须与文本对齐）后按栈补闭合；
 * 先试原文直接闭合（数字/true 切一半时可用），残留半串/失败再回退到
 * 最后一个完整值边界重试。都失败返回 null。
 */
function repairTruncatedJson(text: string): string | null {
  /** 扫描 base 得括号栈，补闭合并验证可解析；残留半串先补闭合引号再试（截断点前内容保住） */
  const attempt = (base: string, closedStr = false): string | null => {
    const stack: string[] = []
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
        if (ch === '[' || ch === '{') stack.push(ch)
        else if (ch === ']' || ch === '}') stack.pop()
      }
    }
    if (inStr && !closedStr) return attempt(`${base}"`, true)
    if (inStr) return null
    const closes = [...stack].reverse().map((b) => (b === '[' ? ']' : '}')).join('')
    const candidate = `${base}${closes}`
    try {
      JSON.parse(candidate)
      return candidate
    } catch {
      return null
    }
  }

  const direct = attempt(text)
  if (direct) return direct

  // 回退到最后一个完整「值」边界：区分键名与值（键名闭合不是边界，后面必有冒号）
  const kinds: Array<'obj' | 'arr'> = []
  let expectValue = false // obj 内冒号后为 true，下一个字符串是值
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
          // 数组元素字符串 / obj 的值字符串：完整值边界；obj 键名不算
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
        expectValue = false // 逗号后 obj 内回到键名状态
      } else if (ch === ':') {
        expectValue = true
      }
    }
  }
  return attempt(text.slice(0, lastSafe).replace(/[\s,:]+$/, ''))
}

/** 字符串 JSON 解包的单串长度上限（字符），超长不 parse（防病态数据拖垮 stringify） */
const UNPACK_STRING_LIMIT = 100_000
/** 字符串 JSON 解包的递归层数上限（JSON 文本里再套 JSON 文本的层数） */
const UNPACK_DEPTH_LIMIT = 3

/**
 * 「内容是 JSON 文本」的字符串对象化：接口返回的 body、上游 stringify 结果等字段
 * 在深层预览里若保持字符串形态，stringify 会把内部引号全部转义（\\\" 满屏），
 * 且 600 字符预算大量浪费在反斜杠上；parse 成对象后预览即可读、转义从源头消失，
 * 展示端解包外层后该字段直接是对象。只影响预览内容，不改运行时数据。
 */
function unpackJsonStrings(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') {
    if (depth >= UNPACK_DEPTH_LIMIT || value.length > UNPACK_STRING_LIMIT) return value
    const text = value.trim()
    if (text.length < 2 || (text[0] !== '{' && text[0] !== '[')) return value
    try {
      const parsed: unknown = JSON.parse(text)
      if (typeof parsed === 'object' && parsed !== null) return unpackJsonStrings(parsed, depth + 1)
    } catch {
      /* 不是合法 JSON 就按原字符串进预览 */
    }
    return value
  }
  if (Array.isArray(value)) return value.map((item) => unpackJsonStrings(item, depth))
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = unpackJsonStrings(item, depth)
    }
    return out
  }
  return value
}

/**
 * 深层子树的紧凑预览：先把 JSON 文本字符串对象化（消转义），再 stringify 限长截取，
 * 截断处修复成合法 JSON，最后对敏感键保守打码。子树内部若含循环引用，stringify
 * 会抛错 —— 返回 null，调用方退回省略标记。修复失败（极端病态）保留截断原文 + …
 * （展示端按字符串兜底）。
 */
function deepPreview(value: unknown): string | null {
  let json: string | undefined
  try {
    json = JSON.stringify(unpackJsonStrings(value))
  } catch {
    return null
  }
  if (json === undefined) return null
  const body =
    json.length > LOG_DEPTH_PREVIEW_CHARS
      ? repairTruncatedJson(json.slice(0, LOG_DEPTH_PREVIEW_CHARS)) ?? `${json.slice(0, LOG_DEPTH_PREVIEW_CHARS)}…`
      : json
  return body.replace(DEEP_PREVIEW_REDACT_RE, `"${REDACTED}"`)
}

function truncateText(text: string, leafLimit: number): string {
  if (text.length <= leafLimit) return text
  return `${text.slice(0, leafLimit)}…[已截断，原 ${text.length} 字符]`
}

export function truncateForLog(
  value: unknown,
  leafLimit: number = LOG_LEAF_LIMIT,
  depth: number = 0,
  seen: Set<object> = new Set(),
  redact = false
): unknown {
  if (value === null || value === undefined) return value

  if (typeof value === 'string') return truncateText(value, leafLimit)
  if (typeof value === 'number' || typeof value === 'boolean') return value

  if (typeof value !== 'object') {
    // 函数/Symbol 等无法序列化的类型：给占位标记，不让 JSON.stringify 抛错或静默丢键
    return `[${typeof value}]`
  }
  // seen 是「当前递归路径」栈（进栈/出栈配对）：栈上命中才是真环。
  // 树内重复引用（输出映射透传上游对象时，response 与 __steps 共享同一对象很常见）
  // 不是环 —— 旧实现用贯穿全树的 WeakSet 把它们误判成循环引用，落库时结构直接丢失，
  // 运行输出面板只能看到占位符。重复展开的体积风险由深度/数组项/整体兜底三重护栏控制。
  if (seen.has(value)) return '…[循环引用已省略]'
  if (depth >= LOG_MAX_DEPTH) {
    // 超深不再整体丢弃：保留限长的紧凑 JSON 预览（打码后），面板里深层内容仍可读
    const preview = deepPreview(value)
    return preview === null
      ? '…[层级过深已省略]'
      : `…[层级过深，保留前 ${LOG_DEPTH_PREVIEW_CHARS} 字符预览] ${preview}`
  }
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      const head = value
        .slice(0, LOG_MAX_ITEMS)
        .map((item) => truncateForLog(item, leafLimit, depth + 1, seen, redact))
      if (value.length > LOG_MAX_ITEMS) {
        head.push(`…[其余 ${value.length - LOG_MAX_ITEMS} 项已省略]`)
      }
      return head
    }

    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] =
        redact && item !== null && item !== undefined && SENSITIVE_KEY_RE.test(key)
          ? REDACTED
          : truncateForLog(item, leafLimit, depth + 1, seen, redact)
    }
    return out
  } finally {
    seen.delete(value)
  }
}

/** 截断结果的整体兜底（两个顶层入口共用）：海量小字段形态退化为 preview */
function finalizeSafe(truncated: unknown): unknown {
  const json = JSON.stringify(truncated)
  if (json === undefined) return { _unserializable: true }
  if (json.length <= LOG_WHOLE_LIMIT) return truncated
  return {
    _truncated: true,
    bytes: json.length,
    preview: json.slice(0, 4000)
  }
}

/**
 * 顶层入口：叶子截断后再做一次整体兜底（截断结果 stringify 超 LOG_WHOLE_LIMIT
 * 说明是「海量小字段」形态，退化为 preview）。不含脱敏。
 */
export function truncateForLogSafe(value: unknown, leafLimit: number = LOG_LEAF_LIMIT): unknown {
  try {
    return finalizeSafe(truncateForLog(value, leafLimit, 0))
  } catch {
    return { _unserializable: true }
  }
}

/**
 * 脱敏 + 截断：日志写入/读取的推荐入口。
 * 键名命中敏感词（token/secret/password/authorization/api-key/cookie…）的值打码后
 * 再走与 truncateForLogSafe 相同的截断管线 —— 运行时数据从不经过这里，
 * 打码只影响日志存储与展示，节点间端口值不受影响。
 */
export function redactForLogSafe(value: unknown, leafLimit: number = LOG_LEAF_LIMIT): unknown {
  try {
    return finalizeSafe(truncateForLog(value, leafLimit, 0, new Set(), true))
  } catch {
    return { _unserializable: true }
  }
}
