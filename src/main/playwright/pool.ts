/**
 * 浏览器会话池。
 * 编辑器内的内嵌浏览器与正式运行共享同一套会话管理，运行结束/窗口关闭强制回收，
 * 保证「进程泄漏为 0」这条非功能要求。
 */
import { BrowserWindow, screen } from 'electron'
import { EVENT_CH } from '@shared/channels'
import type { BrowserEvent, Viewport } from '@shared/browser'
import { BrowserSession, type SessionOptions } from './session'
import { newId } from '../utils/id'
import { browserLog } from '../utils/logger'

const sessions = new Map<string, BrowserSession>()

function broadcast(event: BrowserEvent): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(EVENT_CH.browserEvent, event)
  }
}

export interface OpenSessionInput {
  workflowId: string
  loginMode: 'guest' | 'authed'
  workspaceDir: string
  url: string
  viewport: Viewport
  userAgent?: string | null
  picking?: boolean
  /** 归属运行：正式运行的浏览器按运行统计资源 */
  runId?: string | null
  /** 是否无头：编辑器内嵌浏览器必须无头，正式运行跟随设置项 */
  headless: boolean
  /** 绑定的凭证（登录态快照按凭证保存/复用） */
  credentialId?: string | null
  /** 默认操作超时（设置项） */
  defaultTimeoutMs?: number
  /** 显示端 DPR：渲染与截流分辨率都按它放大，否则高 DPI 屏上字会发虚 */
  deviceScaleFactor?: number
  /** 自动清扫升级通知 / 系统错误提示这类浮层（按工作流配置，运行与预览都生效） */
  autoDismissPopups?: boolean
  /** 自定义关闭选择器：在启发式之前优先尝试 */
  popupCloseSelectors?: string[]
  /** 是否把关闭记录推给渲染层（编辑器监测面板）；运行期留给节点日志 */
  reportPopupLog?: boolean
}

/** runId → 会话集合（按运行归因资源时要能反查它开了哪些浏览器） */
const sessionsByRun = new Map<string, Set<string>>()

function indexSession(sessionId: string, runId: string | null): void {
  if (!runId) return
  const set = sessionsByRun.get(runId) ?? new Set<string>()
  set.add(sessionId)
  sessionsByRun.set(runId, set)
}

function unindexSession(sessionId: string, runId: string | null): void {
  if (!runId) return
  const set = sessionsByRun.get(runId)
  if (!set) return
  set.delete(sessionId)
  if (!set.size) sessionsByRun.delete(runId)
}

export const browserPool = {
  async open(input: OpenSessionInput): Promise<{
    sessionId: string
    url: string
    title: string
    viewport: Viewport
  }> {
    const sessionId = newId('bs')
    const options: SessionOptions = {
      sessionId,
      workflowId: input.workflowId,
      loginMode: input.loginMode,
      workspaceDir: input.workspaceDir,
      url: input.url,
      viewport: input.viewport,
      userAgent: input.userAgent ?? null,
      picking: input.picking ?? false,
      runId: input.runId ?? null,
      headless: input.headless,
      credentialId: input.credentialId ?? null,
      defaultTimeoutMs: input.defaultTimeoutMs,
      autoDismissPopups: input.autoDismissPopups ?? false,
      popupCloseSelectors: input.popupCloseSelectors ?? [],
      reportPopupLog: input.reportPopupLog ?? false,
      // 调用方没传（运行态会话）就按主屏缩放兜底：总比硬编码 1 好
      deviceScaleFactor: input.deviceScaleFactor ?? screen.getPrimaryDisplay().scaleFactor
    }

    /**
     * 会话被动关闭（页面崩溃 / 用户关掉页面）时从池里摘除：
     * 否则 get() / pidsForRun() 会一直拿到一个已失效的会话，
     * 后续 acquirePage 复用它只会在已关闭的 Page 上抛错，并且进程归因永久错位。
     */
    const forgetSession = (): void => {
      sessions.delete(sessionId)
      unindexSession(sessionId, options.runId ?? null)
    }

    /**
     * 事件统一盖上 runId：渲染层据此把「正在运行的浏览器」投屏到编辑器舞台。
     * 会话本身不关心投屏语义，只负责产事件，归属信息在池这一层补齐。
     */
    const session = new BrowserSession(
      options,
      (event) => broadcast({ ...event, runId: options.runId ?? null }),
      forgetSession
    )
    sessions.set(sessionId, session)
    indexSession(sessionId, session.runId)

    try {
      const result = await session.open()
      // headless 一并记下来：设置项到底有没有生效，日志里必须能查
      browserLog.info('浏览器会话已创建', {
        sessionId,
        url: result.url,
        headless: options.headless,
        runId: options.runId ?? null
      })
      return { sessionId, ...result }
    } catch (error) {
      sessions.delete(sessionId)
      unindexSession(sessionId, session.runId)
      await session.close().catch(() => undefined)
      throw error
    }
  },

  /**
   * 把运行期会话「转正」为编辑器预览会话：不断开连接，只从运行归因里摘出来。
   * 测试运行结束后要停在最后一个节点，而不是关掉再按起始 URL 重开。
   */
  adopt(sessionId: string): boolean {
    const session = sessions.get(sessionId)
    if (!session) return false
    unindexSession(sessionId, session.runId)
    session.adopt()
    browserLog.info('运行会话已转为预览会话', { sessionId })
    return true
  },

  /** 某次运行打开的会话 id 列表 */
  sessionIdsForRun(runId: string): string[] {
    return [...(sessionsByRun.get(runId) ?? [])]
  },

  /** 某次运行的浏览器进程（会话认领的进程；调用方可再展开子孙得到完整进程树） */
  pidsForRun(runId: string): number[] {
    const pids: number[] = []
    for (const sessionId of sessionsByRun.get(runId) ?? []) {
      const session = sessions.get(sessionId)
      if (session) pids.push(...session.ownedPids)
    }
    return pids
  },

  /** 某次运行当前打开的浏览器数量（运行卡上的「浏览器 N」） */
  countForRun(runId: string): number {
    return sessionsByRun.get(runId)?.size ?? 0
  },

  get(sessionId: string): BrowserSession | undefined {
    return sessions.get(sessionId)
  },

  require(sessionId: string): BrowserSession {
    const session = sessions.get(sessionId)
    if (!session) throw new Error('浏览器会话不存在或已关闭')
    return session
  },

  async close(sessionId: string): Promise<void> {
    const session = sessions.get(sessionId)
    if (!session) return
    sessions.delete(sessionId)
    unindexSession(sessionId, session.runId)
    await session.close()
    browserLog.info('浏览器会话已关闭', { sessionId })
  },

  /**
   * 关闭使用该凭证的全部会话，返回关闭数量。
   *
   * 清除登录态必须走这一步：只删磁盘快照的话，内存里仍在登录态的会话
   * 会在关闭时把 Cookie 原样写回去（`close()` 里的 authed 保存），
   * 快照就「复活」了 —— 表现就是「清空后仍然检测到已登录」。
   */
  async closeByCredential(credentialId: string): Promise<number> {
    const targets = [...sessions.entries()]
      .filter(([, session]) => session.credentialId === credentialId)
      .map(([sessionId]) => sessionId)
    await Promise.all(targets.map((sessionId) => this.close(sessionId)))
    return targets.length
  },

  /**
   * 关闭指定工作流的全部会话。
   *
   * 换绑 / 解绑凭证时必须关：会话里存的仍是旧凭证的 Cookie，
   * 它关闭时会把快照写回「按工作流 id」的键，让刚清理掉的登录态复活。
   */
  async closeForWorkflows(workflowIds: string[]): Promise<number> {
    if (!workflowIds.length) return 0
    const wanted = new Set(workflowIds)
    const targets = [...sessions.entries()]
      .filter(([, session]) => wanted.has(session.workflowId))
      .map(([sessionId]) => sessionId)
    await Promise.all(targets.map((sessionId) => this.close(sessionId)))
    return targets.length
  },

  async closeAll(): Promise<void> {
    const ids = [...sessions.keys()]
    await Promise.all(ids.map((id) => this.close(id)))
  },

  count(): number {
    return sessions.size
  }
}
