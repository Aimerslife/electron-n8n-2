/**
 * IPC 通道常量。命名规范：`域:动作`。
 * 请求-响应使用 ipcMain.handle；主进程主动推送使用 EVENT_CH（webContents.send）。
 */

export const CH = {
  app: {
    info: 'app:info',
    stats: 'app:stats',
    checkUpdate: 'app:checkUpdate',
    /** 自动更新（electron-updater）：查询状态快照 / 检查 / 下载 / 重启安装 */
    updateStatus: 'app:updateStatus',
    updateCheck: 'app:updateCheck',
    updateDownload: 'app:updateDownload',
    updateInstall: 'app:updateInstall',
    openExternal: 'app:openExternal',
    pickDirectory: 'app:pickDirectory',
    /** 选择数据文件（M7 数据源表单） */
    pickFile: 'app:pickFile',
    revealPath: 'app:revealPath',
    quit: 'app:quit',
    /** 应用内关闭确认：渲染层把用户选择回传主进程（主进程据此放行/取消关闭） */
    closeConfirmResult: 'app:closeConfirmResult',
    /** 打开独立 AI 聊天窗口（单例；已存在则聚焦）。状态变化走 EVENT_CH.chatWindowChanged */
    openChatWindow: 'app:openChatWindow',
    /** 关闭独立 AI 聊天窗口（独立窗口内「回到主窗口」按钮） */
    closeChatWindow: 'app:closeChatWindow',
    /** 查询独立聊天窗口是否开着（渲染层 reload 后恢复图标隐藏态） */
    chatWindowState: 'app:chatWindowState',
    /** 独立窗口请求主窗口导航（如去设置页）：聚焦主窗口并推送 EVENT_CH.appNavigate */
    revealMainWindow: 'app:revealMainWindow',
    /** 打开独立浏览器窗口（单例；已存在则聚焦并同步会话）。会话推送走 EVENT_CH.browserWindowSync */
    openBrowserWindow: 'app:openBrowserWindow',
    /** 会话状态同步给独立浏览器窗口（静默：窗口未开时仅由主进程记录，下次打开时带上最新） */
    syncBrowserWindow: 'app:syncBrowserWindow',
    /** 查询独立浏览器窗口开关状态与最近一次会话快照（独立窗口挂载时拉初始态） */
    browserWindowState: 'app:browserWindowState',
    /** 独立窗口的画布动作回传主窗口（拾取生成节点 / 点击反查节点），主进程转发给主窗口 */
    relayBrowserPick: 'app:relayBrowserPick'
  },
  window: {
    minimize: 'window:minimize',
    toggleMaximize: 'window:toggleMaximize',
    close: 'window:close',
    state: 'window:state'
  },
  clipboard: {
    writeText: 'clipboard:writeText',
    readText: 'clipboard:readText'
  },
  setting: {
    get: 'setting:get',
    update: 'setting:update',
    reset: 'setting:reset',
    export: 'setting:export',
    import: 'setting:import'
  },
  // 飞书应用机器人（全局唯一凭据；按 open_id 给个人发私聊卡片）
  feishu: {
    /** 连通性测试：缺省只验证 App ID/Secret 能否换 token；带 openId 则真发一条私聊卡片 */
    test: 'feishu:test'
  },
  // 全局变量（应用级环境变量）：加密存储，渲染层只见变量名清单
  env: {
    list: 'env:list',
    set: 'env:set',
    rename: 'env:rename'
  },
  // MCP 服务器（把工作流暴露为外部 AI 客户端可调用的工具）
  mcp: {
    /** 导出 stdio 连接配置为标准 mcpServers JSON 文件（供 Claude Desktop / Cursor 等导入） */
    exportConfig: 'mcp:exportConfig'
  },
  workflow: {
    list: 'workflow:list',
    get: 'workflow:get',
    create: 'workflow:create',
    update: 'workflow:update',
    saveGraph: 'workflow:saveGraph',
    duplicate: 'workflow:duplicate',
    archive: 'workflow:archive',
    remove: 'workflow:remove',
    publish: 'workflow:publish',
    versions: 'workflow:versions',
    /** 把生成的 Playwright 脚本另存为 .ts（只读参考） */
    exportScript: 'workflow:exportScript'
  },
  credential: {
    list: 'credential:list',
    create: 'credential:create',
    update: 'credential:update',
    remove: 'credential:remove',
    clearState: 'credential:clearState'
  },
  project: {
    list: 'project:list',
    get: 'project:get',
    create: 'project:create',
    update: 'project:update',
    remove: 'project:remove',
    saveCanvas: 'project:saveCanvas',
    validate: 'project:validate',
    publish: 'project:publish',
    duplicate: 'project:duplicate',
    armSchedule: 'project:armSchedule',
    export: 'project:export',
    import: 'project:import'
  },
  schedule: {
    preview: 'schedule:preview'
  },
  run: {
    start: 'run:start',
    stop: 'run:stop',
    pause: 'run:pause',
    resume: 'run:resume',
    manualRespond: 'run:manualRespond',
    instances: 'run:instances',
    previewScript: 'run:previewScript'
  },
  log: {
    list: 'log:list',
    detail: 'log:detail',
    remove: 'log:remove',
    clear: 'log:clear',
    prune: 'log:prune',
    screenshot: 'log:screenshot',
    samples: 'log:samples',
    export: 'log:export'
  },
  datasource: {
    list: 'datasource:list',
    create: 'datasource:create',
    update: 'datasource:update',
    remove: 'datasource:remove',
    test: 'datasource:test',
    preview: 'datasource:preview',
    draftPreview: 'datasource:draftPreview',
    references: 'datasource:references',
    reportTest: 'datasource:reportTest'
  },
  dashboard: {
    list: 'dashboard:list',
    create: 'dashboard:create',
    update: 'dashboard:update',
    remove: 'dashboard:remove',
    /** 卡片取数统一入口（主进程执行，带行数上限与超时） */
    runQuery: 'dashboard:runQuery',
    /** 单张卡片截图导出 PNG（渲染层给窗口内矩形，主进程按矩形 capturePage + 另存对话框） */
    exportWidgetPng: 'dashboard:exportWidgetPng',
    /** 工作流数据集：查某工作流最近一次成功运行的节点输出清单（卡片绑节点用） */
    workflowOutput: 'dashboard:workflowOutput',
    /** 看板问数：AI 依据看板各数据卡当前结果回答提问 */
    ask: 'dashboard:ask',
    /** 定时快照：立即按当前配置推一次飞书（测试用，不影响排期状态） */
    snapshotTest: 'dashboard:snapshotTest',
    /** 一键生成看板：按数据源列型分析自动生成布局（返回完整 layout，渲染层走既有 create 落库） */
    generate: 'dashboard:generate',
    /** AI 搭板：对话式变更计划（主进程 AI 出方案并物化校验，渲染层预览后应用） */
    aiPlan: 'dashboard:aiPlan',
    /** 告警测试：立即按规则取数评估一次并推送（不落状态，验证配置用） */
    alertTest: 'dashboard:alertTest'
  },
  reportdoc: {
    list: 'reportdoc:list',
    create: 'reportdoc:create',
    update: 'reportdoc:update',
    remove: 'reportdoc:remove',
    /** AI 结论叙述：按章节取数生成 conclusions（白名单校验，失败降级模板） */
    generateNarration: 'reportdoc:generateNarration',
    /** 内容级导出 PDF：渲染层送完整内容 HTML，主进程隐藏窗口渲染后 printToPDF（非窗口截图） */
    exportPdf: 'reportdoc:exportPdf',
    /** 内容级导出交互 HTML：自包含单文件（内嵌 echarts，浏览器打开图表可交互） */
    exportHtml: 'reportdoc:exportHtml',
    /** 生成并推送一次：按当前文档取数 → 结论 → markdown → 推飞书 → 留档（trigger=manual） */
    generate: 'reportdoc:generate',
    /** 推送留档历史 */
    runs: 'reportdoc:runs',
    /** 只推不生成：重推历史 run 的 markdown */
    push: 'reportdoc:push',
    /** webhook 连通性测试 */
    testWebhook: 'reportdoc:testWebhook',
    /** AI 一键生成报告草稿：从数据源列型分析出 ReportDoc 初稿 */
    draft: 'reportdoc:draft'
  },
  customNode: {
    list: 'custom-node:list',
    save: 'custom-node:save',
    remove: 'custom-node:remove'
  },
  http: {
    /** 请求流响应缓存列表（编辑器「缓存数据」栏） */
    cacheList: 'http:cacheList',
    /** 删除单条缓存（编辑器缓存记录的 × 按钮）；下次运行必然直连 */
    cacheRemove: 'http:cacheRemove'
  },
  ai: {
    /** 自然语言 → 工作流图（多轮对话；主进程负责 prompt 编排、解析与校验） */
    generateWorkflow: 'ai:generateWorkflow',
    /** 中止一次进行中的聊天生成（requestId 对应 generateWorkflow 调用） */
    stop: 'ai:stop',
    /** 聊天输入框「增强提示词」：把简短想法扩写成完整工作流描述（纯文本） */
    enhancePrompt: 'ai:enhancePrompt',
    /** 编辑器内围绕当前画布的问答（纯文本回答） */
    askContext: 'ai:askContext',
    /** 聊天滚动摘要：把被历史窗口裁掉的旧轮次压缩成要点文本（渲染层低频调用） */
    summarizeHistory: 'ai:summarizeHistory',
    /** 结合最近一次失败运行与当前图的失败诊断（纯文本回答） */
    diagnoseRun: 'ai:diagnoseRun',
    /** 失败自愈：AI 产出修复后的完整草稿（渲染层 diff 预览 + 一键应用） */
    repairWorkflow: 'ai:repairWorkflow',
    /** AI 编排项目画布：关联项目模式下按指令产出修改后的完整画布（diff 预览 + 一键应用） */
    modifyCanvas: 'ai:modifyCanvas',
    /** 设置页「测试连接」：最小请求验证 baseUrl+key+model，回显服务端真实模型名 */
    testConnection: 'ai:testConnection',
    /** 数据分析 Agent：围绕用户引用的数据源做只读分析（工具循环 + 聚合/采样小结果） */
    dataAgent: 'ai:dataAgent',
    /** 中止一次进行中的数据分析 Agent 调用（requestId 对应 dataAgent 调用） */
    stopDataAgent: 'ai:stopDataAgent',
    /** AI 聊天会话持久化（SQLite）：列表（瘦列）/ 单会话 / 整会话 upsert / 删除 */
    chatSessionList: 'ai:chatSessionList',
    chatSessionGet: 'ai:chatSessionGet',
    chatSessionSave: 'ai:chatSessionSave',
    chatSessionRemove: 'ai:chatSessionRemove'
  },
  browser: {
    open: 'browser:open',
    close: 'browser:close',
    navigate: 'browser:navigate',
    goBack: 'browser:goBack',
    reload: 'browser:reload',
    resize: 'browser:resize',
    /** 测试运行失败/停止后，把运行浏览器会话直接转为编辑器可拾取会话 */
    adopt: 'browser:adopt',
    setPicking: 'browser:setPicking',
    /** 浮层策略热更新（自动关闭开关 + 自定义选择器） */
    setPopupPolicy: 'browser:setPopupPolicy',
    inputMouse: 'browser:inputMouse',
    inputKeyboard: 'browser:inputKeyboard',
    setViewport: 'browser:setViewport',
    htmlTree: 'browser:htmlTree',
    highlight: 'browser:highlight',
    selectorFor: 'browser:selectorFor',
  selectorFix: 'browser:selectorFix',
    elementAt: 'browser:elementAt',
    /** 把当前会话的登录态立刻落盘（不等关闭浏览器），编辑器里手动登录后立即保存 */
    saveState: 'browser:saveState',
    /** 应用内下载/更新 Chromium 到浏览器目录（M9 / 文档 7.1） */
    download: 'browser:download',
    downloadStatus: 'browser:downloadStatus'
  }
} as const

/** 主进程 → 渲染进程的推送通道 */
export const EVENT_CH = {
  runEvent: 'run:event',
  /**
   * RunEvent 合批通道（2026-12-03）：节点事件按 200ms 批量推送（与 DB 落库同节拍），
   * 长流程高频日志不再逐条打满渲染进程消息泵。单条通道保留给 start/end 这类
   * 必须即时送达的终止事件与回放读取。
   */
  runEventBatch: 'run:event:batch',
  runInstances: 'run:instances',
  /** 节点过程快照：体积大、不落库，单独一条通道 */
  runShot: 'run:shot',
  windowState: 'window:state',
  /** 关闭确认请求：主进程把本地化文案与影响清单交给渲染层，用项目对话框展示 */
  closeConfirm: 'app:close-confirm',
  settingChanged: 'setting:changed',
  browserEvent: 'browser:event',
  workflowChanged: 'workflow:changed',
  /** 调度器提示：错过计划、被并发挡住、运行未能启动 */
  scheduleNotice: 'schedule:notice',
  /** 浏览器内核下载进度（设置页 Playwright 区块） */
  browserDownload: 'browser:download:event',
  /** 自动更新状态推送：检查结果 / 下载进度 / 下载完成 / 出错，全量状态快照 */
  appUpdate: 'app:update:event',
  /** AI 聊天流式增量：思考过程（reasoning）与正文（content），按 requestId 归属 */
  aiChatDelta: 'ai:chat:delta',
  /** AI 模型故障转移：默认模型失败后自动切换备选模型时广播，渲染层全局 toast */
  aiNotice: 'ai:notice',
  /** 独立 AI 聊天窗口开关状态变化：主窗口据此隐藏/恢复 AppRail 的聊天入口 */
  chatWindowChanged: 'chat-window:changed',
  /** 主窗口导航请求：独立窗口里点「去设置」等跨页动作时，让主窗口跳路由并聚焦 */
  appNavigate: 'app:navigate',
  /** 独立浏览器窗口的会话状态推送：主窗口把当前预览会话 / 投屏运行推给独立窗口 */
  browserWindowSync: 'browser-window:sync',
  /** 独立浏览器窗口的拾取动作回传：主窗口 PageEditorView 据此生成/定位节点 */
  browserPickAction: 'browser-window:pick-action'
} as const

/**
 * 递归收集嵌套常量对象的全部叶子字符串值 → 通道名联合类型。
 * 只做类型派生（import type 消费），无运行时代码。
 */
type FlattenChannels<T> = T extends string
  ? T
  : { [K in keyof T]: FlattenChannels<T[K]> }[keyof T]

/** 全部 invoke 通道名（从 CH 派生；ApiMap 键集合必须与它完全一致，审计在 api.ts） */
export type ChannelName = FlattenChannels<typeof CH>

/** 全部主→渲染事件通道名（从 EVENT_CH 派生；EventMap 键集合必须与它完全一致） */
export type EventChannelName = FlattenChannels<typeof EVENT_CH>
