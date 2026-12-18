/**
 * 渲染层的类型化 IPC 客户端。
 * 请求/响应类型全部来自 shared/api.ts 的 ApiMap —— IPC 契约 100% 类型覆盖。
 */
import { CH, EVENT_CH } from '@shared/channels'
import type { ApiMap, EventMap } from '@shared/api'
import type { IpcResult } from '@shared/types'

/**
 * Vue 的 ref / reactive / computed 都是 Proxy，直接当 IPC 参数会在结构化克隆阶段
 * 抛出 "An object could not be cloned."（报错只带通道名，看不出是哪个字段）。
 * 在 IPC 边界统一解包成纯数据，调用方可以放心把 store 里的对象直接传进来。
 */
function toPlain(value: unknown, seen = new WeakMap<object, unknown>()): unknown {
  if (value === null || typeof value !== 'object') {
    // 函数 / symbol 无法克隆：节点配置里误混进来的回调一律丢弃，不要拖垮整次调用
    return typeof value === 'function' || typeof value === 'symbol' ? undefined : value
  }
  // 这些类型本身是纯数据，且能原样通过结构化克隆
  if (value instanceof Date || value instanceof RegExp || value instanceof ArrayBuffer) return value
  if (ArrayBuffer.isView(value)) return value

  const cached = seen.get(value)
  if (cached !== undefined) return cached

  if (Array.isArray(value)) {
    const list: unknown[] = []
    seen.set(value, list)
    for (const item of value) list.push(toPlain(item, seen))
    return list
  }

  if (value instanceof Map) {
    const map = new Map<unknown, unknown>()
    seen.set(value, map)
    for (const [key, item] of value) map.set(toPlain(key, seen), toPlain(item, seen))
    return map
  }

  if (value instanceof Set) {
    const set = new Set<unknown>()
    seen.set(value, set)
    for (const item of value) set.add(toPlain(item, seen))
    return set
  }

  const plain: Record<string, unknown> = {}
  seen.set(value, plain)
  for (const key of Object.keys(value)) {
    plain[key] = toPlain((value as Record<string, unknown>)[key], seen)
  }
  return plain
}

async function invoke<K extends keyof ApiMap>(
  channel: K,
  ...args: ApiMap[K]['req'] extends void ? [] : [payload: ApiMap[K]['req']]
): Promise<ApiMap[K]['res']> {
  let raw: IpcResult<unknown> | undefined
  try {
    const payload = args.length ? toPlain(args[0]) : undefined
    raw = (await window.__ipc.invoke(channel as string, payload)) as IpcResult<unknown> | undefined
  } catch (error) {
    // ipcRenderer.invoke 在「返回值无法结构化克隆」等情况下会抛出 DOMException，
    // 直接抛出会在 Vue 里被显示成 "[object DOMException]"（毫无信息量）。
    // 这里统一转成带通道名的可读错误，排障成本从「猜」变成「看」。
    const err = error as Error
    throw new Error(
      `IPC ${String(channel)} 调用失败：${err?.name ?? 'Error'} · ${err?.message ?? String(error)}`,
      { cause: error }
    )
  }
  if (!raw) throw new Error(`IPC 无响应：${String(channel)}`)
  if (!raw.ok) throw new Error(raw.error)
  return raw.data as ApiMap[K]['res']
}

export function onEvent<K extends keyof EventMap>(
  channel: K,
  handler: (payload: EventMap[K]) => void
): () => void {
  return window.__ipc.on(channel as string, (payload) => handler(payload as EventMap[K]))
}

export const api = {
  app: {
    info: () => invoke(CH.app.info),
    stats: () => invoke(CH.app.stats),
    checkUpdate: () => invoke(CH.app.checkUpdate),
    /** 自动更新（electron-updater）：状态快照 / 检查 / 下载 / 退出安装 */
    updateStatus: () => invoke(CH.app.updateStatus),
    updateCheck: () => invoke(CH.app.updateCheck),
    updateDownload: () => invoke(CH.app.updateDownload),
    updateInstall: () => invoke(CH.app.updateInstall),
    openExternal: (url: string) => invoke(CH.app.openExternal, { url }),
    pickDirectory: (payload?: { title?: string; defaultPath?: string }) =>
      invoke(CH.app.pickDirectory, payload ?? {}),
    pickFile: (
      payload?: import('@shared/api').ApiMap['app:pickFile']['req']
    ) => invoke(CH.app.pickFile, payload ?? {}),
    revealPath: (path: string) => invoke(CH.app.revealPath, { path }),
    openChatWindow: () => invoke(CH.app.openChatWindow),
    closeChatWindow: () => invoke(CH.app.closeChatWindow),
    chatWindowState: () => invoke(CH.app.chatWindowState),
    revealMainWindow: (route: string) => invoke(CH.app.revealMainWindow, { route }),
    /** 独立浏览器窗口：打开（单例）/ 静默同步会话 / 查询状态 / 拾取动作回传主窗口 */
    openBrowserWindow: (payload: import('@shared/api').BrowserWindowSync) =>
      invoke(CH.app.openBrowserWindow, payload),
    syncBrowserWindow: (payload: import('@shared/api').BrowserWindowSync) =>
      invoke(CH.app.syncBrowserWindow, payload),
    browserWindowState: () => invoke(CH.app.browserWindowState),
    relayBrowserPick: (payload: import('@shared/api').BrowserPickRelay) =>
      invoke(CH.app.relayBrowserPick, payload),
    /** 关闭确认结果：主进程据此放行或取消关闭 */
    confirmClose: (confirm: boolean) => invoke(CH.app.closeConfirmResult, { confirm }),
    quit: () => invoke(CH.app.quit)
  },
  window: {
    minimize: () => invoke(CH.window.minimize),
    toggleMaximize: () => invoke(CH.window.toggleMaximize),
    close: () => invoke(CH.window.close),
    state: () => invoke(CH.window.state)
  },
  clipboard: {
    writeText: (text: string) => invoke(CH.clipboard.writeText, { text }),
    readText: () => invoke(CH.clipboard.readText)
  },
  credential: {
    list: () => invoke(CH.credential.list),
    create: (payload: import('@shared/api').CredentialCreatePayload) =>
      invoke(CH.credential.create, payload),
    update: (payload: import('@shared/api').CredentialUpdatePayload) =>
      invoke(CH.credential.update, payload),
    remove: (id: string) => invoke(CH.credential.remove, { id }),
    clearState: (id: string) => invoke(CH.credential.clearState, { id })
  },
  setting: {
    get: () => invoke(CH.setting.get),
    update: (payload: Partial<import('@shared/types').AppSettings>) =>
      invoke(CH.setting.update, payload),
    reset: () => invoke(CH.setting.reset),
    exportFile: () => invoke(CH.setting.export),
    importFile: () => invoke(CH.setting.import)
  },
  feishu: {
    /** 连通性测试：不传 openId = 只验证凭据；传了则真发一条私聊卡片 */
    test: (payload?: { openId?: string }) => invoke(CH.feishu.test, payload ?? {})
  },
  env: {
    /** 变量名清单（值加密存储，渲染层永远拿不到明文） */
    list: () => invoke(CH.env.list),
    /** 设置/更新一个变量；value 传空字符串 = 删除。明文只出现在这一次请求里 */
    set: (key: string, value: string) => invoke(CH.env.set, { key, value }),
    /** 改名：值原样保留（主进程原子完成，渲染层不接触值） */
    rename: (key: string, newKey: string) => invoke(CH.env.rename, { key, newKey })
  },
  mcp: {
    /** 导出 MCP 连接配置为标准 mcpServers JSON 文件（用户取消时 saved=false） */
    exportConfig: () => invoke(CH.mcp.exportConfig)
  },
  workflow: {
    list: (payload?: { includeArchived?: boolean; type?: import('@shared/types').WorkflowType | 'all' }) =>
      invoke(CH.workflow.list, payload ?? {}),
    get: (id: string) => invoke(CH.workflow.get, { id }),
    create: (payload: import('@shared/api').CreateWorkflowPayload) =>
      invoke(CH.workflow.create, payload),
    update: (payload: import('@shared/api').UpdateWorkflowPayload) =>
      invoke(CH.workflow.update, payload),
    saveGraph: (id: string, graph: import('@shared/types').WorkflowGraph) =>
      invoke(CH.workflow.saveGraph, { id, graph }),
    duplicate: (id: string) => invoke(CH.workflow.duplicate, { id }),
    archive: (id: string, archived: boolean) => invoke(CH.workflow.archive, { id, archived }),
    remove: (id: string) => invoke(CH.workflow.remove, { id }),
    publish: (id: string) => invoke(CH.workflow.publish, { id }),
    versions: (id: string) => invoke(CH.workflow.versions, { id }),
    exportScript: (id: string) => invoke(CH.workflow.exportScript, { id })
  },
  project: {
    list: () => invoke(CH.project.list),
    get: (id: string) => invoke(CH.project.get, { id }),
    create: (name: string, description?: string) => invoke(CH.project.create, { name, description }),
    update: (payload: Partial<import('@shared/types').Project> & { id: string }) =>
      invoke(CH.project.update, payload),
    remove: (id: string) => invoke(CH.project.remove, { id }),
    saveCanvas: (id: string, canvas: import('@shared/types').ProjectCanvas) =>
      invoke(CH.project.saveCanvas, { id, canvas }),
    validate: (id: string) => invoke(CH.project.validate, { id }),
    publish: (id: string) => invoke(CH.project.publish, { id }),
    duplicate: (id: string) => invoke(CH.project.duplicate, { id }),
    /** 启用/停用自动调度（点亮/熄灭 cron 开关；正式运行也会自动点亮） */
    armSchedule: (id: string, armed: boolean) => invoke(CH.project.armSchedule, { id, armed }),
    /** 导出项目为 JSON（全量）或 Markdown（文档 + 内嵌数据块）；用户取消返回 null */
    export: (id: string, format: 'json' | 'md') => invoke(CH.project.export, { id, format }),
    /** 从文件导入（JSON 全量重建 / Markdown 骨架生成）；用户取消返回 null */
    import: (sourcePath?: string) => invoke(CH.project.import, { sourcePath })
  },
  run: {
    start: (payload: import('@shared/api').StartRunPayload) => invoke(CH.run.start, payload),
    stop: (runId: string) => invoke(CH.run.stop, { runId }),
    pause: (runId: string) => invoke(CH.run.pause, { runId }),
    resume: (runId: string) => invoke(CH.run.resume, { runId }),
    respond: (
      runId: string,
      payload: { nodeKey: string; action: 'confirm' | 'reject'; note?: string }
    ) => invoke(CH.run.manualRespond, { runId, ...payload }),
    instances: () => invoke(CH.run.instances),
    previewScript: (id: string) => invoke(CH.run.previewScript, { id })
  },
  schedule: {
    preview: (expr: string, tz?: string | null, count?: number) =>
      invoke(CH.schedule.preview, { expr, tz: tz ?? null, count: count ?? 3 })
  },
  http: {
    /** 请求流响应缓存列表（编辑器「缓存数据」栏；只读，写入/失效由执行器管理） */
    cacheList: () => invoke(CH.http.cacheList),
    /** 删除单条缓存：删除后下次运行必然直连重取 */
    cacheRemove: (key: string) => invoke(CH.http.cacheRemove, { key })
  },
  log: {
    list: (query?: import('@shared/api').LogQuery) => invoke(CH.log.list, query ?? {}),
    detail: (runId: string) => invoke(CH.log.detail, { runId }),
    remove: (runIds: string[]) => invoke(CH.log.remove, { runIds }),
    clear: () => invoke(CH.log.clear),
    prune: () => invoke(CH.log.prune),
    /** 失败截图预览（返回 data URL；主进程侧限制可读范围） */
    screenshot: (path: string) => invoke(CH.log.screenshot, { path }),
    export: (payload: import('@shared/api').ApiMap['log:export']['req']) =>
      invoke(CH.log.export, payload),
    samples: (runId: string) => invoke(CH.log.samples, { runId })
  },
  datasource: {
    list: () => invoke(CH.datasource.list),
    create: (
      payload: import('@shared/api').ApiMap['datasource:create']['req']
    ) => invoke(CH.datasource.create, payload),
    update: (
      payload: import('@shared/api').ApiMap['datasource:update']['req']
    ) => invoke(CH.datasource.update, payload),
    remove: (id: string) => invoke(CH.datasource.remove, { id }),
    test: (payload: import('@shared/api').ApiMap['datasource:test']['req']) =>
      invoke(CH.datasource.test, payload),
    preview: (id: string, limit?: number) => invoke(CH.datasource.preview, { id, limit }),
    draftPreview: (
      payload: import('@shared/api').ApiMap['datasource:draftPreview']['req']
    ) => invoke(CH.datasource.draftPreview, payload),
    references: (id: string) => invoke(CH.datasource.references, { id }),
    reportTest: (payload: import('@shared/api').ApiMap['datasource:reportTest']['req']) =>
      invoke(CH.datasource.reportTest, payload)
  },
  dashboard: {
    list: () => invoke(CH.dashboard.list),
    create: (payload: import('@shared/api').ApiMap['dashboard:create']['req']) =>
      invoke(CH.dashboard.create, payload),
    update: (payload: import('@shared/api').ApiMap['dashboard:update']['req']) =>
      invoke(CH.dashboard.update, payload),
    remove: (id: string) => invoke(CH.dashboard.remove, { id }),
    runQuery: (payload: import('@shared/api').ApiMap['dashboard:runQuery']['req']) =>
      invoke(CH.dashboard.runQuery, payload),
    exportWidgetPng: (payload: import('@shared/api').ApiMap['dashboard:exportWidgetPng']['req']) =>
      invoke(CH.dashboard.exportWidgetPng, payload),
    alertTest: (payload: import('@shared/api').ApiMap['dashboard:alertTest']['req']) =>
      invoke(CH.dashboard.alertTest, payload),
    workflowOutput: (workflowId: string) => invoke(CH.dashboard.workflowOutput, { workflowId }),
    ask: (boardId: string, question: string) => invoke(CH.dashboard.ask, { boardId, question }),
    snapshotTest: (boardId: string) => invoke(CH.dashboard.snapshotTest, { boardId }),
    generate: (sourceId: string) => invoke(CH.dashboard.generate, { sourceId }),
    /** AI 搭板：对话式变更计划（主进程 AI 出方案并物化校验，渲染层预览后应用） */
    aiPlan: (payload: import('@shared/api').ApiMap['dashboard:aiPlan']['req']) =>
      invoke(CH.dashboard.aiPlan, payload) as Promise<import('@shared/types').BoardAiPlanResult>
  },
  reportdoc: {
    list: () => invoke(CH.reportdoc.list),
    create: (payload: import('@shared/api').ApiMap['reportdoc:create']['req']) =>
      invoke(CH.reportdoc.create, payload),
    update: (payload: import('@shared/api').ApiMap['reportdoc:update']['req']) =>
      invoke(CH.reportdoc.update, payload),
    remove: (id: string) => invoke(CH.reportdoc.remove, { id }),
    /** AI 结论叙述：按章节取数生成 conclusions（level=ai/template） */
    generateNarration: (id: string, sectionIndex: number) =>
      invoke(CH.reportdoc.generateNarration, { id, sectionIndex }),
    /** 内容级导出 PDF：渲染层构建内容 HTML，主进程隐藏窗口渲染后 printToPDF（返回路径，取消 = null） */
    exportPdf: (name: string, html: string) => invoke(CH.reportdoc.exportPdf, { name, html }),
    /** 内容级导出交互 HTML：自包含单文件落盘（内嵌 echarts；返回路径，取消 = null） */
    exportHtml: (name: string, html: string) => invoke(CH.reportdoc.exportHtml, { name, html }),
    /** 生成并推送一次（返回推送留档） */
    generate: (id: string, trigger?: 'manual' | 'cron') =>
      invoke(CH.reportdoc.generate, { id, trigger: trigger ?? 'manual' }),
    /** 某文档的推送留档历史（最新的在前） */
    runs: (reportDocId: string, limit?: number) => invoke(CH.reportdoc.runs, { reportDocId, limit }),
    /** 重推一次历史留档（按文档当前渠道再发一遍） */
    push: (runId: string) => invoke(CH.reportdoc.push, { runId }),
    /** 测试飞书 webhook 连通性 */
    testWebhook: (url: string) => invoke(CH.reportdoc.testWebhook, { url }),
    /** AI 一键生成报告草稿（不落库；返回 { name, doc } 初稿） */
    draft: (sourceId: string) => invoke(CH.reportdoc.draft, { sourceId })
  },
  customNode: {
    list: () => invoke(CH.customNode.list),
    save: (payload: ApiMap['custom-node:save']['req']) => invoke(CH.customNode.save, payload),
    remove: (id: string) => invoke(CH.customNode.remove, { id })
  },
  browser: {
    open: (payload: ApiMap['browser:open']['req']) => invoke(CH.browser.open, payload),
    close: (sessionId: string) => invoke(CH.browser.close, { sessionId }),
    /** 接管运行浏览器会话（失败/停止后立即拾取用） */
    adopt: (sessionId: string) => invoke(CH.browser.adopt, { sessionId }),
    navigate: (sessionId: string, url: string) => invoke(CH.browser.navigate, { sessionId, url }),
    goBack: (sessionId: string) => invoke(CH.browser.goBack, { sessionId }),
    reload: (sessionId: string) => invoke(CH.browser.reload, { sessionId }),
    resize: (sessionId: string, width: number, height: number) =>
      invoke(CH.browser.resize, { sessionId, width, height }),
    setPicking: (sessionId: string, enabled: boolean) =>
      invoke(CH.browser.setPicking, { sessionId, enabled }),
    /** 浮层策略热更新：拨开关 / 改选择器后立刻推给运行中的页面 */
    setPopupPolicy: (payload: ApiMap['browser:setPopupPolicy']['req']) =>
      invoke(CH.browser.setPopupPolicy, payload),
    inputMouse: (payload: ApiMap['browser:inputMouse']['req']) =>
      invoke(CH.browser.inputMouse, payload),
    inputKeyboard: (payload: ApiMap['browser:inputKeyboard']['req']) =>
      invoke(CH.browser.inputKeyboard, payload),
    setViewport: (sessionId: string, viewport: { width: number; height: number }) =>
      invoke(CH.browser.setViewport, { sessionId, viewport }),
    htmlTree: (sessionId: string, maxBytes?: number, framePath?: string[]) =>
      invoke(CH.browser.htmlTree, { sessionId, maxBytes, framePath }),
    /** 应用内下载/更新 Chromium（M9）；进度订阅 ev.browserDownload */
    download: (action: 'start' | 'cancel') => invoke(CH.browser.download, { action }),
    downloadStatus: () => invoke(CH.browser.downloadStatus),
    highlight: (
      sessionId: string,
      selector: string | null,
      mode?: 'hover' | 'pick',
      scroll?: boolean,
      treePath?: string | null,
      framePath?: string[]
    ) => invoke(CH.browser.highlight, { sessionId, selector, mode, scroll, treePath, framePath }),
    /** 立刻把当前会话的登录态落盘（编辑器内手动登录后保存） */
    saveState: (sessionId: string) => invoke(CH.browser.saveState, { sessionId }),
    selectorFor: (sessionId: string, selector: string) =>
      invoke(CH.browser.selectorFor, { sessionId, selector }),
    suggestFix: (sessionId: string, selector: string, actionType?: string) =>
      invoke(CH.browser.selectorFix, { sessionId, selector, actionType }),
    elementAt: (sessionId: string, x: number, y: number) =>
      invoke(CH.browser.elementAt, { sessionId, x, y })
  },
  ai: {
    /** 自然语言 → 工作流图（多轮对话；主进程已校验，返回即可直接落库） */
    generateWorkflow: (payload: import('@shared/api').AiGenerateWorkflowPayload) =>
      invoke(CH.ai.generateWorkflow, payload),
    /** 中止一次进行中的聊天生成（按 requestId 归属） */
    stopChat: (requestId: string) => invoke(CH.ai.stop, { requestId }),
    /** 聊天输入框「增强提示词」：扩写简短想法为完整工作流描述（返回纯文本） */
    enhancePrompt: (payload: import('@shared/api').AiEnhancePayload) => invoke(CH.ai.enhancePrompt, payload),
    /** 编辑器内围绕当前画布的问答（返回纯文本） */
    askContext: (payload: import('@shared/api').AiAskContextPayload) => invoke(CH.ai.askContext, payload),
    /** 聊天滚动摘要：把被历史窗口裁掉的旧轮次压缩成要点文本（后台低频调用，失败静默） */
    summarizeHistory: (payload: import('@shared/api').AiSummarizeHistoryPayload) =>
      invoke(CH.ai.summarizeHistory, payload),
    /** 结合最近一次失败运行与当前图的失败诊断（返回纯文本） */
    diagnoseRun: (payload: import('@shared/api').AiDiagnosePayload) => invoke(CH.ai.diagnoseRun, payload),
    /** 失败自愈：AI 产出修复后的完整草稿（normalize 已过，返回即可 diff + 落库） */
    repairWorkflow: (payload: import('@shared/api').AiRepairPayload) => invoke(CH.ai.repairWorkflow, payload),
    /** AI 编排项目画布：AI 产出修改后的完整画布（校验已过，返回即可 diff + saveCanvas） */
    modifyCanvas: (payload: import('@shared/api').AiModifyCanvasPayload) => invoke(CH.ai.modifyCanvas, payload),
    /** 设置页「测试连接」：最小请求验证配置，成功回显服务端真实模型名 */
    testConnection: (payload: import('@shared/api').AiTestConnectionPayload) =>
      invoke(CH.ai.testConnection, payload),
    /** 数据分析 Agent：围绕用户引用的数据源做只读分析（主进程已算好产物与权限校验） */
    dataAgent: (payload: import('@shared/api').AiDataAgentPayload) => invoke(CH.ai.dataAgent, payload),
    /** 中止一次进行中的数据分析 Agent 调用（按 requestId 归属） */
    stopDataAgent: (requestId: string) => invoke(CH.ai.stopDataAgent, { requestId }),
    /** 聊天会话 SQLite 持久化：列表（瘦列）/ 单会话 / 整会话 upsert / 删除 */
    chatSession: {
      list: () => invoke(CH.ai.chatSessionList),
      get: (id: string) => invoke(CH.ai.chatSessionGet, { id }),
      save: (payload: import('@shared/api').ChatSessionSavePayload) => invoke(CH.ai.chatSessionSave, payload),
      remove: (id: string) => invoke(CH.ai.chatSessionRemove, { id })
    }
  }
}

export const ev = EVENT_CH
