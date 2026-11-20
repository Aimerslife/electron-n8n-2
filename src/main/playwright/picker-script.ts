/**
 * 注入到目标页面的拾取脚本。
 *
 * 设计要点：
 *  1. 高亮层放在 Shadow DOM 里 —— 目标站点的 CSS 无法污染它（关键：很多站点有
 *     `div { border: 0 !important }` 这类全局规则，普通层会被打回原形）。
 *  2. 拾取态下在捕获阶段拦截 mousedown / mouseup / click，避免点击穿透触发站点自身逻辑；
 *     但**不拦截 mousemove**，这样悬停高亮才能跟随鼠标。
 *  3. 采集信息时只取「结构信息 + 祖先路径」，不做选择器判定 —— 选择器由主进程用
 *     Playwright 真实回测唯一性（locator.count()），页面侧的猜测不可信。
 */
export const PICKER_INIT_SCRIPT = String.raw`
(() => {
  if (window.__flowpilotPicker) return
  window.__flowpilotPicker = true

  var state = { picking: false, hovered: null, box: null, host: null }

  function ensureOverlay() {
    if (state.host && state.host.isConnected) return
    var host = document.createElement('div')
    host.style.cssText =
      'position:fixed;top:0;left:0;width:0;height:0;pointer-events:none;z-index:2147483647'
    var shadow = host.attachShadow({ mode: 'open' })
    var box = document.createElement('div')
    box.style.cssText = [
      'position:fixed',
      'box-sizing:border-box',
      'pointer-events:none',
      'display:none',
      'border:2px solid #000',
      'background:rgba(0,0,0,0.14)',
      'border-radius:2px',
      'transition:none'
    ].join(';')
    shadow.appendChild(box)
    ;(document.documentElement || document.body).appendChild(host)
    state.host = host
    state.box = box
  }

  function drawBox(rect) {
    ensureOverlay()
    if (!rect) {
      state.box.style.display = 'none'
      return
    }
    state.box.style.display = 'block'
    state.box.style.left = rect.left + 'px'
    state.box.style.top = rect.top + 'px'
    state.box.style.width = rect.width + 'px'
    state.box.style.height = rect.height + 'px'
  }

  function stableClasses(el) {
    var out = []
    var classes = el.classList || []
    for (var i = 0; i < classes.length; i++) {
      var name = classes[i]
      // 过滤 CSS-in-JS 的随机类名：含长哈希、含数字尾缀的一律放弃
      if (/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(name) && name.length <= 40 && !/[0-9a-f]{6,}/i.test(name)) {
        out.push(name)
      }
    }
    return out.slice(0, 3)
  }

  function pathSegments(el) {
    var segments = []
    var current = el
    while (current && current.nodeType === 1 && segments.length < 12) {
      var index = 1
      var sibling = current
      while (sibling.previousElementSibling) {
        sibling = sibling.previousElementSibling
        if (sibling.tagName === current.tagName) index++
      }
      segments.unshift({
        tag: current.tagName.toLowerCase(),
        id: current.id || null,
        classes: stableClasses(current),
        nth: index
      })
      if (current.id) break
      current = current.parentElement
    }
    return segments
  }

  /**
   * 结构定位键：从 documentElement 到元素的「同名兄弟序号」链。
   * 必须与渲染层 lib/dom-tree.ts 的生成规则完全一致（tag[nth-of-type]），
   * 否则「点击页面 → 定位结构图节点」会错位。
   */
  function treePathOf(el) {
    var chain = []
    var current = el
    while (current && current.nodeType === 1) {
      var index = 1
      var sibling = current
      while (sibling.previousElementSibling) {
        sibling = sibling.previousElementSibling
        if (sibling.tagName === current.tagName) index++
      }
      chain.unshift(current.tagName.toLowerCase() + '[' + index + ']')
      current = current.parentElement
    }
    return '/' + chain.join('/')
  }

  function describe(el) {
    var rect = el.getBoundingClientRect()
    var attrs = {}
    var attributes = el.attributes || []
    for (var i = 0; i < attributes.length; i++) {
      var name = attributes[i].name
      if (name === 'style') continue
      attrs[name] = attributes[i].value
    }
    var text = (el.textContent || '').replace(/\s+/g, ' ').trim()
    return {
      tag: el.tagName.toLowerCase(),
      id: el.id || null,
      classes: Array.prototype.slice.call(el.classList || []),
      text: text.slice(0, 160),
      attributes: attrs,
      boundingBox: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      segments: pathSegments(el),
      treePath: treePathOf(el)
    }
  }

  function onMouseMove(event) {
    if (!state.picking) return
    var el = document.elementFromPoint(event.clientX, event.clientY)
    if (!el || el === state.hovered) return
    if (state.host && state.host.contains(el)) return
    state.hovered = el
    drawBox(el.getBoundingClientRect())
  }

  function blockEvent(event) {
    if (!state.picking) return
    event.preventDefault()
    event.stopImmediatePropagation()
  }

  function onClick(event) {
    if (!state.picking) return
    blockEvent(event)
    var el = event.target
    if (!el || el.nodeType !== 1) return
    var payload = describe(el)
    if (typeof window.__flowpilotPick === 'function') window.__flowpilotPick(payload)
  }

  window.__flowpilotSetPicking = function (enabled) {
    state.picking = !!enabled
    if (!enabled) {
      state.hovered = null
      drawBox(null)
    } else {
      ensureOverlay()
    }
  }

  /**
   * treePath（形如 /html[1]/body[1]/div[2]）→ 元素。
   * 结构图节点的 treePath 与上面的 treePathOf 同构，按「同名兄弟序号」逐层下探就能精确命中。
   * 它比 cssPath 可靠：表格行的 class 组合必然重复，querySelector 只会拿到第一行。
   */
  function elementByTreePath(treePath) {
    var segments = String(treePath || '').split('/')
    var el = null
    for (var i = 0; i < segments.length; i++) {
      // 路径以 / 开头，split 后首段是空串
      if (!segments[i]) continue
      var matched = /^([a-z0-9-]+)\[(\d+)\]$/i.exec(segments[i])
      if (!matched) return null
      var tag = matched[1].toLowerCase()
      var index = Number(matched[2])
      if (!el) {
        if (tag !== 'html' || index !== 1) return null
        el = document.documentElement
        continue
      }
      var count = 0
      var children = el.children || []
      var hit = null
      for (var j = 0; j < children.length; j++) {
        if (children[j].tagName.toLowerCase() !== tag) continue
        count++
        if (count === index) {
          hit = children[j]
          break
        }
      }
      if (!hit) return null
      el = hit
    }
    return el
  }

  window.__flowpilotSetHighlight = function (selector, scroll, treePath) {
    if (!selector && !treePath) {
      drawBox(null)
      return
    }
    try {
      // treePath 优先（精确到具体那一行）；解析不出来再退回 cssPath，兼容页面在快照之后改过结构的情况
      var el = treePath ? elementByTreePath(treePath) : null
      if (!el && selector) el = document.querySelector(selector)
      if (el && scroll) {
        // 结构图里点到的节点可能离当前视口很远，先滚过去再取框
        el.scrollIntoView({ block: 'center', inline: 'nearest' })
      }
      drawBox(el ? el.getBoundingClientRect() : null)
    } catch (error) {
      drawBox(null)
    }
  }

  window.__flowpilotElementAt = function (x, y) {
    var el = document.elementFromPoint(x, y)
    return el ? describe(el) : null
  }

  document.addEventListener('mousemove', onMouseMove, true)
  document.addEventListener('mousedown', blockEvent, true)
  document.addEventListener('mouseup', blockEvent, true)
  document.addEventListener('click', onClick, true)
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', ensureOverlay)
  } else {
    ensureOverlay()
  }
})()
`
