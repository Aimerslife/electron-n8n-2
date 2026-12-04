import { CH } from '@shared/channels'
import {
  zBrowserDownload,
  zBrowserElementAt,
  zBrowserHighlight,
  zBrowserHtmlTree,
  zBrowserKeyboard,
  zBrowserMouse,
  zBrowserNavigate,
  zBrowserOpen,
  zBrowserResize,
  zBrowserSelectorFix,
  zBrowserSelectorFor,
  zBrowserSetPicking,
  zBrowserSetPopupPolicy,
  zBrowserSetViewport,
  zSessionPayload
} from '@shared/schemas'
import { handle } from './handle'
import { browserPool } from '../playwright/pool'
import { cancelDownload, downloadStatus, startDownload } from '../playwright/download'
import { verifySelectorCandidate } from '../playwright/selector-gen'
import { workflowDao } from '../store/dao/workflow.dao'
import { getSettings } from '../services/config.service'
import { aiConfigured, fixSelectorCandidates } from '../services/ai.service'
import type { BrowserSession } from '../playwright/session'
import type { SelectorCandidate } from '@shared/browser'

/**
 * AI 兜底（P2）：LLM 生成候选 → 页面逐个回测，只保留 count>0 的并按分数排序。
 * 未配置 AI 服务返回空数组（与「规则式无果」同语义，渲染层提示手动拾取）。
 * AI 调用失败直接向上抛：由 handle 折叠成 error，渲染层 toast 区分于「没修出」。
 */
async function aiFixCandidates(
  session: BrowserSession,
  selector: string,
  actionType?: string
): Promise<SelectorCandidate[]> {
  if (!aiConfigured()) return []
  const snapshot = await session.aiPageSnapshot()
  const raw = await fixSelectorCandidates({ selector, actionType, ...snapshot })
  const page = session.getPage()
  const verified: SelectorCandidate[] = []
  for (const candidate of raw.slice(0, 5)) {
    const result = await verifySelectorCandidate(page, candidate)
    if (result) verified.push(result)
  }
  return verified.sort((a, b) => b.score - a.score)
}

export function registerBrowserIpc(): void {
  handle(
    CH.browser.open,
    async (payload) => {
      const workflow = workflowDao.get(payload.workflowId)
      if (!workflow) throw new Error('工作流不存在')
      const settings = getSettings()

      return browserPool.open({
        workflowId: workflow.id,
        loginMode: workflow.loginMode,
        workspaceDir: settings.workspaceDir,
        url: payload.url || workflow.targetUrl || 'about:blank',
        viewport: payload.viewport,
        userAgent: payload.userAgent ?? null,
        picking: payload.picking ?? false,
        /**
         * 弹窗策略跟着工作流走：编辑器里配的「自动关闭浮层 + 自定义选择器」
         * 必须在打开预览时就注入，否则用户配了却看不到任何效果。
         * 之后开关的变化走 browser:setPopupPolicy 热更新。
         */
        autoDismissPopups: workflow.popupPolicy.autoDismiss,
        popupCloseSelectors: workflow.popupPolicy.closeSelectors,
        // 预览会话把关闭记录推给左侧「弹窗处理」的监测列表
        reportPopupLog: true,
        // 编辑器内嵌浏览器永远无头：它要把画面投屏到右侧面板里，
        // 弹出真实窗口既没必要也会抢焦点（设置项只影响正式运行）。
        headless: true,
        // 显式传了凭证就用它（用户可能刚在编辑器里换绑），否则跟随工作流绑定
        credentialId: payload.credentialId === undefined ? workflow.credentialId : payload.credentialId,
        defaultTimeoutMs: settings.defaultTimeoutMs,
        // 内嵌画面按显示端 DPR 渲染：1x 的图像铺到 150% / 200% 缩放的窗口上必然发虚
        deviceScaleFactor: payload.deviceScaleFactor
      })
    },
    zBrowserOpen
  )

  handle(
    CH.browser.close,
    async ({ sessionId }) => {
      await browserPool.close(sessionId)
    },
    zSessionPayload
  )

  handle(
    CH.browser.navigate,
    ({ sessionId, url }) => browserPool.require(sessionId).navigate(url),
    zBrowserNavigate
  )

  handle(
    CH.browser.goBack,
    ({ sessionId }) => browserPool.require(sessionId).goBack(),
    zSessionPayload
  )

  handle(
    CH.browser.reload,
    ({ sessionId }) => browserPool.require(sessionId).reload(),
    zSessionPayload
  )

  handle(
    CH.browser.resize,
    async ({ sessionId, width, height }) =>
      browserPool.require(sessionId).setViewport({ width, height }),
    zBrowserResize
  )

  handle(
    CH.browser.setViewport,
    async ({ sessionId, viewport }) => browserPool.require(sessionId).setViewport(viewport),
    zBrowserSetViewport
  )

  // 测试运行失败/停止后，用户直接点拾取时把运行会话转为编辑器会话
  handle(CH.browser.adopt, ({ sessionId }) => browserPool.adopt(sessionId), zSessionPayload)

  handle(
    CH.browser.setPicking,
    async ({ sessionId, enabled }) => {
      await browserPool.require(sessionId).setPicking(enabled)
    },
    zBrowserSetPicking
  )

  // 编辑器里拨「自动关闭浮层」或改选择器：直接推给已加载的页面，不用重开浏览器
  handle(
    CH.browser.setPopupPolicy,
    async ({ sessionId, autoDismiss, closeSelectors }) => {
      await browserPool.require(sessionId).applyPopupPolicy({ autoDismiss, closeSelectors })
    },
    zBrowserSetPopupPolicy
  )

  handle(
    CH.browser.inputMouse,
    async (payload) => {
      await browserPool.require(payload.sessionId).inputMouse(payload)
    },
    zBrowserMouse
  )

  handle(
    CH.browser.inputKeyboard,
    async (payload) => {
      await browserPool.require(payload.sessionId).inputKeyboard(payload)
    },
    zBrowserKeyboard
  )

  handle(
    CH.browser.htmlTree,
    ({ sessionId, maxBytes, framePath }) =>
      browserPool.require(sessionId).htmlTree(maxBytes, framePath),
    zBrowserHtmlTree
  )

  handle(
    CH.browser.highlight,
    async ({ sessionId, selector, mode, scroll, treePath, framePath }) => {
      await browserPool
        .require(sessionId)
        .highlight(
          selector,
          mode ?? 'hover',
          scroll ?? false,
          treePath ?? null,
          framePath ?? []
        )
    },
    zBrowserHighlight
  )

  handle(
    CH.browser.elementAt,
    async ({ sessionId, x, y }) => ({
      element: await browserPool.require(sessionId).elementAt(x, y)
    }),
    zBrowserElementAt
  )

  handle(
    CH.browser.saveState,
    ({ sessionId }) => browserPool.require(sessionId).persistStorageState(),
    zSessionPayload
  )

  handle(
    CH.browser.selectorFor,
    async ({ sessionId, selector }) => {
      const generated = await browserPool.require(sessionId).selectorFor(selector)
      return {
        candidates: generated.candidates,
        recommended: generated.recommended,
        confidence: generated.confidence,
        describe: generated.describe
      }
    },
    zBrowserSelectorFor
  )

  // 修复建议（R2 + P2 AI 兜底）：原选择器失效时先按相似变体重找元素；
  // 规则式无果且配置了 AI 服务时，抓页面快照让 LLM 生成候选并逐个回测真伪。
  // 两条路都没修出返回 null，由渲染层提示手动拾取。
  handle(
    CH.browser.selectorFix,
    async ({ sessionId, selector, actionType }) => {
      const session = browserPool.require(sessionId)
      const generated = await session.suggestFix(selector)
      if (generated) return { ...generated, source: 'rules' as const }

      const candidates = await aiFixCandidates(session, selector, actionType)
      if (!candidates.length) return null
      const recommended = candidates[0]
      return {
        candidates,
        recommended,
        confidence: recommended.score,
        describe: 'AI 生成的候选（已通过页面回测）',
        source: 'ai' as const
      }
    },
    zBrowserSelectorFix
  )

  // M9：应用内下载/更新内核。下载中重复 start 幂等返回当前状态；进度走事件推送
  handle(CH.browser.download, ({ action }) => (action === 'start' ? startDownload() : cancelDownload()), zBrowserDownload)
  handle(CH.browser.downloadStatus, () => downloadStatus())
}
