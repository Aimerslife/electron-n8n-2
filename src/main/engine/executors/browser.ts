/**
 * 页面工作流（M4）的节点执行器。
 *
 * 会话策略：一次运行内**复用同一个浏览器会话**（存在 run 级共享变量里），
 * 运行结束时由引擎统一回收 —— 避免每个节点都新开一个 Chromium 导致进程爆炸。
 */
import { existsSync, mkdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { Frame, FrameLocator, Locator, Page } from 'playwright-core'
import type { NodeExecutor, RunContext } from '../registry'
import { resolveTemplate } from '../template'
import { browserPool } from '../../playwright/pool'
import { frameChainOf } from '../../playwright/frame-chain'
import { workflowDao } from '../../store/dao/workflow.dao'
import { BrowserSession } from '../../playwright/session'
import { browserLog } from '../../utils/logger'

const SESSION_VAR = '__browserSessionId'

/**
 * 节点边界的中止检查。
 *
 * 浏览器操作本身不可中断到半步，但「停止」至少要在每个节点开始时立刻生效；
 * 否则用户点了停止，界面还要再等一个 30s 超时才有反应。
 */
function throwIfAborted(ctx: RunContext): void {
  if (ctx.signal.aborted) {
    const error = new Error('运行已中止')
    error.name = 'AbortError'
    throw error
  }
}

/** 可被停止打断的等待：`setTimeout` 不会理会 AbortSignal，长等待必须自己实现 */
function abortableSleep(ctx: RunContext, ms: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (ctx.signal.aborted) {
      const error = new Error('运行已中止')
      error.name = 'AbortError'
      reject(error)
      return
    }
    const timer = setTimeout(() => {
      ctx.signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      const error = new Error('运行已中止')
      error.name = 'AbortError'
      reject(error)
    }
    ctx.signal.addEventListener('abort', onAbort, { once: true })
  })
}

export async function acquirePage(ctx: RunContext): Promise<Page> {
  const cached = ctx.vars[SESSION_VAR]
  if (typeof cached === 'string') {
    const session = browserPool.get(cached)
    if (session) return session.getPage()
    // 会话已关闭（页面崩溃/被关闭）：清掉缓存，重新开一个
    delete ctx.vars[SESSION_VAR]
  }

  /**
   * 配额前置检查：编排项目里每条页面工作流的运行都会各开一个浏览器会话，
   * 不设上限时「同时保留的 Chromium 数量」只取决于画布有多少节点。
   */
  const limit = Math.min(
    ctx.maxBrowsers && ctx.maxBrowsers > 0 ? ctx.maxBrowsers : Number.POSITIVE_INFINITY,
    ctx.maxPages && ctx.maxPages > 0 ? ctx.maxPages : Number.POSITIVE_INFINITY
  )
  if (Number.isFinite(limit) && browserPool.countForRun(ctx.runId) >= limit) {
    throw new Error(
      `已达浏览器配额上限（${limit} 个）：请在项目检查器里调整「最大浏览器数 / 最大页数」后再运行`
    )
  }

  const workflow = ctx.workflowId ? workflowDao.get(ctx.workflowId) : null
  const opened = await browserPool.open({
    workflowId: ctx.workflowId ?? 'adhoc',
    loginMode: workflow?.loginMode ?? 'guest',
    workspaceDir: ctx.workspaceDir,
    url: 'about:blank',
    // 与编辑器预览保持同一桌面视口：两端视口不同会让同一页面出现两种布局
    viewport: { width: 1440, height: 900 },
    // 带上运行 id：运行卡片的 CPU / 内存只统计这次运行自己的浏览器进程
    runId: ctx.runId,
    headless: ctx.headless,
    // 登录态按凭证复用：同一网站的多条工作流共享一份快照
    credentialId: workflow?.credentialId ?? null,
    defaultTimeoutMs: ctx.defaultTimeoutMs
  })
  ctx.vars[SESSION_VAR] = opened.sessionId
  return browserPool.require(opened.sessionId).getPage()
}

/**
 * 节点过程快照：测试运行时每个页面类节点执行完留一张图，供编辑器「运行过程」面板回看。
 *
 * 只走内存（dataURL 广播），不落盘 —— 落盘由失败取证负责，两者职责不同：
 * 取证是事后排查的凭据，过程快照是「运行到这一步时页面长什么样」的演示。
 * 没有会话（节点没碰过浏览器）或取不到画面时返回 null，调用方直接跳过。
 */
export async function captureNodeShot(
  vars: Record<string, unknown>
): Promise<{ dataUrl: string; width: number; height: number } | null> {
  const sessionId = vars[SESSION_VAR]
  if (typeof sessionId !== 'string') return null
  const session = browserPool.get(sessionId)
  if (!session) return null
  try {
    const buffer = await session.getPage().screenshot({ type: 'jpeg', quality: 55 })
    const viewport = session.currentViewport
    return {
      dataUrl: `data:image/jpeg;base64,${buffer.toString('base64')}`,
      width: viewport.width,
      height: viewport.height
    }
  } catch (error) {
    browserLog.warn('节点过程快照采集失败', error)
    return null
  }
}

/** 运行结束时回收本次运行创建的内嵌浏览器会话 */
export async function releaseRunBrowser(vars: Record<string, unknown>): Promise<void> {
  const sessionId = vars[SESSION_VAR]
  if (typeof sessionId !== 'string') return
  delete vars[SESSION_VAR]
  await browserPool.close(sessionId).catch(() => undefined)
}

/**
 * 运行结束时不回收，改为把会话交给编辑器（测试运行专用）。
 * 返回会话 id 供 run:end 事件带回去；没有浏览器会话时返回 null。
 */
export function preserveRunBrowser(vars: Record<string, unknown>): string | null {
  const sessionId = vars[SESSION_VAR]
  if (typeof sessionId !== 'string') return null
  delete vars[SESSION_VAR]
  return browserPool.adopt(sessionId) ? sessionId : null
}

/**
 * 失败取证：把当前页面截下来存盘，返回文件路径。
 *
 * 只在「本次运行已经开过浏览器」时才有意义 —— 失败现场一旦随会话回收就再也拿不到了，
 * 截图是用户事后判断「是页面没加载出来，还是选择器写错了」的唯一凭据。
 */
export async function captureFailureScreenshot(
  vars: Record<string, unknown>,
  downloadDir: string
): Promise<string | null> {
  const sessionId = vars[SESSION_VAR]
  if (typeof sessionId !== 'string') return null
  const session = browserPool.get(sessionId)
  if (!session) return null
  try {
    const dir = join(downloadDir, 'screenshots')
    mkdirSync(dir, { recursive: true })
    const target = join(dir, `fail-${Date.now()}.png`)
    await session.getPage().screenshot({ path: target })
    browserLog.info('失败截图已保存', { path: target })
    return target
  } catch (error) {
    // 页面可能已经崩溃或正在导航：取证失败不能反过来影响运行结果
    browserLog.warn('失败截图未能保存', error)
    return null
  }
}

function numeric(value: unknown, fallback: number): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

function screenshotDir(ctx: RunContext): string {
  const dir = join(ctx.downloadDir, 'screenshots')
  mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * 元素定位的作用域根：配置了 `frameSelector` 时先进入 iframe。
 *
 * Playwright 的 locator **不会穿透 iframe** —— `page.locator()` 只能看到主文档，
 * 跨 frame 必须显式 `frameLocator()`。这里留空时保持原语义（主页面），
 * 所以老工作流的配置与行为完全不变。
 */
function locatorRoot(page: Page, config: Record<string, unknown>): Page | FrameLocator {
  const raw = String(config.frameSelector ?? '').trim()
  if (!raw) return page
  /**
   * 支持链式语法 `#outer >> #inner`：拾取器在嵌套 iframe 里拾取元素时会把
   * 整条 iframe 链记下来，这里逐层进入。单层时就是一次 frameLocator。
   */
  let root: Page | FrameLocator = page
  for (const selector of raw
    .split('>>')
    .map((item) => item.trim())
    .filter(Boolean)) {
    root = root.frameLocator(selector)
  }
  return root
}

/**
 * 没配「所在 iframe」时，自动识别元素实际落在哪个 iframe 里。
 *
 * 规则刻意保守：主文档一个都匹配不上，且**恰好只有一个**子 frame 命中，才把它的
 * iframe 链写回配置。多个 frame 都命中说明无法确定归属，交回用户手填，
 * 宁可报「找不到元素」，也不要在错误的文档里点到同名元素。
 */
async function adoptFrameScope(
  page: Page,
  config: Record<string, unknown>,
  selector: string
): Promise<void> {
  if (!selector || String(config.frameSelector ?? '').trim()) return
  const inMain = await page.locator(selector).count().catch(() => 0)
  if (inMain > 0) return

  const hits: Frame[] = []
  for (const frame of page.frames()) {
    if (frame === page.mainFrame()) continue
    const count = await frame.locator(selector).count().catch(() => 0)
    if (count > 0) hits.push(frame)
  }
  if (hits.length !== 1) {
    if (hits.length > 1) {
      browserLog.warn(
        `选择器「${selector}」在 ${hits.length} 个 iframe 中同时命中，无法自动确定归属，请在节点里手动填写「所在 iframe」`
      )
    }
    return
  }

  const chain = await frameChainOf(hits[0]).catch(() => [])
  if (!chain.length) return
  config.frameSelector = chain.join(' >> ')
  browserLog.info(`选择器「${selector}」已自动识别为 iframe 内元素：${config.frameSelector}`)
}

/** 取节点目标元素的 locator（自动带上 iframe 作用域，必要时先探测所属 iframe） */
async function nodeLocator(
  page: Page,
  config: Record<string, unknown>,
  selector: string
): Promise<Locator> {
  await adoptFrameScope(page, config, selector)
  return locatorRoot(page, config).locator(selector)
}

/**
 * 等重定向链落地后再读 URL。
 *
 * 登录页常见「302 → /auth/login → 前端路由」两跳。只监听第一次 URL 变化，
 * 会把「跳到了登录页」误判成「跳出了登录页 = 已登录」——这正是
 * 「打开登录页后被重定向到 /auth/login，却判定登录态有效」的来源。
 * 这里等地址连续两次不变（或预算耗尽）再取最终值。
 */
async function settleUrl(page: Page, timeoutMs: number, signal?: AbortSignal): Promise<string> {
  const deadline = Date.now() + Math.min(timeoutMs, 5000)
  let current = page.url()
  while (Date.now() < deadline) {
    if (signal?.aborted) break
    await new Promise((resolve) => setTimeout(resolve, 120))
    const next = page.url()
    if (next === current) return next
    current = next
  }
  return page.url()
}

/**
 * 取 URL 的归一化路径（忽略 query / hash / 末尾斜杠）。
 *
 * 用于「访问登录页后是否被重定向走」的判断：登录页常见的 `?redirect=xxx`
 * 与 `#/login` 都不该影响「是否还停在登录路径上」这个结论。
 */
function urlPathOf(raw: string): string | null {
  try {
    const path = new URL(raw).pathname.replace(/\/+$/, '')
    return path || '/'
  } catch {
    return null
  }
}

export const browserGotoExecutor: NodeExecutor = {
  type: 'browser.goto',
  validate: (node) => (String(node.config.url ?? '').trim() ? [] : ['URL 不能为空']),
  async run(ctx, node) {
    throwIfAborted(ctx)
    const page = await acquirePage(ctx)
    // 与「填充」共用同一套插值：URL 也可以来自上游。
    // M6 编排里这是页面工作流消费上游产出最自然的入口（上游算出目标地址 → 页面工作流打开并操作它）。
    const url = resolveTemplate(String(node.config.url), ctx)
    if (url.includes('{{')) {
      throw new Error(`URL 模板未能解析（上游缺少对应数据）：${url}`)
    }
    const waitUntil = String(node.config.waitUntil ?? 'domcontentloaded') as
      | 'domcontentloaded'
      | 'load'
      | 'networkidle'
    await page.goto(url, { waitUntil, timeout: ctx.defaultTimeoutMs })
    return { url: page.url() }
  }
}

export const browserClickExecutor: NodeExecutor = {
  type: 'browser.click',
  validate: (node) => (String(node.config.selector ?? '').trim() ? [] : ['选择器不能为空']),
  async run(ctx, node) {
    throwIfAborted(ctx)
    const page = await acquirePage(ctx)
    const selector = String(node.config.selector)
    const timeout = numeric(node.config.timeoutMs, ctx.defaultTimeoutMs)
    const locator = await nodeLocator(page, node.config, selector)
    await locator.click({
      timeout,
      button: (node.config.button as 'left' | 'right' | 'middle') ?? 'left',
      clickCount: numeric(node.config.clickCount, 1)
    })
    return { clicked: true }
  }
}

export const browserFillExecutor: NodeExecutor = {
  type: 'browser.fill',
  validate: (node) => (String(node.config.selector ?? '').trim() ? [] : ['选择器不能为空']),
  async run(ctx, node) {
    throwIfAborted(ctx)
    const page = await acquirePage(ctx)
    const selector = String(node.config.selector)
    const raw = node.config.value
    // 支持上游数据注入：值形如 {{input.xxx}} 时从上下文取值
    const value = resolveTemplate(String(raw ?? ''), ctx)
    const locator = await nodeLocator(page, node.config, selector)
    await locator.fill(value, {
      timeout: numeric(node.config.timeoutMs, ctx.defaultTimeoutMs)
    })
    return { value }
  }
}

export const browserHoverExecutor: NodeExecutor = {
  type: 'browser.hover',
  validate: (node) => (String(node.config.selector ?? '').trim() ? [] : ['选择器不能为空']),
  async run(ctx, node) {
    throwIfAborted(ctx)
    const page = await acquirePage(ctx)
    const locator = await nodeLocator(page, node.config, String(node.config.selector))
    await locator.hover({
      timeout: numeric(node.config.timeoutMs, ctx.defaultTimeoutMs)
    })
    return { hovered: true }
  }
}

export const browserWaitExecutor: NodeExecutor = {
  type: 'browser.wait',
  async run(ctx, node) {
    throwIfAborted(ctx)
    const timeout = numeric(node.config.timeoutMs, ctx.defaultTimeoutMs)
    const mode = String(node.config.mode ?? 'selector')
    if (mode === 'timeout') {
      // 固定等待是「停止」最容易被感知的地方：必须可打断，而不是干等 30s
      await abortableSleep(ctx, timeout)
      return { waited: true }
    }
    const page = await acquirePage(ctx)
    const selector = String(node.config.selector ?? '').trim()
    if (!selector) throw new Error('等待元素模式下必须提供选择器')
    const locator = await nodeLocator(page, node.config, selector)
    await locator.waitFor({ state: 'visible', timeout })
    return { waited: true }
  }
}

/**
 * 状态检测：只回答「是 / 否」，**绝不因为「没找到」而失败**。
 *
 * 为什么必须单独一个节点：分支要的是布尔值，而 `browser.extract` / `browser.wait`
 * 找不到元素会抛错中断运行 —— 那样「未登录」这种完全正常的现场就变成了运行失败。
 * 登录态分流正是靠它：检测「登录后才出现的元素」，false 走登录流程，true 直接汇合。
 */
export const browserCheckExecutor: NodeExecutor = {
  type: 'browser.check',
  validate: (node) => {
    const mode = String(node.config.mode ?? 'visible')
    if (mode === 'cookie' || mode === 'url') {
      return String(node.config.value ?? '').trim() ? [] : ['Cookie 名 / URL 片段不能为空']
    }
    return String(node.config.selector ?? '').trim() ? [] : ['选择器不能为空']
  },
  async run(ctx, node) {
    throwIfAborted(ctx)
    const page = await acquirePage(ctx)
    const mode = String(node.config.mode ?? 'visible')
    const selector = String(node.config.selector ?? '').trim()
    const value = String(node.config.value ?? '').trim()
    // 检测是「快速回答」：默认 3s，别让一个否命题把运行拖满默认的 30s
    const timeout = numeric(node.config.timeoutMs, 3000)

    let ok = false
    let detail = ''
    try {
      // 元素类模式（visible / text）跟随 iframe 作用域；cookie / url 模式与 frame 无关。
      // 放在 try 内：frameSelector 写错也只是「不满足」，不能把整次运行打断。
      if (mode !== 'cookie' && mode !== 'url') await adoptFrameScope(page, node.config, selector)
      const root = locatorRoot(page, node.config)
      if (mode === 'cookie') {
        const cookies = await page.context().cookies()
        ok = cookies.some((cookie) => cookie.name.toLowerCase() === value.toLowerCase())
        detail = ok ? `已存在 Cookie「${value}」` : `不存在 Cookie「${value}」`
      } else if (mode === 'url') {
        ok = page.url().toLowerCase().includes(value.toLowerCase())
        detail = `当前 URL：${page.url()}`
      } else if (mode === 'text') {
        const locator = root.locator(selector).first()
        // isVisible 是即时判断，不抛错也不等：它才是「存在吗」的正确问法
        if (await locator.isVisible().catch(() => false)) {
          const text = (await locator.innerText({ timeout }).catch(() => '')) ?? ''
          ok = text.includes(value)
          detail = `元素文本：${text.replace(/\s+/g, ' ').slice(0, 80)}`
        } else {
          detail = '元素不可见'
        }
      } else {
        ok = await root.locator(selector).first().isVisible().catch(() => false)
        detail = ok ? '元素可见' : '元素不可见'
      }
    } catch (error) {
      // 页面跳转中等瞬时错误一律按「不满足」处理：检测本身不该把整次运行打断
      ok = false
      detail = error instanceof Error ? error.message : String(error)
    }

    ctx.logger(`检测${ok ? '满足' : '不满足'}：${detail}`, { mode, selector, value })
    return { ok, detail }
  }
}

/**
 * 登录状态检测（凭证分流）。
 *
 * 与 `browser.check` 的分工：check 是「页面上某个条件成立吗」的通用探针；
 * 本节点回答的是「这次运行有没有可用的登录凭证」，并顺手把快照刷新掉。
 *
 * 两个出口是真正的控制流分支（走 `__active`，未命中的分支由引擎整段剪掉），
 * 不是把布尔值往里塞 —— 这样「无凭证」分支才能接登录流程，「有凭证」分支直接跑业务。
 */
export const browserAuthExecutor: NodeExecutor = {
  type: 'browser.auth',
  validate: (node) => {
    const errors: string[] = []
    const minutes = Number(node.config.refreshMinutes ?? 0)
    if (Number.isFinite(minutes) && minutes < 0) errors.push('凭证刷新间隔不能为负数')
    const loginUrl = String(node.config.loginUrl ?? '').trim()
    // 含 {{env.X}} 的地址在运行时才成形，这里不做格式校验
    if (loginUrl && !loginUrl.includes('{{') && !/^https?:\/\//i.test(loginUrl)) {
      errors.push('登录网址必须是 http(s) 开头的绝对地址')
    }
    return errors
  },
  async run(ctx, node) {
    throwIfAborted(ctx)
    const page = await acquirePage(ctx)
    const sessionId = ctx.vars[SESSION_VAR]
    const session = typeof sessionId === 'string' ? browserPool.get(sessionId) : undefined
    if (!session) throw new Error('浏览器会话不可用，无法检测登录状态')

    const checkSelector = String(node.config.checkSelector ?? '').trim()
    const loginUrl = String(node.config.loginUrl ?? '').trim()
    const loginPattern = String(node.config.loginPathPattern ?? '').trim().toLowerCase()
    const timeout = numeric(node.config.timeoutMs, 5000)
    const info = session.stateInfo()

    let authed = info.exists && session.loginMode === 'authed'
    let verified = false
    let detail = !info.exists
      ? '未检测到登录态快照（无凭证）'
      : session.loginMode !== 'authed'
        ? '工作流登录模式为「免登录」，不会复用凭证，按无凭证处理'
        : '检测到登录态快照'

    /** 是否已由「登录网址重定向」得出明确结论 */
    let decided = false

    // waitFor 而不是 isVisible：登录标记元素常在导航后异步渲染，要给它一个超时窗口
    const loginMarkVisible = async (): Promise<boolean> => {
      const locator = await nodeLocator(page, node.config, checkSelector)
      return locator
        .first()
        .waitFor({ state: 'visible', timeout })
        .then(() => true)
        .catch(() => false)
    }

    // 只要启用了凭证复用就去探测：没有快照也要探，因为「没有快照」不等于「会话一定未登录」
    //（同一运行里更早的节点可能刚登录完）。探测失败才退回快照判定。
    if (session.loginMode === 'authed' && loginUrl) {
      /**
       * 最可靠的判定：打开登录页，看站点是否把已登录用户重定向走。
       *
       * 副作用是页面最终停在「重定向后的业务页」或「登录页」—— 后者对无凭证分支
       * 反而是好事：后续 fill / click 可以直接接着在登录表单上操作。
       */
      const target = resolveTemplate(loginUrl, ctx)
      const targetPath = urlPathOf(target)
      const canJudge = Boolean(loginPattern) || Boolean(targetPath && targetPath !== '/')
      try {
        await page.goto(target, { waitUntil: 'domcontentloaded', timeout })
        if (!canJudge) {
          detail = '登录网址缺少明确路径且未配置登录页特征，无法用重定向判断；已退回快照判定'
        } else {
          /**
           * 判定「有没有登录态」= 最终落地页**不是登录页**。
           *
           * 只看「路径变没变」会被 302 链骗到：未登录时访问任意页都会被踢到
           * `/auth/login`，路径确实变了，但那是登录页 —— 必须再用特征片段识别一次。
           */
          const finalUrl = await settleUrl(page, timeout, ctx.signal)
          const finalPath = urlPathOf(finalUrl)
          const landedOnLogin = Boolean(loginPattern) && finalUrl.toLowerCase().includes(loginPattern)
          // 登录网址是根路径时不能拿「还在同一路径」当依据：什么页面都同路径
          const stillOnTargetPath =
            Boolean(targetPath) && targetPath !== '/' && finalPath === targetPath
          authed = !landedOnLogin && !stillOnTargetPath
          decided = true
          detail = authed
            ? `打开登录页后被重定向到 ${finalUrl}，登录态有效`
            : `打开登录页后仍落在登录页（${finalUrl}），没有可用凭证`
        }
      } catch (error) {
        detail = `登录网址无法访问，退回快照判定：${error instanceof Error ? error.message : String(error)}`
      }
    }

    if (authed && !decided) {
      const url = page.url()
      /** about:blank 说明还没进过任何页面：只能按快照存在判定，别拿 URL / 元素硬猜 */
      const blank = !url || url.startsWith('about:')
      if (blank) {
        detail = '登录态快照存在；页面尚未加载，未做页面验证'
      } else if (loginPattern && url.toLowerCase().includes(loginPattern)) {
        authed = false
        detail = `页面已跳转到登录页（${url}），登录态已失效`
      } else if (checkSelector) {
        verified = await loginMarkVisible()
        authed = verified
        detail = verified
          ? '登录标记元素可见，登录态有效'
          : `登录标记元素未出现（${timeout}ms），登录态已失效`
      }
    } else if (decided && checkSelector) {
      /**
       * 重定向给出结论后再用登录标记元素复核：
       * 站点存在「停在 /login 但已渲染为应用」的 SPA 形态，单看 URL 会误判。
       */
      const visible = await loginMarkVisible()
      verified = visible
      if (authed && !visible) {
        authed = false
        detail += '；但登录标记元素未出现，按失效处理'
      } else if (!authed && visible) {
        authed = true
        detail += '；登录标记元素可见，按有凭证处理'
      }
    }

    /** 刷新间隔：0 / 非法值 = 每次运行都刷新 */
    const rawMinutes = Number(node.config.refreshMinutes ?? 0)
    const refreshMinutes = Number.isFinite(rawMinutes) && rawMinutes > 0 ? rawMinutes : 0
    let refreshedAt = info.updatedAt ? new Date(info.updatedAt).toISOString() : null
    let refreshed = false

    if (authed) {
      const due =
        refreshMinutes === 0 || !info.updatedAt || Date.now() - info.updatedAt >= refreshMinutes * 60_000
      if (!due) {
        detail += `；距上次刷新未满 ${refreshMinutes} 分钟，跳过刷新`
      } else {
        /**
         * 站点自己的续期只能靠访问触发：先打开保活页，再把续期后的 Cookie 落盘。
         * 失败不中断 —— 保活只是「尽量延长」，不该变成流程的失败点。
         */
        const keepAlive = String(node.config.keepAliveUrl ?? '').trim()
        if (keepAlive) {
          try {
            await page.goto(resolveTemplate(keepAlive, ctx), {
              waitUntil: 'domcontentloaded',
              timeout
            })
          } catch (error) {
            ctx.logger(
              `保活地址打开失败，按当前会话继续：${error instanceof Error ? error.message : String(error)}`,
              { level: 'warn' }
            )
          }
        }
        const saved = await session.persistStorageState()
        if (saved.saved) {
          refreshedAt = saved.updatedAt
          refreshed = true
          detail += `；已刷新登录态快照（${saved.cookies} 个 Cookie）`
        } else {
          detail += '；登录态快照刷新失败（会话里没有可保存的 Cookie）'
        }
      }
    }

    const payload = {
      authed,
      // 刚刷新过就意味着快照已经落盘：此时再用刷新前的 info.exists 会自相矛盾
      hasState: info.exists || refreshed,
      verified,
      refreshed,
      /** 本次判定读的快照键（凭证 id 或工作流 id）：排查「清不掉」时先看它 */
      snapshotKey: info.key,
      /** 命中的快照文件；若它指向一个本该被删掉的文件，就是清理链路漏了 */
      snapshotPath: info.path,
      credentialKey: info.key,
      refreshedAt,
      detail
    }
    ctx.logger(
      `登录状态：${authed ? '有凭证' : '无凭证'}（${detail}｜快照键 ${info.key}）`,
      payload
    )
    return authed
      ? { authed: payload, __active: ['authed'] }
      : { guest: payload, __active: ['guest'] }
  }
}

export const browserExtractExecutor: NodeExecutor = {
  type: 'browser.extract',
  validate: (node) => (String(node.config.selector ?? '').trim() ? [] : ['选择器不能为空']),
  async run(ctx, node) {
    throwIfAborted(ctx)
    const page = await acquirePage(ctx)
    const selector = String(node.config.selector)
    const mode = String(node.config.mode ?? 'text')
    const multiple = node.config.multiple === true
    const timeout = numeric(node.config.timeoutMs, ctx.defaultTimeoutMs)
    const locator = await nodeLocator(page, node.config, selector)

    if (!multiple) {
      await locator.first().waitFor({ state: 'attached', timeout })
      if (mode === 'html') return { value: await locator.first().innerHTML() }
      if (mode === 'value') return { value: await locator.first().inputValue() }
      if (mode === 'attribute') {
        return { value: await locator.first().getAttribute(String(node.config.attribute ?? '')) }
      }
      return { value: (await locator.first().textContent())?.trim() ?? '' }
    }

    const all = await locator.all()
    const values = await Promise.all(
      all.map(async (item) => {
        if (mode === 'html') return item.innerHTML()
        if (mode === 'value') return item.inputValue().catch(() => null)
        if (mode === 'attribute') return item.getAttribute(String(node.config.attribute ?? ''))
        return (await item.textContent())?.trim() ?? ''
      })
    )
    return { value: values }
  }
}

export const browserScreenshotExecutor: NodeExecutor = {
  type: 'browser.screenshot',
  async run(ctx, node) {
    throwIfAborted(ctx)
    const page = await acquirePage(ctx)
    const file = join(screenshotDir(ctx), `${ctx.runId}-${node.id}.png`)
    const selector = String(node.config.selector ?? '').trim()
    if (selector) {
      const locator = await nodeLocator(page, node.config, selector)
      await locator.screenshot({ path: file })
    } else {
      await page.screenshot({ path: file, fullPage: node.config.fullPage === true })
    }
    return { path: file }
  }
}

/**
 * 下载文件名消毒。
 *
 * `suggestedFilename()` 来自服务端 `Content-Disposition`，完全由远端控制：
 * 出现 `..\\`、绝对路径或盘符时，直接 join 会把文件写出下载目录（甚至覆盖系统文件）。
 * 这里只取 basename，并剔除 Windows 不允许的字符。
 */
function safeFileName(raw: string, fallback: string): string {
  const name = basename(raw.replace(/\\/g, '/'))
    .replace(/[<>:"|?*\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '')
    .trim()
  return name && name !== '.' ? name : fallback
}

export const browserDownloadExecutor: NodeExecutor = {
  type: 'browser.download',
  validate: (node) => (String(node.config.selector ?? '').trim() ? [] : ['选择器不能为空']),
  async run(ctx, node) {
    throwIfAborted(ctx)
    const page = await acquirePage(ctx)
    const timeout = numeric(node.config.timeoutMs, 60_000)
    const downloadPromise = page.waitForEvent('download', { timeout })
    const trigger = await nodeLocator(page, node.config, String(node.config.selector))
    await trigger.click({ timeout })
    const download = await downloadPromise
    const dir = join(ctx.downloadDir, 'downloads')
    mkdirSync(dir, { recursive: true })
    const target = join(
      dir,
      safeFileName(download.suggestedFilename() ?? '', `${ctx.runId}-${node.id}.bin`)
    )
    await download.saveAs(target)
    return { path: target }
  }
}

/**
 * 上传文件到页面的 <input type="file">（M7 上传类）。
 *
 * 用 setInputFiles 而不是模拟点击文件选择框：原生文件对话框不属于页面，
 * Playwright 也接管不了；setInputFiles 对隐藏输入框同样有效。
 * 多文件用换行/逗号分隔，路径支持 {{input.xxx}} 注入。
 */
export const browserUploadExecutor: NodeExecutor = {
  type: 'browser.upload',
  validate: (node) => {
    const errors: string[] = []
    if (!String(node.config.selector ?? '').trim()) errors.push('文件输入框选择器不能为空')
    if (!String(node.config.filePath ?? '').trim()) errors.push('本地文件路径不能为空')
    return errors
  },
  async run(ctx, node) {
    throwIfAborted(ctx)
    const page = await acquirePage(ctx)
    const timeout = numeric(node.config.timeoutMs, ctx.defaultTimeoutMs)
    const raw = resolveTemplate(String(node.config.filePath), ctx)
    const paths = raw
      .split(/[\r\n,]+/)
      .map((item) => item.trim())
      .filter(Boolean)
    if (!paths.length) throw new Error('本地文件路径解析为空')

    const missing = paths.filter((item) => !existsSync(item))
    if (missing.length) throw new Error(`本地文件不存在：${missing.join('、')}`)

    const locator = await nodeLocator(page, node.config, String(node.config.selector))
    await locator.setInputFiles(paths.length === 1 ? paths[0] : paths, { timeout })
    return { path: paths.length === 1 ? paths[0] : paths }
  }
}

/** 极简模板替换已抽到 engine/template.ts，供页面流与请求流共用 */

export const browserExecutors: NodeExecutor[] = [
  browserGotoExecutor,
  browserClickExecutor,
  browserFillExecutor,
  browserHoverExecutor,
  browserWaitExecutor,
  browserCheckExecutor,
  browserAuthExecutor,
  browserExtractExecutor,
  browserScreenshotExecutor,
  browserDownloadExecutor,
  browserUploadExecutor
]

export function getBrowserSession(sessionId: string): BrowserSession | undefined {
  return browserPool.get(sessionId)
}
