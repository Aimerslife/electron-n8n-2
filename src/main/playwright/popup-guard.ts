/**
 * 浮层弹窗自动清扫。
 *
 * 目标：升级通知、系统错误提示、Cookie 横幅、活动广告这类「不定时冒出来」的浮层，
 * 不该让自动化流程在某一步因为「按钮被盖住 / 找不到元素」而整体失败。
 *
 * 为什么是注入常驻脚本而不是「每步前扫一次」：
 * 这类浮层常常在页面 load 之后 2–5 秒才由前端 JS 插进来，甚至在一段 JS 定时器里反复冒头；
 * 只在节点边界扫描会正好错过它们出现的那段时间。MutationObserver 常驻监听才能在
 * 「浮层刚插入 DOM」的瞬间处理掉。
 *
 * 误杀防护（关键，比"能关掉"更重要）：
 *  1. 只处理「浮」起来的容器（fixed/sticky/absolute 或 z-index ≥ 10），正文卡片不动；
 *  2. 只点「关闭语义」的控件（aria-label / title / class / 文本命中 close、关闭、稍后、我知道了…）；
 *  3. 容器内有输入控件（登录框、下单表单）时，除非文案是明显的通知类，一律跳过；
 *  4. 关闭控件自身文本命中「支付 / 删除 / 授权」等高风险词时跳过；
 *  5. 同一签名 10 秒内最多关 2 次 —— 有些站点的关闭按钮是假的，反复点会死循环。
 *
 * 所有关闭动作都会记进页面侧队列，由主进程拉取后写运行日志 —— 静默吞掉弹窗
 * 会让「怎么少了一步」「为什么提示没读到」这类问题无从排查。
 */
import type { Page } from 'playwright-core'
import type { PopupDismissalRecord } from '@shared/browser'

/**
 * 注入到每个 frame 的守护脚本。
 *
 * 写法刻意保持 ES5（var / function）：这段代码会被序列化进目标站点执行，
 * 不受本项目的 tsconfig target 影响；用 let/const 或可选链在旧内核里会直接语法报错，
 * 一个 frame 报错就会让整页脚本失效。
 */
/**
 * 前置注入片段：把「清扫开关 + 自定义选择器」写到 globalThis，供守卫脚本读取。
 * addInitScript（新 frame 自动带）与 ensurePopupGuard（已加载 frame 手动补装）
 * 共用同一前缀——改全局变量名只改这一处（2026-12-03 收敛，原先两处手拼会漂移）。
 */
export function popupGuardBootstrap(selectors: string[], paused: boolean): string {
  return (
    `globalThis.__flowpilotPopupSelectors = ${JSON.stringify(selectors)};\n` +
    `globalThis.__flowpilotPopupPause = ${paused ? 'true' : 'false'};\n`
  )
}

export const POPUP_GUARD_SCRIPT = String.raw`
(() => {
  if (window.__flowpilotPopupGuard) return
  window.__flowpilotPopupGuard = true

  var LOG_MAX = 40
  var SWEEP_INTERVAL_MS = 1200
  var SAME_SIG_WINDOW_MS = 10000
  var SAME_SIG_LIMIT = 2

  var lastClosedAt = {}
  var log = []
  window.__flowpilotPopupLog = log

  var CONTAINER_SEL = [
    '[role="dialog"]',
    '[role="alertdialog"]',
    '[aria-modal="true"]',
    '[class*="modal"]',
    '[class*="Modal"]',
    '[class*="dialog"]',
    '[class*="Dialog"]',
    '[class*="popup"]',
    '[class*="Popup"]',
    '[class*="overlay"]',
    '[class*="Overlay"]',
    '[class*="layer"]',
    '[class*="Layer"]',
    '[class*="mask"]',
    '[class*="Mask"]',
    '[class*="confirm"]',
    '[class*="Confirm"]',
    '[class*="message"]',
    '[class*="Message"]',
    '[class*="notification"]',
    '[class*="Notification"]',
    '[class*="toast"]',
    '[class*="Toast"]',
    '[class*="alert"]',
    '[class*="Alert"]',
    '[class*="banner"]',
    '[class*="Banner"]',
    '[class*="update"]',
    '[class*="Update"]',
    '[class*="upgrade"]',
    '[class*="Upgrade"]',
    '[class*="notice"]',
    '[class*="Notice"]',
    '[class*="tip"]',
    '[class*="Tip"]',
    '[class*="cookie"]',
    '[class*="Cookie"]',
    '[class*="consent"]',
    '[class*="Consent"]',
    '[class*="gdpr"]'
  ].join(',')

  var NOTICE_TEXT = /通知|提示|公告|更新|升级|版本|错误|失败|异常|警告|notice|notify|update|upgrade|error|alert|warning|toast|banner/i
  var RISKY_TEXT = /登录|登入|注册|密码|验证码|支付|付款|转账|删除|注销|解绑|授权|绑定|sign\sin|log\sin|password|payment|delete|remove|authorize/i
  var CLOSE_HINT = /close|dismiss|关闭|关掉|稍后|以后|知道了|明白|忽略|跳过|不再提示|cancel|skip|later|not now|got it|ok\b|[×✕✖]/i

  function textOf(el) {
    return (el.textContent || '').replace(/\s+/g, ' ').trim()
  }

  function classOf(el) {
    return el && el.getAttribute ? el.getAttribute('class') || '' : ''
  }

  function visible(el) {
    if (!el || !el.isConnected) return false
    var rect = el.getBoundingClientRect()
    if (rect.width < 1 || rect.height < 1) return false
    var style = window.getComputedStyle(el)
    if (!style) return false
    if (style.visibility === 'hidden' || style.display === 'none') return false
    if (Number(style.opacity) === 0) return false
    return true
  }

  /** 浮层判定：静止的正文卡片不该被当成弹窗 */
  function floating(el) {
    var style = window.getComputedStyle(el)
    if (!style) return false
    var position = style.position
    var zIndex = parseInt(style.zIndex, 10)
    if (position === 'fixed' || position === 'sticky') return true
    if (position === 'absolute' && (isNaN(zIndex) || zIndex >= 1)) return true
    return !isNaN(zIndex) && zIndex >= 10
  }

  function hasForm(box) {
    return !!box.querySelector('input:not([type="hidden"]),textarea,select')
  }

  function signatureOf(el) {
    var text = textOf(el).slice(0, 40)
    return el.tagName + '|' + classOf(el).slice(0, 60) + '|' + text
  }

  /** class 名可能是 hash / 带冒号（Tailwind 的 md:flex），取不出合法片段就不带 */
  function safeClass(name) {
    return /^[A-Za-z_-][A-Za-z0-9_-]*$/.test(name)
  }

  /**
   * 生成可粘回配置的 CSS 路径。
   *
   * 目标是「人能看懂、选择器还能用」：id 直接终止，否则 tag + 1~2 个稳定 class，
   * 同级同标签多于一个时补 nth-of-type。深度封顶 6 层 —— 再长就没人愿意读了，
   * 而弹窗一般不会藏得那么深。
   */
  function cssPath(el) {
    if (!el || el.nodeType !== 1) return ''
    if (el.id) {
      // id 含空格 / 冒号时拼成属性选择器，避免产出非法选择器
      if (safeClass(el.id)) return '#' + el.id
      return '[id="' + String(el.id).replace(/"/g, '') + '"]'
    }
    var parts = []
    var node = el
    var depth = 0
    while (node && node.nodeType === 1 && depth < 6) {
      if (node.id) {
        parts.unshift(safeClass(node.id) ? '#' + node.id : '[id="' + String(node.id).replace(/"/g, '') + '"]')
        break
      }
      var piece = node.tagName.toLowerCase()
      var classes = classOf(node).split(/\s+/)
      var used = 0
      for (var i = 0; i < classes.length && used < 2; i++) {
        var name = classes[i]
        if (!name || !safeClass(name) || /\d{3,}/.test(name)) continue
        piece += '.' + name
        used++
      }
      var parent = node.parentElement
      if (parent) {
        var sameTag = 0
        var index = 0
        for (var j = 0; j < parent.children.length; j++) {
          var sibling = parent.children[j]
          if (sibling.tagName !== node.tagName) continue
          sameTag++
          if (sibling === node) index = sameTag
        }
        if (sameTag > 1) piece += ':nth-of-type(' + index + ')'
      }
      parts.unshift(piece)
      node = parent
      depth++
    }
    return parts.join(' > ')
  }

  function controlLabel(el) {
    return (
      (el.getAttribute('aria-label') || '') + ' ' +
      (el.getAttribute('title') || '') + ' ' +
      classOf(el) + ' ' +
      textOf(el).slice(0, 24)
    )
  }

  /** 在浮层里找「明确表示关闭」的控件；找不到就放弃，绝不猜 */
  function controlIn(box) {
    var nodes = box.querySelectorAll(
      'button,a,[role="button"],[aria-label],[class*="close"],[class*="Close"]'
    )
    var limit = Math.min(nodes.length, 80)
    for (var i = 0; i < limit; i++) {
      var el = nodes[i]
      if (!visible(el)) continue
      var text = textOf(el).slice(0, 24)
      var label = controlLabel(el)
      if (!CLOSE_HINT.test(label) && !CLOSE_HINT.test(text)) continue
      if (RISKY_TEXT.test(text)) continue
      return el
    }
    return null
  }

  /** 派发一轮真实的鼠标事件序列：只调 el.click() 对 div/span 版关闭按钮无效 */
  function activate(el) {
    var rect = el.getBoundingClientRect()
    var opts = {
      bubbles: true,
      cancelable: true,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2
    }
    try {
      el.dispatchEvent(new PointerEvent('pointerdown', opts))
    } catch (e) {}
    try {
      el.dispatchEvent(new MouseEvent('mousedown', opts))
    } catch (e) {}
    try {
      el.dispatchEvent(new MouseEvent('mouseup', opts))
    } catch (e) {}
    try {
      el.click()
    } catch (e) {}
  }

  function record(entry) {
    if (log.length >= LOG_MAX) log.splice(0, log.length - LOG_MAX + 1)
    entry.ts = Date.now()
    entry.frameUrl = location.href
    log.push(entry)
  }

  /** 限速：同一签名 10 秒内最多关 2 次，挡住「点了没反应的假关闭按钮」 */
  function allowed(signature) {
    var now = Date.now()
    var hits = lastClosedAt[signature] || []
    hits = hits.filter(function (at) {
      return now - at < SAME_SIG_WINDOW_MS
    })
    lastClosedAt[signature] = hits
    return hits.length < SAME_SIG_LIMIT
  }

  function markClosed(signature) {
    var hits = lastClosedAt[signature] || []
    hits.push(Date.now())
    lastClosedAt[signature] = hits
  }

  /**
   * 项目级自定义选择器：命中即点，不做语义判断 —— 这是用户自己指定的，
   * 比启发式可信。一轮只处理最先命中的一条规则，避免一次点掉好几个按钮。
   */
  function sweepCustom() {
    var list = window.__flowpilotPopupSelectors
    if (!Array.isArray(list) || !list.length) return 0
    for (var i = 0; i < list.length; i++) {
      var selector = list[i]
      if (typeof selector !== 'string' || !selector) continue
      var nodes
      try {
        nodes = document.querySelectorAll(selector)
      } catch (e) {
        // 选择器写错只跳过这一条：不能让整段守护脚本失效
        continue
      }
      var count = 0
      for (var j = 0; j < nodes.length && j < 3; j++) {
        var el = nodes[j]
        if (!visible(el)) continue
        var signature = 'custom|' + selector + '|' + textOf(el).slice(0, 24)
        if (!allowed(signature)) continue
        activate(el)
        markClosed(signature)
        record({
          containerSelector: cssPath(el.parentElement) || cssPath(el),
          container: signatureOf(el.parentElement || el),
          controlSelector: cssPath(el),
          control: 'custom ' + selector,
          rule: 'custom'
        })
        count++
      }
      if (count > 0) return count
    }
    return 0
  }

  function tryClose(box, requireNotice) {
    if (!box || !box.isConnected || !visible(box)) return null
    if (!floating(box)) return null

    var text = textOf(box)
    // 结构兜底扫描（class 不认识）必须带通知语义：否则任何大号 fixed 容器都会被误判成浮层
    if (requireNotice && !NOTICE_TEXT.test(text.slice(0, 200))) return null
    // 带输入控件的浮层是业务流程的一部分（登录、下单、筛选），除非它是明显的通知
    if (hasForm(box) && !NOTICE_TEXT.test(text.slice(0, 200))) return null

    var control = controlIn(box)
    if (!control) return null

    var signature = signatureOf(box)
    if (!allowed(signature)) return null

    activate(control)
    markClosed(signature)
    record({
      containerSelector: cssPath(box),
      container: signature,
      controlSelector: cssPath(control),
      control: controlLabel(control).replace(/\s+/g, ' ').trim().slice(0, 80),
      rule: 'heuristic'
    })
    return signature
  }

  /**
   * 结构兜底：class 完全不认识的「通知类」全屏弹层。
   *
   * 判定同时满足四条才会点，防止误杀业务容器：
   *  1. 尺寸占视口大半（宽≥50%、高≥40%），position fixed / absolute，z-index ≥ 50；
   *  2. 文本含通知语义（NOTICE_TEXT：通知 / 公告 / 提示 / 更新 / 升级 / 错误 …）；
   *  3. 内部有「明确关闭语义」的控件（关闭 / 知道了 / × …，业务按钮「确定/同意」不算）；
   *  4. 同一签名 10 秒内最多关两次（限速复用 allowed）。
   * 每 3 秒最多跑一次：遍历上百个节点的几何计算不能跟着 1.2s 的节拍走。
   */
  var lastStructuralAt = 0
  function sweepStructural() {
    var now = Date.now()
    if (now - lastStructuralAt < 3000) return 0
    lastStructuralAt = now
    var vw = window.innerWidth || 0
    var vh = window.innerHeight || 0
    if (!vw || !vh) return 0
    var all
    try {
      all = document.querySelectorAll('div,section,aside')
    } catch (e) {
      return 0
    }
    var count = 0
    var limit = Math.min(all.length, 300)
    for (var i = 0; i < limit; i++) {
      var el = all[i]
      var rect = el.getBoundingClientRect()
      if (rect.width < vw * 0.5 || rect.height < vh * 0.4) continue
      var style = window.getComputedStyle(el)
      if (!style) continue
      if (style.position !== 'fixed' && style.position !== 'absolute') continue
      var z = parseInt(style.zIndex, 10)
      if (isNaN(z) || z < 50) continue
      if (tryClose(el, true)) count++
    }
    return count
  }

  /** 全量扫描：容器数量上限 40，避免在超长列表页上产生可观开销 */
  function sweep() {
    if (window.__flowpilotPopupPause) return 0
    var found
    try {
      found = document.querySelectorAll(CONTAINER_SEL)
    } catch (e) {
      return 0
    }
    // 自定义选择器优先：它是「启发式认不出来」时的唯一出口
    var count = sweepCustom()
    var limit = Math.min(found.length, 40)
    for (var i = 0; i < limit; i++) {
      if (tryClose(found[i])) count++
    }
    // 常规容器没命中时再走结构兜底：class 全是随机 hash 的弹层靠它
    if (count === 0) count += sweepStructural()
    return count
  }
  window.__flowpilotPopupSweep = sweep

  var pending = null
  function scheduleSweep() {
    if (pending) return
    pending = setTimeout(function () {
      pending = null
      try {
        sweep()
      } catch (e) {}
    }, 350)
  }

  try {
    var observer = new MutationObserver(function (records) {
      for (var i = 0; i < records.length; i++) {
        var added = records[i].addedNodes
        for (var j = 0; j < added.length; j++) {
          var node = added[j]
          if (node && node.nodeType === 1) {
            // 只看「新插入的这一支有没有浮层」：整页扫描交给定时器，避免高亮动画引发空转
            if (node.matches && node.matches(CONTAINER_SEL)) {
              scheduleSweep()
              return
            }
            if (node.querySelector && node.querySelector(CONTAINER_SEL)) {
              scheduleSweep()
              return
            }
          }
        }
      }
    })
    observer.observe(document.documentElement || document, { childList: true, subtree: true })
  } catch (e) {}

  // 兜底节拍：有些浮层是「已在 DOM 里、只切换 display」的，MutationObserver 收不到插入
  try {
    setInterval(function () {
      try {
        sweep()
      } catch (e) {}
    }, SWEEP_INTERVAL_MS)
  } catch (e) {}

  // 首屏可能已经带着浮层，注入后立刻扫一轮
  try {
    sweep()
  } catch (e) {}
})()
`

/** 把页面侧回传的任意 JSON 收敛成稳定结构：字段缺失也要能显示，不能整条丢掉 */
function normalizeRecords(raw: unknown): PopupDismissalRecord[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((item) => {
      const value = (item ?? {}) as Record<string, unknown>
      const containerSelector = String(value.containerSelector ?? '')
      const controlSelector = String(value.controlSelector ?? '')
      return {
        containerSelector,
        container: String(value.container ?? ''),
        controlSelector,
        control: String(value.control ?? ''),
        rule: value.rule === 'custom' ? ('custom' as const) : ('heuristic' as const),
        frameUrl: String(value.frameUrl ?? ''),
        ts: Number(value.ts) || Date.now()
      }
    })
    // 两条路径都是空的记录没有定位价值，直接丢弃
    .filter((item) => item.containerSelector || item.controlSelector || item.container)
}

/**
 * 只取走累计的关闭记录，不额外触发扫描。
 *
 * 常驻脚本自己按节拍扫，编辑器里还需要「实时看到关了什么」，
 * 所以把「读日志」和「主动扫一次」拆成两个入口：定时推送走这里，避免每秒多扫一遍。
 *
 * **必须遍历所有 frame**：典型的业务系统把内容装在 iframe 里（如 `#amzv-web`），
 * 弹窗由 iframe 内的 document 渲染，记录也只存在那个 frame 的 `__flowpilotPopupLog`。
 * 只读主 frame 会让「iframe 里明明关了浮层」表现为「什么都没发生」。
 */
export async function drainPopupLog(page: Page): Promise<PopupDismissalRecord[]> {
  const records: PopupDismissalRecord[] = []
  for (const frame of page.frames()) {
    const drained = await frame
      .evaluate(() => {
        const guard = globalThis as unknown as { __flowpilotPopupLog?: unknown[] }
        const log = Array.isArray(guard.__flowpilotPopupLog) ? guard.__flowpilotPopupLog.splice(0) : []
        return log
      })
      .catch(() => [] as unknown[])
    records.push(...normalizeRecords(drained))
  }
  return records
}

/**
 * 进程侧主动清扫脚本：**不依赖常驻守卫**，由主进程在节点边界对每个 frame 执行。
 *
 * 为什么需要它：`context.addInitScript` 对普通页面可靠，但业务系统的内容 iframe
 * （about:blank + document.write、动态插入的 srcdoc 等）经常错过注入时机 ——
 * 常驻守卫根本没在跑，页面就永远等不到「自动关闭」。
 * 这里用与常驻守卫相同的判定（大面积浮层 + 通知语义 + 明确关闭控件），
 * 但由主进程主动调用，不依赖页面侧的定时器与 MutationObserver。
 */
export const POPUP_SWEEP_ONCE_SCRIPT = String.raw`(() => {
  var out = []
  var NOTICE = /通知|提示|公告|更新|升级|版本|错误|失败|异常|警告|notice|notify|update|upgrade|error|alert|warning|toast|banner/i
  var CLOSE = /close|dismiss|关闭|关掉|稍后|以后|知道了|明白|忽略|跳过|不再提示|cancel|skip|later|not now|got it|ok\b|[×✕✖]/i
  var RISKY = /登录|登入|注册|密码|验证码|支付|付款|转账|删除|注销|解绑|授权|绑定|sign\sin|log\sin|password|payment|delete|remove|authorize/i
  var vw = window.innerWidth || 0
  var vh = window.innerHeight || 0
  if (!vw || !vh) return out
  var nodes
  try { nodes = document.querySelectorAll('div,section,aside') } catch (e) { return out }
  var limit = Math.min(nodes.length, 300)
  for (var i = 0; i < limit; i++) {
    var el = nodes[i]
    var rect = el.getBoundingClientRect()
    if (rect.width < vw * 0.5 || rect.height < vh * 0.4) continue
    var style = window.getComputedStyle(el)
    if (!style) continue
    if (style.position !== 'fixed' && style.position !== 'absolute') continue
    var z = parseInt(style.zIndex, 10)
    if (isNaN(z) || z < 50) continue
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue
    var text = (el.textContent || '').replace(/\s+/g, ' ')
    if (!NOTICE.test(text.slice(0, 200))) continue
    var controls
    try {
      controls = el.querySelectorAll('button,a,[role="button"],[aria-label],[class*="close"],[class*="Close"]')
    } catch (e) { continue }
    var hit = null
    for (var j = 0; j < controls.length && j < 80; j++) {
      var b = controls[j]
      var bRect = b.getBoundingClientRect()
      if (bRect.width < 1 || bRect.height < 1) continue
      var bStyle = window.getComputedStyle(b)
      if (!bStyle || bStyle.visibility === 'hidden' || bStyle.display === 'none') continue
      var label = (b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '') + ' ' + (b.getAttribute('class') || '') + ' ' + (b.textContent || '').slice(0, 24)
      if (!CLOSE.test(label)) continue
      if (RISKY.test((b.textContent || '').slice(0, 24))) continue
      hit = b
      break
    }
    if (!hit) continue
    try {
      var r = hit.getBoundingClientRect()
      var opts = { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }
      try { hit.dispatchEvent(new PointerEvent('pointerdown', opts)) } catch (e) {}
      try { hit.dispatchEvent(new MouseEvent('mousedown', opts)) } catch (e) {}
      try { hit.dispatchEvent(new MouseEvent('mouseup', opts)) } catch (e) {}
      hit.click()
    } catch (e) {}
    out.push({
      containerSelector: '',
      container: String(el.getAttribute('class') || '').slice(0, 80),
      controlSelector: '',
      control: String(hit.getAttribute('class') || hit.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80),
      rule: 'heuristic'
    })
  }
  return out
})()`

/**
 * 主进程侧「识别」脚本：只找「通知类浮层 + 它里面的关闭控件」，返回两者的 CSS 路径，
 * **不点击**。点击交给 Playwright 的真实鼠标事件 —— 页面内的 `el.click()` 是合成事件，
 * 对依赖 pointer/mousedown 或自定义组件的弹窗经常「点了没反应」，
 * 表现为日志说关了、画面里弹窗还在。
 */
export const POPUP_FIND_TARGETS_SCRIPT = String.raw`(() => {
  function safeClass(name) { return /^[A-Za-z_-][A-Za-z0-9_-]*$/.test(name) }
  function cssPath(el) {
    if (!el || el.nodeType !== 1) return ''
    if (el.id) {
      return safeClass(el.id) ? '#' + el.id : '[id="' + String(el.id).replace(/"/g, '') + '"]'
    }
    var parts = []
    var node = el
    var depth = 0
    while (node && node.nodeType === 1 && depth < 5) {
      if (node.id) {
        parts.unshift(safeClass(node.id) ? '#' + node.id : '[id="' + String(node.id).replace(/"/g, '') + '"]')
        break
      }
      var piece = node.tagName.toLowerCase()
      var classes = String(node.getAttribute('class') || '').split(/\s+/)
      var used = 0
      for (var i = 0; i < classes.length && used < 2; i++) {
        var name = classes[i]
        if (!name || !safeClass(name) || /\d{3,}/.test(name)) continue
        piece += '.' + name
        used++
      }
      var parent = node.parentElement
      if (parent) {
        var sameTag = 0
        var index = 0
        for (var j = 0; j < parent.children.length; j++) {
          var sibling = parent.children[j]
          if (sibling.tagName !== node.tagName) continue
          sameTag++
          if (sibling === node) index = sameTag
        }
        if (sameTag > 1) piece += ':nth-of-type(' + index + ')'
      }
      parts.unshift(piece)
      node = parent
      depth++
    }
    return parts.join(' > ')
  }
  var NOTICE = /通知|提示|公告|更新|升级|版本|错误|失败|异常|警告|notice|notify|update|upgrade|error|alert|warning|toast|banner/i
  var CLOSE = /close|dismiss|关闭|关掉|稍后|以后|知道了|明白|忽略|跳过|不再提示|cancel|skip|later|not now|got it|ok\b|[×✕✖]/i
  var RISKY = /登录|登入|注册|密码|验证码|支付|付款|转账|删除|注销|解绑|授权|绑定|sign\sin|log\sin|password|payment|delete|remove|authorize/i
  var out = []
  var vw = window.innerWidth || 0
  var vh = window.innerHeight || 0
  if (!vw || !vh) return out
  var nodes
  try { nodes = document.querySelectorAll('div,section,aside') } catch (e) { return out }
  for (var i = 0; i < nodes.length && out.length < 4; i++) {
    var el = nodes[i]
    var rect = el.getBoundingClientRect()
    if (rect.width < vw * 0.3 || rect.height < vh * 0.25) continue
    var style = window.getComputedStyle(el)
    if (!style) continue
    if (style.position !== 'fixed' && style.position !== 'absolute') continue
    var z = parseInt(style.zIndex, 10)
    if (isNaN(z) || z < 20) continue
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue
    var text = (el.textContent || '').replace(/\s+/g, ' ')
    if (!NOTICE.test(text.slice(0, 200))) continue
    var controls
    try {
      controls = el.querySelectorAll('button,a,[role="button"],[aria-label],[class*="close"],[class*="Close"]')
    } catch (e) { continue }
    var best = null
    var bestScore = 0
    for (var j = 0; j < controls.length && j < 80; j++) {
      var b = controls[j]
      var bRect = b.getBoundingClientRect()
      if (bRect.width < 1 || bRect.height < 1) continue
      var bStyle = window.getComputedStyle(b)
      if (!bStyle || bStyle.visibility === 'hidden' || bStyle.display === 'none') continue
      var bText = (b.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 24)
      var label = (b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '') + ' ' + (b.getAttribute('class') || '') + ' ' + bText
      if (!CLOSE.test(label)) continue
      if (RISKY.test(bText)) continue
      // 文案类（关闭 / 知道了）最可信，图标类（× / close class）次之，其余兜底
      var score = 1
      if (/关闭|知道了|稍后|忽略|取消|不再提示/.test(bText)) score = 3
      else if (/close|dismiss/i.test(label)) score = 2
      if (score > bestScore) { bestScore = score; best = b }
    }
    if (!best) continue
    out.push({ container: cssPath(el), control: cssPath(best), text: text.slice(0, 80) })
  }

  /**
   * 文本反查兜底：结构扫描没命中时，从「明确关闭语义的按钮」向上找通知类容器。
   * 覆盖「弹窗容器既不是 fixed/absolute、class 也不含关键词」的站点（如居中卡片 + 普通 div）。
   * 门槛仍保留：最近的、面积 ≥ 25% 视口且文本含通知语义的祖先才算数。
   */
  if (!out.length) {
    var buttons
    try { buttons = document.querySelectorAll('button,[role="button"]') } catch (e) { return out }
    for (var k = 0; k < buttons.length && out.length < 2 && k < 40; k++) {
      var btn = buttons[k]
      var bRect2 = btn.getBoundingClientRect()
      if (bRect2.width < 1 || bRect2.height < 1) continue
      var bStyle2 = window.getComputedStyle(btn)
      if (!bStyle2 || bStyle2.display === 'none' || bStyle2.visibility === 'hidden') continue
      var bText2 = (btn.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 24)
      var label2 = (btn.getAttribute('aria-label') || '') + ' ' + (btn.getAttribute('title') || '') + ' ' + (btn.getAttribute('class') || '') + ' ' + bText2
      if (!CLOSE.test(label2)) continue
      if (RISKY.test(bText2)) continue
      var box = btn.parentElement
      var depth = 0
      while (box && depth < 8) {
        var boxRect = box.getBoundingClientRect()
        if (boxRect.width >= vw * 0.25 && boxRect.height >= vh * 0.2) {
          var boxText = (box.textContent || '').replace(/\s+/g, ' ')
          if (NOTICE.test(boxText.slice(0, 200))) {
            out.push({ container: cssPath(box), control: cssPath(btn), text: boxText.slice(0, 80) })
            break
          }
        }
        box = box.parentElement
        depth++
      }
    }
  }
  return out
})()`

/**
 * 用 Playwright 真实鼠标点击关闭通知类浮层，返回关闭记录。
 *
 * 与页面脚本清扫的区别：这里点击走 CDP 的真实鼠标事件（与人工操作等价），
 * 不依赖页面组件是否监听 `el.click()` 合成事件 —— 「日志显示关了、画面里还在」
 * 基本都出在这一步。
 */
export async function dismissPopupsByMouse(page: Page): Promise<PopupDismissalRecord[]> {
  const records: PopupDismissalRecord[] = []
  for (const frame of page.frames()) {
    const targets = (await frame
      .evaluate(POPUP_FIND_TARGETS_SCRIPT)
      .catch(() => [] as unknown[])) as Array<{ container: string; control: string; text: string }>
    for (const target of Array.isArray(targets) ? targets.slice(0, 3) : []) {
      if (!target.control) continue
      const ok = await frame
        .locator(target.control)
        .first()
        .click({ timeout: 1500 })
        .then(() => true)
        .catch(() => false)
      if (!ok) continue
      records.push({
        containerSelector: target.container,
        container: String(target.text || '').slice(0, 80),
        controlSelector: target.control,
        control: '真实鼠标点击',
        rule: 'heuristic',
        frameUrl: frame.url(),
        ts: Date.now()
      })
      // 给页面一点时间处理关闭（动画/状态更新），再继续下一个目标
      await new Promise((resolve) => setTimeout(resolve, 180))
    }
  }
  return records
}

/**
 * 主进程侧主动清扫：对每个 frame 执行一次 POPUP_SWEEP_ONCE_SCRIPT，返回关闭记录。
 * 与 dismissPopups（页面守卫）互补：守卫没注入/没跑时它仍然有效。
 */
export async function sweepPopupsNow(page: Page): Promise<PopupDismissalRecord[]> {
  const records: PopupDismissalRecord[] = []
  for (const frame of page.frames()) {
    const raw = await frame.evaluate(POPUP_SWEEP_ONCE_SCRIPT).catch(() => [] as unknown[])
    records.push(...normalizeRecords(raw))
  }
  return records
}

/** 诊断：各 frame 里仍可见的 dialog / modal / popup（class + 文案） */
export async function diagnosePopups(
  page: Page
): Promise<Array<{ frameUrl: string; cls: string; text: string }>> {
  const out: Array<{ frameUrl: string; cls: string; text: string }> = []
  for (const frame of page.frames()) {
    const list = (await frame.evaluate(POPUP_DIAGNOSE_SCRIPT).catch(() => [])) as Array<{
      cls: string
      text: string
    }>
    for (const item of Array.isArray(list) ? list : []) {
      out.push({ frameUrl: frame.url(), cls: item.cls, text: item.text })
    }
  }
  return out
}

/**
 * 节点失败时的浮层诊断：把「页面上仍然可见的 dialog / modal / popup」列出来
 * （class + 文案，最多 3 条）。
 *
 * 为什么需要它：守卫只关「有明确关闭语义」的浮层，业务弹窗（确定 / 同意 / 带输入框）
 * 会被刻意跳过 —— 但失败报错里只有「元素不可见 / 超时」，看不出是被弹窗挡住的。
 * 把当时挡路的浮层写进错误消息，用户才知道是把哪个弹窗加进自定义选择器。
 */
export const POPUP_DIAGNOSE_SCRIPT = String.raw`(() => {
  var out = []
  var CONTAINER_SEL = '[role="dialog"],[role="alertdialog"],[aria-modal="true"],[class*="modal"],[class*="Modal"],[class*="dialog"],[class*="Dialog"],[class*="popup"],[class*="Popup"]'
  var nodes = []
  try { nodes = document.querySelectorAll(CONTAINER_SEL) } catch (e) { return out }
  for (var i = 0; i < nodes.length && out.length < 3; i++) {
    var el = nodes[i]
    var rect = el.getBoundingClientRect()
    if (rect.width < 1 || rect.height < 1) continue
    var style = window.getComputedStyle(el)
    if (!style || style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue
    var text = (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 100)
    if (!text) continue
    out.push({ cls: String(el.getAttribute('class') || '').slice(0, 60), text: text })
  }
  return out
})()`

/**
 * 主动清扫一次并取走累计的关闭记录。
 *
 * 点击被浮层拦住时用：不必等 MutationObserver / 定时器节拍，立刻扫一遍再取记录。
 */
export async function dismissPopups(page: Page): Promise<PopupDismissalRecord[]> {
  // 同样遍历所有 frame：主文档被遮住时，真正需要清扫的浮层往往在业务 iframe 里
  for (const frame of page.frames()) {
    await frame
      .evaluate(() => {
        const guard = globalThis as unknown as { __flowpilotPopupSweep?: () => number }
        try {
          guard.__flowpilotPopupSweep?.()
        } catch {
          // 页面自己的报错不该中断运行流程
        }
      })
      .catch(() => undefined)
  }
  return drainPopupLog(page)
}
