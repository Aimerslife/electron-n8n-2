/**
 * IPC 通道常量。命名规范：`域:动作`。
 * 请求-响应使用 ipcMain.handle；主进程主动推送使用 EVENT_CH（webContents.send）。
 */

export const CH = {
  app: {
    info: 'app:info',
    stats: 'app:stats',
    checkUpdate: 'app:checkUpdate',
    openExternal: 'app:openExternal',
    pickDirectory: 'app:pickDirectory',
    /** 选择数据文件（M7 数据源表单） */
    pickFile: 'app:pickFile',
    revealPath: 'app:revealPath',
    quit: 'app:quit'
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
    preview: 'datasource:preview'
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
  browser: {
    open: 'browser:open',
    close: 'browser:close',
    navigate: 'browser:navigate',
    goBack: 'browser:goBack',
    reload: 'browser:reload',
    resize: 'browser:resize',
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
  runInstances: 'run:instances',
  /** 节点过程快照：体积大、不落库，单独一条通道 */
  runShot: 'run:shot',
  windowState: 'window:state',
  settingChanged: 'setting:changed',
  browserEvent: 'browser:event',
  workflowChanged: 'workflow:changed',
  /** 调度器提示：错过计划、被并发挡住、运行未能启动 */
  scheduleNotice: 'schedule:notice',
  /** 浏览器内核下载进度（设置页 Playwright 区块） */
  browserDownload: 'browser:download:event'
} as const
