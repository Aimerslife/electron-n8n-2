/**
 * 错误人话化：把运行/节点的原始错误文本归类成人话摘要（kind），
 * 视图用 kind 查 i18n（errors.<kind>.title / hint）渲染标题与建议动作，
 * 原始错误始终保留在下方供排查（本库不吞错误详情）。
 *
 * 纯函数、无依赖；规则按「更具体的优先」排序，命中即返回。
 */

export type FriendlyErrorKind =
  | 'timeout'
  | 'network'
  | 'auth'
  | 'selector'
  | 'script'
  | 'http'
  | 'permission'
  | 'unknown'

interface Rule {
  kind: FriendlyErrorKind
  re: RegExp
}

/** 顺序敏感：具体类别（超时/登录过期）先于宽泛类别（网络/未知） */
const RULES: Rule[] = [
  // 超时：Playwright TimeoutError、导航/等待超时、底层 ETIMEDOUT
  { kind: 'timeout', re: /timeout|timed?\s?out|ETIMEDOUT|超时/i },
  // 网络不通：DNS 解析失败、连接被拒、断网
  {
    kind: 'network',
    re:
      /net::ERR_|ECONNREFUSED|ENOTFOUND|ECONNRESET|getaddrinfo|fetch failed|NetworkError|ERR_INTERNET_DISCONNECTED|网络/i
  },
  // 登录态/凭据：401/403、token 过期、登录失效（先于 HTTP 状态码泛匹配）
  {
    kind: 'auth',
    re:
      /\b401\b|\b403\b|unauthorized|forbidden|invalid[_\s]?token|token expired|access[_\s]?token|登录|登陆|凭据|cookie.*(失效|过期)|未登录|授权/i
  },
  // 选择器/元素失效：Playwright 定位、等待元素、元素不存在
  {
    kind: 'selector',
    re:
      /selector|locator|waitForSelector|querySelector|element.*(not|不可).*(found|存在)|no such element|元素|点击失败|stale element/i
  },
  // 脚本错误：沙盒 JS 抛错（含「脚本第 N 行出错」前缀）与常见 JS 异常
  {
    kind: 'script',
    re:
      /脚本第|SyntaxError|TypeError|ReferenceError|RangeError|is not defined|is not a function|Cannot read propert|undefined is not|Unexpected token/i
  },
  // HTTP 状态码：4xx/5xx（登录类已被上面截获）
  { kind: 'http', re: /\bHTTP\s?\d{3}\b|status[:\s]?\s?\d{3}\b|\b[45]\d{2}\b/ },
  // 权限/文件系统
  { kind: 'permission', re: /EACCES|EPERM|permission denied|权限|Access is denied/i }
]

/** 归类错误原文；空串/无命中返回 unknown */
export function classifyError(raw: string): FriendlyErrorKind {
  const text = (raw ?? '').trim()
  if (!text) return 'unknown'
  for (const rule of RULES) {
    if (rule.re.test(text)) return rule.kind
  }
  return 'unknown'
}

/** HTTP 状态码提取（http 类的补充信息，i18n 文案用 {code} 插值；null = 没有明确码） */
export function httpStatusOf(raw: string): number | null {
  const m = (raw ?? '').match(/\b([45]\d{2})\b/)
  return m ? Number(m[1]) : null
}
