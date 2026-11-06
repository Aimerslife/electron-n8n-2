/**
 * ApiMap —— IPC 的类型契约唯一定义源。
 * preload 依据它生成 `window.api.*` 的类型化签名，渲染层 100% 获得类型推导。
 */
import type {
  AiSettings,
  AppInfo,
  AppSettings,
  BrowserDownloadState,
  BrowserDownloadStatus,
  Credential,
  DataSource,
  DataSourceType,
  PopupPolicy,
  Project,
  ProjectCanvas,
  ProjectValidation,
  RunEvent,
  RunInstance,
  RunNodeEvent,
  RunNodeShot,
  RunRecord,
  RunSample,
  UpdateCheckResult,
  RunStatus,
  ScheduleNotice,
  SchedulePreview,
  TriggerType,
  Workflow,
  WorkflowGraph,
  WorkflowSummary,
  WorkflowType,
  WorkflowVersion,
  WorkspaceStats,
  HttpCacheRecord
} from './types'
import type {
  BrowserInputKeyboard,
  BrowserInputMouse,
  DomElementInfo,
  SelectorCandidate,
  Viewport
} from './browser'
import type { WorkflowEnvironment } from './env'
import type { CustomNodeDef } from './node-spec'
import type { ProjectImportResult } from './project-bundle'

export interface WindowState {
  maximized: boolean
  focused: boolean
}

/** 凭证创建：用户名/密码可空（只用登录态快照的凭证）；密码只在主进程侧加密落盘 */
export interface CredentialCreatePayload {
  name: string
  site?: string | null
  username?: string | null
  password?: string | null
  /** 登录页地址：登录态过期时自动重新登录用 */
  loginUrl?: string | null
  /** 是否允许自动填表登录 */
  autoLogin?: boolean
}

/** 凭证更新：字段缺省 = 不修改；显式 null = 清空 */
export interface CredentialUpdatePayload {
  id: string
  name?: string
  site?: string | null
  username?: string | null
  password?: string | null
  loginUrl?: string | null
  autoLogin?: boolean
}

export interface CreateWorkflowPayload {
  name: string
  type: WorkflowType
  description?: string | null
  /** M3 标签：创建时可直接带上；后续在「工作流详情」里编辑 */
  tags?: string[]
  /** M3 所属目录：null / 空串 = 未分类 */
  folder?: string | null
  targetUrl?: string | null
  credentialId?: string | null
  loginMode?: 'guest' | 'authed'
}

export interface UpdateWorkflowPayload {
  id: string
  name?: string
  description?: string | null
  tags?: string[]
  /** M3 所属目录：null = 未分类 */
  folder?: string | null
  draft?: WorkflowGraph
  targetUrl?: string | null
  credentialId?: string | null
  loginMode?: 'guest' | 'authed'
  /** 多环境变量表（M5 P1）：整表覆盖式保存 */
  environment?: WorkflowEnvironment
  /** 弹窗处理策略：整块覆盖式保存 */
  popupPolicy?: PopupPolicy
  archived?: boolean
}

export interface StartRunPayload {
  workflowId?: string
  projectId?: string
  trigger?: TriggerType
  /** 测试运行：沙盒执行，不参与项目正式运行统计 */
  isTest?: boolean
  /** 测试运行可覆盖输入数据 */
  input?: unknown
  /**
   * 输入兜底：上游完整输出。画布连线会把 input 收窄成首端口的值，
   * 带上完整输出，`{{input.body.data}}` 这类路径在测试运行时才能解析（与引擎一致）。
   */
  inputFallback?: unknown
  /** 只执行到该节点（含其上游子图）：编辑器「执行到此为止」 */
  stopAtNodeKey?: string
  headless?: boolean
}

export interface LogQuery {
  status?: RunStatus | 'all'
  trigger?: TriggerType | 'all'
  workflowId?: string | null
  projectId?: string | null
  keyword?: string
  from?: string | null
  to?: string | null
  onlyFailures?: boolean
  isTest?: boolean | null
  limit?: number
  offset?: number
}

export interface LogListResult {
  items: RunRecord[]
  total: number
}

export interface LogDetailResult {
  record: RunRecord
  events: RunNodeEvent[]
}

export interface PreviewScriptResult {
  code: string
  language: 'typescript' | 'javascript'
}

export interface BrowserOpenResult {
  sessionId: string
  url: string
  title: string
  viewport: Viewport
}

export interface HtmlTreeResult {
  html: string
  truncated: boolean
}

export interface SelectorForResult {
  candidates: SelectorCandidate[]
  recommended: SelectorCandidate
  confidence: number
  describe: string
  /**
   * 候选来源：`rules` = 相似变体规则式；`ai` = LLM 兜底（P2 AI 辅助选择器修复）。
   * selectorFor 不带该字段（拾取永远走规则式生成）。
   */
  source?: 'rules' | 'ai'
}

/** 数据源连通性测试结果 */
export interface DataSourceTestResult {
  ok: boolean
  message: string
  latencyMs: number
  rowCount?: number
}

/** 数据源预览：列名 + 前N行 */
export interface DataSourcePreviewResult {
  columns: string[]
  rows: Array<Record<string, unknown>>
  total: number
  truncated: boolean
}

/**
 * 通道 → { 请求体, 响应体 }
 * 约定：req 为 void 表示无需请求参数（preload 生成无参重载）
 */
export interface ApiMap {
  // --- app ---
  'app:info': { req: void; res: AppInfo }
  'app:stats': { req: void; res: WorkspaceStats }
  'app:checkUpdate': { req: void; res: UpdateCheckResult }
  'app:openExternal': { req: { url: string }; res: void }
  'app:pickDirectory': { req: { title?: string; defaultPath?: string } | void; res: string | null }
  'app:pickFile': {
    req: { title?: string; defaultPath?: string; filters?: Array<{ name: string; extensions: string[] }> } | void
    res: string | null
  }
  'app:revealPath': { req: { path: string }; res: void }
  'app:quit': { req: void; res: void }

  // --- window ---
  'window:minimize': { req: void; res: void }
  'window:toggleMaximize': { req: void; res: WindowState }
  'window:close': { req: void; res: void }
  'window:state': { req: void; res: WindowState }

  // --- clipboard（Electron 44：渲染进程不可用，必须主进程化）---
  'clipboard:writeText': { req: { text: string }; res: void }
  'clipboard:readText': { req: void; res: string }

  // --- settings ---
  'setting:get': { req: void; res: AppSettings }
  /** ai 段放宽：apiKey 明文仅存在于传输，主进程加密后写 apiKeyEnc，不进入渲染层类型 */
  'setting:update': {
    req: Partial<Omit<AppSettings, 'ai'>> & {
      ai?: Partial<AiSettings> & { apiKey?: string }
    }
    res: AppSettings
  }
  'setting:reset': { req: void; res: AppSettings }
  'setting:export': { req: void; res: string | null }
  'setting:import': { req: void; res: AppSettings | null }

  // --- workflow ---
  'workflow:list': {
    req: { includeArchived?: boolean; type?: WorkflowType | 'all' } | void
    res: WorkflowSummary[]
  }
  'workflow:get': { req: { id: string }; res: Workflow | null }
  'workflow:create': { req: CreateWorkflowPayload; res: Workflow }
  'workflow:update': { req: UpdateWorkflowPayload; res: Workflow }
  'workflow:saveGraph': { req: { id: string; graph: WorkflowGraph }; res: Workflow }
  'workflow:duplicate': { req: { id: string }; res: Workflow }
  'workflow:archive': { req: { id: string; archived: boolean }; res: Workflow }
  'workflow:remove': { req: { id: string }; res: { removed: boolean; blockedBy: string[] } }
  'workflow:publish': { req: { id: string }; res: WorkflowVersion }
  'workflow:versions': { req: { id: string }; res: WorkflowVersion[] }
  /** 把生成的 Playwright 脚本另存为 .ts；用户取消返回 null */
  'workflow:exportScript': { req: { id: string }; res: string | null }

  // --- credential（M4.4 / 7.2）---
  'credential:list': { req: void; res: Credential[] }
  'credential:create': { req: CredentialCreatePayload; res: Credential }
  'credential:update': { req: CredentialUpdatePayload; res: Credential }
  'credential:remove': { req: { id: string }; res: void }
  'credential:clearState': { req: { id: string }; res: void }

  // --- project ---
  'project:list': { req: void; res: Project[] }
  'project:get': { req: { id: string }; res: Project | null }
  'project:create': { req: { name: string; description?: string }; res: Project }
  'project:update': { req: Partial<Project> & { id: string }; res: Project }
  'project:remove': { req: { id: string }; res: void }
  'project:saveCanvas': { req: { id: string; canvas: ProjectCanvas }; res: Project }
  'project:validate': { req: { id: string }; res: ProjectValidation }
  'project:publish': { req: { id: string }; res: Project }
  'project:duplicate': { req: { id: string }; res: Project }
  'project:export': {
    /** targetPath 直传时跳过保存对话框（自动化 / CLI 场景） */
    req: { id: string; format: 'json' | 'md'; targetPath?: string }
    /** 用户取消另存对话框时返回 null */
    res: { path: string; format: 'json' | 'md' } | null
  }
  'project:import': {
    /** sourcePath 直传时跳过打开对话框（自动化 / CLI 场景）；UI 调用不传 */
    req: { sourcePath?: string }
    /** 用户取消打开对话框时返回 null */
    res: ProjectImportResult | null
  }

  // --- schedule ---
  'schedule:preview': {
    req: { expr: string; tz?: string | null; count?: number }
    res: SchedulePreview
  }

  // --- run ---
  'run:start': { req: StartRunPayload; res: { runId: string } }
  'run:stop': { req: { runId: string }; res: void }
  'run:pause': { req: { runId: string }; res: void }
  'run:resume': { req: { runId: string }; res: void }
  'run:instances': { req: void; res: RunInstance[] }
  /** 人工介入响应（manual.confirm）：确认 / 拒绝，note 为可选备注（requireNote 时必填） */
  'run:manualRespond': {
    req: { runId: string; nodeKey: string; action: 'confirm' | 'reject'; note?: string }
    res: void
  }
  'run:previewScript': { req: { id: string }; res: PreviewScriptResult }

  // --- log ---
  'log:list': { req: LogQuery | void; res: LogListResult }
  'log:detail': { req: { runId: string }; res: LogDetailResult | null }
  'log:remove': { req: { runIds: string[] }; res: void }
  'log:clear': { req: void; res: { removed: number } }
  'log:prune': { req: void; res: { removed: number } }
  /** 失败截图预览：返回 data URL；主进程侧限制只读工作空间/下载目录内的图片 */
  'log:screenshot': { req: { path: string }; res: { dataUrl: string } }
  /** 资源采样点：日志详情的内存曲线 */
  'log:samples': { req: { runId: string }; res: RunSample[] }
  /** 导出当前筛选结果；用户取消返回 null */
  'log:export': { req: LogQuery & { format?: 'csv' | 'json' }; res: string | null }

  // --- datasource（M7 数据连接器） ---
  'datasource:list': { req: void; res: DataSource[] }
  'datasource:create': {
    req: {
      name: string
      type: DataSourceType
      config: Record<string, unknown>
      /** mysql 密码（safeStorage 密文落盘；其余类型忽略） */
      password?: string
    }
    res: DataSource
  }
  'datasource:update': {
    req: {
      id: string
      name?: string
      config?: Record<string, unknown>
      /** undefined = 不改密码；null = 清除密码 */
      password?: string | null
    }
    res: DataSource
  }
  'datasource:remove': { req: { id: string }; res: void }

  // --- customNode（P2 自定义节点） ---
  'custom-node:list': { req: void; res: CustomNodeDef[] }
  /** 创建与更新共用：id 为空 = 新建（主进程生成） */
  'custom-node:save': { req: { def: CustomNodeDef }; res: CustomNodeDef }
  'custom-node:remove': { req: { id: string }; res: void }
  /** 测试连通性：传 id 测已存数据源，或传完整 config 测未保存的草稿 */
  'datasource:test': {
    req: {
      id?: string
      type?: DataSourceType
      config?: Record<string, unknown>
      password?: string | null
    }
    res: DataSourceTestResult
  }
  'datasource:preview': { req: { id: string; limit?: number }; res: DataSourcePreviewResult }

  // --- http（M5 请求流） ---
  'http:cacheList': { req: void; res: HttpCacheRecord[] }
  'http:cacheRemove': { req: { key: string }; res: void }

  // --- browser ---
  'browser:open': {
    req: {
      workflowId: string
      url: string
      viewport: Viewport
      /** 编辑器内嵌浏览器恒定无头，不开放 headless 开关（设置项只影响正式运行） */
      credentialId?: string | null
      userAgent?: string | null
      picking?: boolean
      /** 显示端 DPR：决定浏览器渲染与截流的分辨率（不传则按主屏缩放兜底） */
      deviceScaleFactor?: number
    }
    res: BrowserOpenResult
  }
  'browser:close': { req: { sessionId: string }; res: void }
  'browser:navigate': {
    req: { sessionId: string; url: string }
    res: { url: string; title: string }
  }
  'browser:goBack': { req: { sessionId: string }; res: { url: string; title: string } }
  'browser:reload': { req: { sessionId: string }; res: { url: string; title: string } }
  'browser:resize': {
    /** preset 只是界面记忆，主进程不用，故不进契约 */
    req: { sessionId: string; width: number; height: number }
    res: Viewport
  }
  'browser:setPicking': { req: { sessionId: string; enabled: boolean }; res: void }
  'browser:setPopupPolicy': {
    req: { sessionId: string; autoDismiss: boolean; closeSelectors: string[] }
    res: void
  }
  'browser:inputMouse': { req: BrowserInputMouse; res: void }
  'browser:inputKeyboard': { req: BrowserInputKeyboard; res: void }
  'browser:setViewport': { req: { sessionId: string; viewport: Viewport }; res: Viewport }
  'browser:htmlTree': { req: { sessionId: string; maxBytes?: number }; res: HtmlTreeResult }
  'browser:highlight': {
    req: { sessionId: string; selector: string | null; mode?: 'hover' | 'pick'; scroll?: boolean }
    res: void
  }
  'browser:selectorFor': {
    req: { sessionId: string; selector: string }
    res: SelectorForResult
  }
  /** 修复建议（R2）：失效选择器先走相似变体，无果且配置了 AI 时走 LLM 兜底；res 为 null 即两条路都没修出 */
  'browser:selectorFix': {
    req: { sessionId: string; selector: string; actionType?: string }
    res: SelectorForResult | null
  }
  /** 坐标处的元素信息（结构定位用，不生成选择器） */
  'browser:elementAt': {
    req: { sessionId: string; x: number; y: number }
    res: { element: DomElementInfo | null }
  }
  /**
   * 立刻把当前会话的登录态落盘（不等关闭浏览器）。
   *
   * 编辑器里手动登录后调它，快照马上写盘、凭证列表当场刷新，
   * 不必退出页面让会话在 close 时被动保存。
   */
  'browser:saveState': {
    req: { sessionId: string }
    res: {
      saved: boolean
      cookies: number
      updatedAt: string | null
      /** 实际写入的键：凭证 id（绑了凭证）或工作流 id；与界面当前凭证不一致说明会话还绑着旧凭证 */
      key: string
    }
  }
  /** 应用内下载/更新 Chromium：start 触发（进行中重复调用返回当前状态），cancel 中止 */
  'browser:download': { req: { action: 'start' | 'cancel' }; res: BrowserDownloadStatus }
  'browser:downloadStatus': { req: void; res: BrowserDownloadStatus }
}

export type Channel = keyof ApiMap

/** 主进程 → 渲染进程 的事件表 */
export interface EventMap {
  'run:event': RunEvent
  'run:instances': RunInstance[]
  /** 节点过程快照：只在测试运行期间推送，体积大但不落库 */
  'run:shot': RunNodeShot
  'window:state': WindowState
  'setting:changed': AppSettings
  'browser:event': unknown
  'workflow:changed': { id: string; reason: 'updated' | 'removed' | 'created' }
  'schedule:notice': ScheduleNotice
  /** 浏览器内核下载进度（设置页） */
  'browser:download:event': BrowserDownloadState
}
