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

  function tryClose(box) {
    if (!box || !box.isConnected || !visible(box)) return null
    if (!floating(box)) return null

    var text = textOf(box)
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
 */
export async function drainPopupLog(page: Page): Promise<PopupDismissalRecord[]> {
  const drained = await page
    .evaluate(() => {
      const guard = globalThis as unknown as { __flowpilotPopupLog?: unknown[] }
      const log = Array.isArray(guard.__flowpilotPopupLog) ? guard.__flowpilotPopupLog.splice(0) : []
      return log
    })
    .catch(() => [] as unknown[])
  return normalizeRecords(drained)
}

/**
 * 主动清扫一次并取走累计的关闭记录。
 *
 * 点击被浮层拦住时用：不必等 MutationObserver / 定时器节拍，立刻扫一遍再取记录。
 */
export async function dismissPopups(page: Page): Promise<PopupDismissalRecord[]> {
  await page
    .evaluate(() => {
      const guard = globalThis as unknown as { __flowpilotPopupSweep?: () => number }
      try {
        guard.__flowpilotPopupSweep?.()
      } catch {
        // 页面自己的报错不该中断运行流程
      }
    })
    .catch(() => undefined)
  return drainPopupLog(page)
}
