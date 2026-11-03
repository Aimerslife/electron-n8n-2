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
  zBrowserSelectorFor,
  zBrowserSetPicking,
  zBrowserSetViewport,
  zSessionPayload
} from '@shared/schemas'
import { handle } from './handle'
import { browserPool } from '../playwright/pool'
import { cancelDownload, downloadStatus, startDownload } from '../playwright/download'
import { workflowDao } from '../store/dao/workflow.dao'
import { getSettings } from '../services/config.service'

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

  handle(
    CH.browser.setPicking,
    async ({ sessionId, enabled }) => {
      await browserPool.require(sessionId).setPicking(enabled)
    },
    zBrowserSetPicking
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
    ({ sessionId, maxBytes }) => browserPool.require(sessionId).htmlTree(maxBytes),
    zBrowserHtmlTree
  )

  handle(
    CH.browser.highlight,
    async ({ sessionId, selector, mode, scroll }) => {
      await browserPool.require(sessionId).highlight(selector, mode ?? 'hover', scroll ?? false)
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

  // M9：应用内下载/更新内核。下载中重复 start 幂等返回当前状态；进度走事件推送
  handle(CH.browser.download, ({ action }) => (action === 'start' ? startDownload() : cancelDownload()), zBrowserDownload)
  handle(CH.browser.downloadStatus, () => downloadStatus())
}
