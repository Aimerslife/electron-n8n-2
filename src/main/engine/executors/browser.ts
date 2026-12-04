/**
 * 页面工作流（M4）的节点执行器。
 *
 * 会话策略：一次运行内**复用同一个浏览器会话**（存在 run 级共享变量里），
 * 运行结束时由引擎统一回收 —— 避免每个节点都新开一个 Chromium 导致进程爆炸。
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { Frame, FrameLocator, Locator, Page } from 'playwright-core'
import type { NodeExecutor, RunContext } from '../registry'
import { resolveTemplate, unresolvedTemplates } from '../template'
import { browserPool } from '../../playwright/pool'
import { frameChainOf } from '../../playwright/frame-chain'
import { selectorVariants } from '../../playwright/selector-gen'
import { urlPathOf } from '../../utils/url-path'
import {
  diagnosePopups,
  dismissPopups,
  dismissPopupsByMouse,
  drainPopupLog,
  sweepPopupsNow
} from '../../playwright/popup-guard'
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

/** 当前运行的浏览器会话（没碰过浏览器节点时返回 null） */
export function sessionOf(ctx: RunContext): BrowserSession | null {
  const sessionId = ctx.vars[SESSION_VAR]
  if (typeof sessionId !== 'string') return null
  return browserPool.get(sessionId) ?? null
}

/**
 * 把常驻守卫（页面脚本每 1.2s 自扫）已关闭的浮层记录写进运行日志。
 *
 * 运行态会话不启动 1.5s 实时推送（那是编辑器预览用的），记录只留在页面里；
 * 若不消费，用户会看到「弹窗处理没运行」——实际关了却没有任何痕迹。
 * 消费时机有两个：节点开始前（清掉上次遗留）与节点结束后（本节点期间关掉的）。
 */
async function logPendingPopups(
  page: Page,
  log: (message: string, detail?: unknown) => void
): Promise<void> {
  const closed = await drainPopupLog(page)
  if (!closed.length) return
  const detail = closed.slice(0, 3).map((item) => {
    const rule = item.rule === 'custom' ? '自定义选择器' : '关闭语义'
    const target = item.containerSelector || item.container
    return `${target}（${rule}：${item.controlSelector || item.control}）`
  })
  log(`已自动关闭 ${closed.length} 个浮层弹窗`, detail)
}

/**
 * 节点执行结束后（成功或失败）把「本节点期间被自动关闭的浮层」写进该节点的日志。
 * 最后一个浏览器节点也要调用一次——否则它执行期间关掉的浮层永远没人上报。
 */
export async function drainPopupsToLogger(
  vars: Record<string, unknown>,
  log: (message: string, detail?: unknown) => void
): Promise<void> {
  const sessionId = vars[SESSION_VAR]
  if (typeof sessionId !== 'string') return
  const session = browserPool.get(sessionId)
  if (!session) return
  try {
    await logPendingPopups(session.getPage(), log)
  } catch {
    // 页面已崩溃 / 会话已回收：日志上报失败不能影响运行
  }
}

export async function acquirePage(ctx: RunContext): Promise<Page> {
  const cached = ctx.vars[SESSION_VAR]
  if (typeof cached === 'string') {
    const session = browserPool.get(cached)
    if (session) {
      const page = session.getPage()
      // 节点开始前主动清扫一次（不只读日志）：常驻守卫的节拍可能正好错过
      // 「弹窗刚弹出、紧接着就要点」的窗口，节点边界兜底扫一遍最稳
      await sweepPopups(ctx, page, '节点执行前')
      return page
    }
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
    defaultTimeoutMs: ctx.defaultTimeoutMs,
    // 浮层处理跟随项目配置：缺省自动关闭（升级通知 / 系统错误提示会不定时插进来盖住目标元素），
    // 关掉时完全交回给流程，自定义选择器用于关不掉的自定义浮层
    autoDismissPopups: ctx.popupPolicy?.autoDismiss ?? true,
    popupCloseSelectors: ctx.popupPolicy?.closeSelectors ?? []
  })
  ctx.vars[SESSION_VAR] = opened.sessionId
  const page = browserPool.require(opened.sessionId).getPage()
  await sweepPopups(ctx, page, '节点执行前')
  return page
}

/**
 * 失败时的浮层诊断：返回「页面上仍可见的 dialog / modal / popup」摘要（无则 null）。
 * 守卫对业务弹窗（带输入框 / 按钮无关闭语义）刻意不点，这里把挡路者告诉用户。
 */
export async function popupDiagnostics(vars: Record<string, unknown>): Promise<string | null> {
  const sessionId = vars[SESSION_VAR]
  if (typeof sessionId !== 'string') return null
  const session = browserPool.get(sessionId)
  if (!session) return null
  try {
    // 遍历所有 frame：业务系统的弹窗通常渲染在内容 iframe 里（如 #amzv-web）
    const list = await diagnosePopups(session.getPage())
    if (!list.length) return null
    return list
      .slice(0, 3)
      .map((item) => {
        const frame = item.frameUrl && !item.frameUrl.startsWith('about:') ? ` @ ${item.frameUrl.slice(0, 80)}` : ''
        return `「${item.text}」(${item.cls})${frame}`
      })
      .join('；')
  } catch {
    return null
  }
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
 * 选择器插值：把 `{{run.xxx}}` 换成上游数据。
 *
 * 数据驱动的定位必须能在选择器里引用上游字段 —— 典型场景是「在数据表格里按订单号
 * 找到那一行」（`div.row:has-text("{{run.orderNo}}")`）。只支持静态选择器时，
 * 批量处理只能写死某一条数据，「遍历一批单据」根本没法表达。
 *
 * 插值后仍有占位符说明上游缺数据：直接把缺失路径报出来，
 * 而不是让 Playwright 抛「找不到元素」把排查方向引到选择器语法上。
 */
function selectorOf(ctx: RunContext, raw: unknown): string {
  const template = String(raw ?? '')
  if (!template.includes('{{')) return template
  const resolved = resolveTemplate(template, ctx)
  const missing = unresolvedTemplates(resolved)
  if (missing.length) {
    throw new Error(`选择器模板未能解析（上游缺少 ${missing.join('、')}）：${resolved}`)
  }
  return resolved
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

/* ---------------- 元素定位：候选链降级 + 运行时自愈 ---------------- */

/**
 * 解析可选的 nth 配置：同一选择器命中多个元素时按 0 基序号取第 N 个。
 * 支持 {{run.xxx}} 模板（循环体里配合 __index / 「按文本找行号」的脚本输出
 * 实现左右两块的行号联动）。未配置返回 undefined；配置了但解析不出非负整数直接报错，
 * 不静默回退到第一个 —— 那等于把「点错行」伪装成「点对了」。
 */
function nthOf(ctx: RunContext, config: Record<string, unknown>): number | undefined {
  const raw = config.nth
  if (raw === undefined || raw === null || String(raw).trim() === '') return undefined
  const resolved = resolveTemplate(String(raw), ctx).trim()
  const value = Number(resolved)
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`元素序号（nth）不是有效的非负整数：${resolved}`)
  }
  return value
}

/** 单个降级候选的探测预算：够一次页面渲染，又不至于把失败拖成分钟级 */
const FALLBACK_PROBE_MS = 900

/** 探测状态：常规交互要可见；隐藏元素（如 input[type=file]）只能要求挂载 */
type ProbeState = 'visible' | 'attached'

/**
 * 探测候选在当前作用域里是否可用。
 *
 * 先用 `isVisible()` 做即时判定（热路径，不额外等待）；未命中再给一个短预算
 * 等它挂载/显形——页面刚导航完成时元素常常晚几十毫秒出现，直接判失败会误降级，
 * 等于把「慢一点」变成「用错选择器」。
 *
 * 指定了 nth 时探测的就是第 N 个元素本身（而不是第一个）—— 否则「第一个可见、
 * 第 N 个还没渲染」会误通过探测，把失败推迟到点击阶段。
 */
async function probeSelector(
  root: Page | FrameLocator,
  selector: string,
  timeoutMs: number,
  state: ProbeState,
  nth?: number
): Promise<boolean> {
  let locator = root.locator(selector)
  locator = nth !== undefined && nth >= 0 ? locator.nth(nth) : locator.first()
  try {
    if (state === 'visible' && (await locator.isVisible().catch(() => false))) return true
    await locator.waitFor({ state, timeout: timeoutMs })
    return true
  } catch {
    return false
  }
}

interface ResolvedTarget {
  locator: Locator
  /** 实际命中的选择器：可能是主选择器、降级候选或自愈变体 */
  selector: string
  /** 是否降级到了备用候选 */
  degraded: boolean
  /** 是否由相似变体自愈命中（命中后回写配置） */
  healed: boolean
}

/** 组装定位链：主选择器 + 拾取时带上的备用候选 */
function locatorChain(config: Record<string, unknown>, selector: string): string[] {
  const fallbacks = Array.isArray(config.selectorFallbacks)
    ? config.selectorFallbacks.filter(
        (item): item is string => typeof item === 'string' && item.trim().length > 0
      )
    : []
  return [selector, ...fallbacks].filter((item) => item.trim().length > 0)
}

/**
 * 即时探测：不等待，直接问「现在可见吗」。
 * 布尔判定类节点（browser.check）专用——它必须快速给出答案，不能为降级探测付等待成本。
 */
async function firstVisibleSelector(
  root: Page | FrameLocator,
  selectors: string[]
): Promise<string | null> {
  for (const selector of selectors) {
    if (await root.locator(selector).first().isVisible().catch(() => false)) return selector
  }
  return null
}

/**
 * 取节点目标元素的 locator（自动带上 iframe 作用域，必要时先探测所属 iframe）。
 *
 * 三级定位（动态匹配的执行侧）：
 * 1. 主选择器——给完整等待预算，失败前行为与改造前完全一致；
 * 2. `config.selectorFallbacks`——拾取时回测过唯一性的高分候选，逐个短预算探测；
 * 3. `selectorVariants(selector)`——配置的选择器全失效时按相似变体自愈
 *    （去兄弟序 → 收窄类名 → 放宽父级 → 只看叶子）。
 *
 * `exact: true`（布尔判断类节点 browser.exists 专用）跳过 2/3：只认主选择器。
 * 备用候选与相似变体都是「拾取那一刻这个元素」的静态路径，动作节点降级过去是容错，
 * 但「存在吗」是对页面提问——降级命中常驻容器（如 #layout）会把「不存在」
 * 误报成「存在」，流程被静默引上错误分支，比「找不到元素」严重得多。
 *
 * 全部落空时交回主 locator，让动作按自己的 timeout 抛「找不到元素」——
 * 报错信息里的选择器必须仍是用户配置的那一个，否则排查方向会被误导。
 */
async function resolveLocator(
  page: Page,
  config: Record<string, unknown>,
  selector: string,
  options: { timeoutMs?: number; state?: ProbeState; nth?: number; exact?: boolean } = {}
): Promise<ResolvedTarget> {
  const nth = options.nth
  const applyNth = (locator: Locator): Locator =>
    nth !== undefined && nth >= 0 ? locator.nth(nth) : locator
  await adoptFrameScope(page, config, selector)
  const root = locatorRoot(page, config)
  const state = options.state ?? 'visible'
  const timeoutMs = options.timeoutMs ?? 15000
  const probeMs = Math.min(FALLBACK_PROBE_MS, timeoutMs)

  /**
   * 数据驱动的选择器（含 `{{...}}`）只认它自己。
   *
   * 备用候选与相似变体都是「拾取那一刻这个元素」留下的静态路径；降级过去可能命中
   * 另一行（另一条订单），属于静默点错单 —— 比直接报「找不到元素」严重得多。
   */
  const dynamic = `${config.selector ?? ''}${config.checkSelector ?? ''}`.includes('{{')
  // exact（布尔判断）：不降级不自愈，判「存在」必须来自用户配置的选择器本身
  const chain = dynamic || options.exact ? [selector] : locatorChain(config, selector)
  for (let index = 0; index < chain.length; index++) {
    const candidate = chain[index].trim()
    if (!candidate) continue
    const budget = index === 0 ? timeoutMs : probeMs
    if (await probeSelector(root, candidate, budget, state, nth)) {
      return {
        locator: applyNth(root.locator(candidate)),
        selector: candidate,
        degraded: index > 0,
        healed: false
      }
    }
  }

  if (!dynamic && !options.exact) {
    for (const variant of selectorVariants(selector)) {
      if (await probeSelector(root, variant, probeMs, state, nth)) {
        return { locator: applyNth(root.locator(variant)), selector: variant, degraded: true, healed: true }
      }
    }
  }

  return { locator: applyNth(root.locator(selector)), selector, degraded: false, healed: false }
}

/**
 * 自愈回写：把运行期找回的选择器写回草稿，下次运行不再走降级探测。
 *
 * 只改 `draft` —— 发布快照是「流程长什么样」的冻结证据，不能被运行时偷偷改写；
 * 写回后项目画布会提示草稿领先已发布版本，由用户决定是否重新发布。
 */
function persistHealedSelector(
  ctx: RunContext,
  node: { id: string; name?: string; config: Record<string, unknown> },
  selector: string
): void {
  if (!ctx.workflowId) return
  /**
   * 含上游数据引用的选择器绝不回写：自愈命中是「这一次」的具体值（某个订单号 / 文件名），
   * 写回草稿等于把配置固化成那一条数据，下一批数据会全部命中同一个元素。
   */
  const configured = `${node.config.selector ?? ''}${node.config.checkSelector ?? ''}`
  if (configured.includes('{{')) {
    browserLog.info(`选择器含上游数据引用，跳过自愈回写：${selector}`)
    return
  }
  const workflow = workflowDao.get(ctx.workflowId)
  const target = workflow?.draft.nodes.find((item) => item.id === node.id)
  if (!workflow || !target) return
  target.config = { ...target.config, selector, selectorFallbacks: [] }
  workflowDao.update(workflow.id, { draft: workflow.draft })
  browserLog.info(`选择器已自愈写回「${node.name ?? node.id}」：${selector}`)
}

/** 降级 / 自愈时留下可追溯的运行日志（自愈额外回写配置） */
function noteResolution(
  ctx: RunContext,
  node: { id: string; name?: string; config: Record<string, unknown> },
  target: ResolvedTarget
): void {
  if (!target.degraded) return
  const label = target.healed ? '已自愈' : '已降级到备用候选'
  ctx.logger(`选择器${label}：${target.selector}`, { configured: node.config.selector })
  if (target.healed) persistHealedSelector(ctx, node, target.selector)
}

/**
 * 「点到了盖在上面的另一层」的识别特征。
 *
 * 只有这几类报错值得重试：元素本身在、只是被浮层挡住。
 * 「找不到元素 / 元素不可见」属于配置或页面结构问题，重试多少次都一样。
 */
const OVERLAY_BLOCK_PATTERN =
  /intercepts pointer events|not receiving pointer events|subtree intercepts|element is not stable|element is outside of the viewport|another element would receive/i

function isOverlayBlock(error: unknown): boolean {
  return error instanceof Error && OVERLAY_BLOCK_PATTERN.test(error.message)
}

/**
 * 主动清扫一次浮层，并把页面侧累计的关闭记录写进当前节点的运行日志。
 *
 * 常驻脚本（popup-guard）已经在页面里监听 DOM 变化，这里额外做两件事：
 *  1. 动作被拦下时立刻扫一遍，不必等 MutationObserver 的节拍；
 *  2. 让「刚才有个通知被自动关掉了」可见 —— 静默吞掉弹窗，
 *     会让「页面明明弹了错误提示，流程却当没发生」这类问题无从排查。
 */
async function sweepPopups(ctx: RunContext, page: Page, reason: string): Promise<void> {
  /**
   * 三路清扫，顺序即可信度：
   *  1. 真实鼠标点击（识别交给页面脚本，点击走 CDP）——「日志说关了、画面里还在」
   *     基本都是页面内合成事件点不动；真实点击与人工操作等价；
   *  2. 页面常驻守卫主动扫一次（它已在页面里，成本低）；
   *  3. 页面内脚本直接点（前两步都失败时的兜底）。
   * 记录按「容器 + 控件」去重，避免一次清扫刷出好几条同义日志。
   */
  const collected = [
    ...(await dismissPopupsByMouse(page)),
    ...(await dismissPopups(page)),
    ...(await sweepPopupsNow(page))
  ]
  const seen = new Set<string>()
  const closed = collected.filter((item) => {
    const key = `${item.containerSelector}|${item.controlSelector}|${item.container}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  if (!closed.length) return
  /**
   * 日志必须带上「关掉的是哪个元素」：只说「关了 1 个弹窗」，用户既无法判断
   * 是不是误杀，也没法把这层浮层加进自定义选择器。
   */
  const detail = closed.slice(0, 3).map((item) => {
    const rule = item.rule === 'custom' ? '自定义选择器' : '关闭语义'
    const target = item.containerSelector || item.container
    return `${target}（${rule}：${item.controlSelector || item.control}）`
  })
  ctx.logger(`已自动关闭 ${closed.length} 个浮层弹窗（${reason}）`, detail)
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
    /**
     * 打开后如果落在登录页，说明快照过期了：有账号密码就先自己登回来再重开目标页。
     * 重开只做一次，不做无限重试 —— 登录页仍然出现就是账号侧的问题，交给后续节点报真实错误。
     */
    const session = sessionOf(ctx)
    if (session) {
      const recovered = await session.recoverLoginIfNeeded(url).catch(() => false)
      if (recovered) return { url: page.url() }
    }
    return { url: page.url() }
  }
}

export const browserClickExecutor: NodeExecutor = {
  type: 'browser.click',
  validate: (node) => (String(node.config.selector ?? '').trim() ? [] : ['选择器不能为空']),
  async run(ctx, node) {
    throwIfAborted(ctx)
    const page = await acquirePage(ctx)
    const selector = selectorOf(ctx, node.config.selector)
    const timeout = numeric(node.config.timeoutMs, ctx.defaultTimeoutMs)
    const target = await resolveLocator(page, node.config, selector, {
      timeoutMs: timeout,
      nth: nthOf(ctx, node.config)
    })
    noteResolution(ctx, node, target)
    const clickOptions = {
      timeout,
      button: (node.config.button as 'left' | 'right' | 'middle') ?? 'left',
      clickCount: numeric(node.config.clickCount, 1)
    }
    try {
      await target.locator.click(clickOptions)
    } catch (error) {
      if (!isOverlayBlock(error)) throw error
      // 弹窗盖住了目标：关掉它再试一次；仍失败就把原始错误抛出去，不掩盖真实原因
      await sweepPopups(ctx, page, '点击被浮层遮挡')
      await target.locator.click(clickOptions)
    }
    return { clicked: true }
  }
}

export const browserFillExecutor: NodeExecutor = {
  type: 'browser.fill',
  validate: (node) => (String(node.config.selector ?? '').trim() ? [] : ['选择器不能为空']),
  async run(ctx, node) {
    throwIfAborted(ctx)
    const page = await acquirePage(ctx)
    const selector = selectorOf(ctx, node.config.selector)
    const raw = node.config.value
    // 支持上游数据注入：值形如 {{run.xxx}} 时从上下文取值
    const value = resolveTemplate(String(raw ?? ''), ctx)
    const timeout = numeric(node.config.timeoutMs, ctx.defaultTimeoutMs)
    const target = await resolveLocator(page, node.config, selector, {
      timeoutMs: timeout,
      nth: nthOf(ctx, node.config)
    })
    noteResolution(ctx, node, target)
    try {
      await target.locator.fill(value, { timeout })
    } catch (error) {
      if (!isOverlayBlock(error)) throw error
      await sweepPopups(ctx, page, '输入被浮层遮挡')
      await target.locator.fill(value, { timeout })
    }
    return { value }
  }
}

export const browserHoverExecutor: NodeExecutor = {
  type: 'browser.hover',
  validate: (node) => (String(node.config.selector ?? '').trim() ? [] : ['选择器不能为空']),
  async run(ctx, node) {
    throwIfAborted(ctx)
    const page = await acquirePage(ctx)
    const timeout = numeric(node.config.timeoutMs, ctx.defaultTimeoutMs)
    const target = await resolveLocator(page, node.config, selectorOf(ctx, node.config.selector), {
      timeoutMs: timeout,
      nth: nthOf(ctx, node.config)
    })
    noteResolution(ctx, node, target)
    await target.locator.hover({ timeout })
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
    const selector = selectorOf(ctx, node.config.selector).trim()
    if (!selector) throw new Error('等待元素模式下必须提供选择器')
    if (mode === 'hidden') {
      /**
       * 等元素消失。**不能走 resolveLocator**：它要求元素先可见，而这里的语义
       * 恰恰是「元素不存在 / 不可见即满足」（元素从未存在也算满足）。
       *
       * 这是「提交后那一行从列表消失」的唯一可用信号 —— 用固定等待猜时间，
       * 表格慢一拍就会在下一轮点到还没刷新的旧行。
       */
      await adoptFrameScope(page, node.config, selector)
      const root = locatorRoot(page, node.config)
      const hiddenLocator = root.locator(selector)
      const hiddenNth = nthOf(ctx, node.config)
      await (hiddenNth !== undefined && hiddenNth >= 0
        ? hiddenLocator.nth(hiddenNth)
        : hiddenLocator.first()
      ).waitFor({ state: 'hidden', timeout })
      return { waited: true }
    }
    const target = await resolveLocator(page, node.config, selector, {
      timeoutMs: timeout,
      nth: nthOf(ctx, node.config)
    })
    noteResolution(ctx, node, target)
    /**
     * 取第一个：等待的是「这类元素出现了没有」，而表格行 / 列表项天然是多元素，
     * 不加 `.first()` 会直接撞上 Playwright 的 strict mode 检查
     * （`locator resolved to 3 elements`）——「等表格渲染」这种最常见用法反而必失败。
     */
    await target.locator.first().waitFor({ state: 'visible', timeout })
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
    const value = String(node.config.value ?? '').trim()
    // 检测是「快速回答」：默认 3s，别让一个否命题把运行拖满默认的 30s
    const timeout = numeric(node.config.timeoutMs, 3000)

    let ok = false
    let detail: string
    let selector = ''
    try {
      // 选择器可能引用上游数据：解析失败同样只是「不满足」，不能把检测变成运行失败
      selector = selectorOf(ctx, node.config.selector).trim()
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
        // 即时探测整条定位链：主选择器因改版失效而备用候选仍命中时，结论不该翻转成「不满足」
        const hit = await firstVisibleSelector(root, locatorChain(node.config, selector))
        if (hit) {
          const locator = root.locator(hit).first()
          const text = (await locator.innerText({ timeout }).catch(() => '')) ?? ''
          ok = text.includes(value)
          detail = `元素文本：${text.replace(/\s+/g, ' ').slice(0, 80)}`
        } else {
          detail = '元素不可见'
        }
      } else {
        ok = (await firstVisibleSelector(root, locatorChain(node.config, selector))) !== null
        detail = ok ? '元素可见' : '元素不可见'
      }
    } catch (error) {
      // 运行中止不是「不满足」：吞掉会把停止中的节点记成 success，界面与运行状态打架
      if (ctx.signal.aborted) throw error
      // 页面跳转中等瞬时错误一律按「不满足」处理：检测本身不该把整次运行打断
      ok = false
      detail = error instanceof Error ? error.message : String(error)
    }

    ctx.logger(`检测${ok ? '满足' : '不满足'}：${detail}`, { mode, selector, value })
    return { ok, detail }
  }
}

/**
 * 元素存在判断：把「有没有这个元素」直接变成「存在 / 不存在」两个控制流出口。
 *
 * 与 browser.check 的区别：check 只给布尔值，还要再配一个 flow.branch；
 * 本节点直接走 __active，未命中的分支由引擎剪掉，适合拾取元素后做页面分流。
 * 元素不存在是正常现场，不算运行失败。
 */
export const browserExistsExecutor: NodeExecutor = {
  type: 'browser.exists',
  validate: (node) => (String(node.config.selector ?? '').trim() ? [] : ['选择器不能为空']),
  async run(ctx, node) {
    throwIfAborted(ctx)
    const page = await acquirePage(ctx)
    const selector = selectorOf(ctx, node.config.selector).trim()
    const timeout = numeric(node.config.timeoutMs, 3000)
    let exists = false
    let detail: string
    let hitSelector = selector
    const startedAt = Date.now()
    try {
      const target = await resolveLocator(page, node.config, selector, {
        state: 'attached',
        timeoutMs: timeout,
        nth: nthOf(ctx, node.config),
        // 只认主选择器：备用候选/相似变体是「拾取那一刻」的静态路径，对
        // 「存在吗」这种页面提问会命中常驻容器（如 #layout）误报存在
        exact: true
      })
      exists = (await target.locator.count()) > 0
      hitSelector = target.selector
      detail = exists ? '元素存在' : '元素不存在'
    } catch (error) {
      // 运行中止不是「不存在」：吞掉会把停止中的节点记成 success，界面与运行状态打架
      if (ctx.signal.aborted) throw error
      exists = false
      detail = error instanceof Error ? error.message : String(error)
    }
    const elapsed = Date.now() - startedAt
    ctx.logger(`元素${exists ? '存在' : '不存在'}（${elapsed}ms）：${detail}`, {
      selector: hitSelector
    })
    const payload = { exists, detail, selector: hitSelector }
    const upstream = ctx.inputFallbacks?.input ?? ctx.inputs.input ?? null
    // 与 flow.branch / browser.auth 同构：__active 决定命中出口，__upstream 让下游拿到完整上游数据
    return exists
      ? { yes: payload, __active: ['yes'], __upstream: upstream }
      : { no: payload, __active: ['no'], __upstream: upstream }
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

    const checkSelector = selectorOf(ctx, node.config.checkSelector).trim()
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
      // 登录标记元素同样走定位链：主选择器因改版失效而备用候选仍命中时，
      // 不能误判成「未登录」，否则会把已登录的运行分流到免登录分支
      const target = await resolveLocator(page, node.config, checkSelector, { timeoutMs: timeout })
      return target.locator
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
    const selector = selectorOf(ctx, node.config.selector)
    const mode = String(node.config.mode ?? 'text')
    const multiple = node.config.multiple === true
    const timeout = numeric(node.config.timeoutMs, ctx.defaultTimeoutMs)
    // 提取只要求元素存在：隐藏节点（display:none 的容器文案）同样有提取价值
    const target = await resolveLocator(page, node.config, selector, {
      timeoutMs: timeout,
      state: 'attached',
      nth: nthOf(ctx, node.config)
    })
    noteResolution(ctx, node, target)
    const locator = target.locator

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
    const selector = selectorOf(ctx, node.config.selector).trim()
    if (selector) {
      const target = await resolveLocator(page, node.config, selector, {
        timeoutMs: ctx.defaultTimeoutMs,
        state: 'attached',
        nth: nthOf(ctx, node.config)
      })
      noteResolution(ctx, node, target)
      await target.locator.screenshot({ path: file })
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
 * 这里先统一斜杠再取 basename（顺带消掉 Linux 的 `/` 分隔符），并剔除各平台
 * 文件名不允许的字符（Windows 保留字符 + 控制字符）。
 */
function safeFileName(raw: string, fallback: string): string {
  const name = basename(raw.replace(/\\/g, '/'))
    .replace(/[<>:"|?*\u0000-\u001f]/g, '_') // eslint-disable-line no-control-regex -- 剔除控制字符正是本函数职责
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
    // 点击失败时 waitForEvent 仍在后台等：不接管它的 rejection 会变成未处理异常，
    // 并残留一个等待器直到超时。统一在 catch/finally 里吞掉落败的等待。
    downloadPromise.catch(() => undefined)
    try {
      const resolved = await resolveLocator(page, node.config, selectorOf(ctx, node.config.selector), {
        timeoutMs: timeout,
        nth: nthOf(ctx, node.config)
      })
      noteResolution(ctx, node, resolved)
      try {
        await resolved.locator.click({ timeout })
      } catch (error) {
        if (!isOverlayBlock(error)) throw error
        await sweepPopups(ctx, page, '下载点击被浮层遮挡')
        await resolved.locator.click({ timeout })
      }
    } catch (error) {
      // 点击/定位失败时主动取消等待器（Playwright 没有 cancel：吞掉 rejection 即可）
      await downloadPromise.catch(() => undefined)
      throw error
    }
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
 * 内联文件内容解码：接受纯 base64，也接受 data URL（`data:image/png;base64,...`）。
 *
 * base64 里可能夹带换行（邮件 / JSON 里常见），统一剔除后再解码。
 *
 * 兜底：上游常把 html2png 的返回对象整体插进来（`{{run.img}}` 指向
 * `{image, path, width, height}` 而非 `.image`），模板引擎 JSON.stringify 后
 * data URL 被裹在中间 —— base64 解码器会跳过非法字符继续解码，`{"image":"`
 * 与 `data:image/png;base64,` 里的合法字符恰好凑成 24 个（6 组），
 * 解出 18 字节垃圾前缀贴在 PNG 头上，上传出去就是「破损图片」。
 * 这里主动把 data URL 主体抽出来，写错脚本也能传对图。
 */
function inlinePayload(raw: string): { base64: string; rescued: boolean } {
  const wrapped = /data:[\w.+-]+\/[\w.+-]+;base64,([A-Za-z0-9+/=]+)/.exec(raw)
  if (wrapped && wrapped.index > 0) {
    return { base64: wrapped[1].replace(/\s+/g, ''), rescued: true }
  }
  return { base64: raw.replace(/^data:[^,]*,/, '').replace(/\s+/g, ''), rescued: false }
}

function decodeInlineFile(raw: string): Buffer {
  const cleaned = inlinePayload(raw).base64
  if (!cleaned) throw new Error('内联文件内容为空')
  const buffer = Buffer.from(cleaned, 'base64')
  if (!buffer.length) throw new Error('内联文件内容不是有效的 base64')
  return buffer
}

/**
 * 内联上传的文件名。
 *
 * 页面上的文件名是「上传成功」最常被断言的依据（`getByText("订单号.png")`），
 * 而 `setInputFiles(path)` 直接用磁盘文件名当 `File.name` —— 所以落盘时必须
 * 用目标文件名，不能加时间戳前缀污染它。
 */
function inlineUploadName(
  ctx: RunContext,
  node: { id: string; config: Record<string, unknown> }
): string {
  const template = String(node.config.fileName ?? '').trim()
  if (template) {
    const resolved = resolveTemplate(template, ctx)
    const missing = unresolvedTemplates(resolved)
    if (missing.length) {
      throw new Error(`文件名模板未能解析（上游缺少 ${missing.join('、')}）：${resolved}`)
    }
    return safeFileName(resolved, `${node.id}.bin`)
  }
  // 没配文件名时按 data URL 头里的 MIME 给个可读扩展名
  const mime = /^data:([^;,]+)/i.exec(String(node.config.fileBase64 ?? '').trim())?.[1] ?? ''
  const ext = mime.includes('/')
    ? (mime.split('/')[1] ?? 'bin').replace(/^x-/, '').replace('jpeg', 'jpg')
    : 'bin'
  return `upload-${node.id}.${ext}`
}

/**
 * 上传文件到页面的 <input type="file">（M7 上传类）。
 *
 * 用 setInputFiles 而不是模拟点击文件选择框：原生文件对话框不属于页面，
 * Playwright 也接管不了；setInputFiles 对隐藏输入框同样有效。
 *
 * 两种来源：
 *  - `filePath`：本地绝对路径，多文件用换行 / 逗号分隔（支持 {{run.xxx}}）；
 *  - `fileBase64`：上游直接给文件内容（如接口返回的图片 base64）。
 *    setInputFiles 只接受路径，所以先落到本次运行的 `uploads/` 再交给它 ——
 *    落盘而非内存 Buffer 的代价很小，换来的是运行产物可回看（这次到底传了什么）。
 */
export const browserUploadExecutor: NodeExecutor = {
  type: 'browser.upload',
  validate: (node) => {
    const errors: string[] = []
    if (!String(node.config.selector ?? '').trim()) errors.push('文件输入框选择器不能为空')
    const hasPath = Boolean(String(node.config.filePath ?? '').trim())
    const hasInline = Boolean(String(node.config.fileBase64 ?? '').trim())
    if (!hasPath && !hasInline) errors.push('请提供本地文件路径或内联文件内容')
    if (hasPath && hasInline) errors.push('本地文件与内联文件内容只能填一项')
    return errors
  },
  async run(ctx, node) {
    throwIfAborted(ctx)
    const rawPaths = resolveTemplate(String(node.config.filePath ?? ''), ctx)
    const paths = rawPaths
      .split(/[\r\n,]+/)
      .map((item) => item.trim())
      .filter(Boolean)
    const inline = resolveTemplate(String(node.config.fileBase64 ?? ''), ctx).trim()
    if (paths.length && inline) {
      throw new Error('「本地文件」与「文件内容」只能填一项：请清空其中一个')
    }
    if (!paths.length && !inline) {
      throw new Error('请提供本地文件路径或内联文件内容')
    }

    const missing = paths.filter((item) => !existsSync(item))
    if (missing.length) throw new Error(`本地文件不存在：${missing.join('、')}`)

    const page = await acquirePage(ctx)
    const timeout = numeric(node.config.timeoutMs, ctx.defaultTimeoutMs)

    let files = paths
    if (inline) {
      const name = inlineUploadName(ctx, node)
      const dir = join(ctx.downloadDir, 'uploads')
      mkdirSync(dir, { recursive: true })
      const saved = join(dir, name)
      const payload = inlinePayload(inline)
      if (payload.rescued) {
        ctx.logger(
          '文件内容里裹着序列化对象（上游多半把 html2png 返回的 {image,...} 整体传了下来而非 .image），已自动提取其中的 data URL；建议改上游脚本：img 取 result.image',
          { level: 'warn' }
        )
      }
      writeFileSync(saved, decodeInlineFile(inline))
      files = [saved]
      ctx.logger(`已把内联内容落盘为上传文件：${name}`, { path: saved })
    }

    // 文件输入框常被 CSS 隐藏，探测只能要求「挂载」而不是「可见」
    const target = await resolveLocator(page, node.config, selectorOf(ctx, node.config.selector), {
      timeoutMs: timeout,
      state: 'attached',
      nth: nthOf(ctx, node.config)
    })
    noteResolution(ctx, node, target)
    await target.locator.setInputFiles(files.length === 1 ? files[0] : files, { timeout })
    return {
      path: files.length === 1 ? files[0] : files,
      name: files.length === 1 ? basename(files[0]) : files.map((item) => basename(item))
    }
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
  browserExistsExecutor,
  browserAuthExecutor,
  browserExtractExecutor,
  browserScreenshotExecutor,
  browserDownloadExecutor,
  browserUploadExecutor
]

