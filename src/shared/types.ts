/**
 * FlowPilot 领域模型 —— 主进程 / 渲染进程共享的唯一定义源。
 * 契约冻结原则：本文件与 channels.ts、api.ts、schemas.ts 在 S1 阶段冻结，之后只增不改。
 */
import type { WorkflowEnvironment } from './env'

/* ------------------------------------------------------------------ */
/* 基础枚举                                                            */
/* ------------------------------------------------------------------ */

export type WorkflowType = 'page' | 'http' | 'script'

export type LoginMode = 'guest' | 'authed'

export type ProjectStatus = 'draft' | 'tested' | 'published'

export type TriggerType = 'manual' | 'cron' | 'upstream'

export type RunStatus = 'queued' | 'running' | 'paused' | 'success' | 'failed' | 'stopped'

export type NodeStatus = 'pending' | 'running' | 'success' | 'failed' | 'skipped' | 'paused'

export type RunEventType = 'run:start' | 'run:end' | 'node:start' | 'node:success' | 'node:failed' | 'log'

export type PortDataType = 'string' | 'number' | 'boolean' | 'object' | 'array' | 'file' | 'any'

/** 明暗模式 + 彩色主题（彩色主题为浅色底 + 品牌强调色，data-theme 直接取主题名） */
export type ThemeMode =
  | 'light'
  | 'dark'
  | 'system'
  | 'ocean'
  | 'forest'
  | 'violet'
  | 'sunset'
  /** 从 Lab / MANIFOLD 页面提取的纸灰 + ink 体系 */
  | 'chipGray'

export type Locale = 'zh-CN' | 'en-US'

/** 浏览器内核来源：自定义目录 > playwright 自带 > 系统回退 > 未找到 */
export type BrowserSource = 'custom' | 'bundled' | 'system' | 'none'

/* ------------------------------------------------------------------ */
/* 节点图                                                              */
/* ------------------------------------------------------------------ */

export interface PortDef {
  key: string
  label: string
  dataType: PortDataType
  required?: boolean
  /** 自定义映射产生的输出（如请求流的输出映射）：下游可用它区分「上游原生输出」与「映射派生字段」 */
  custom?: boolean
}

/** 请求流响应缓存记录（http_cache 表）：编辑器的「缓存数据」栏与主进程执行器共用一份契约 */
export interface HttpCacheRecord {
  key: string
  method: string
  url: string
  status: number
  /** 命中时原样交给下游的节点输出（status/body/headers/cookies/raw + 输出映射；指定缓存变量时为 { 变量: 值 }） */
  output: unknown
  createdAt: string
  /** 过期时间（毫秒时间戳）；0 = 永不过期 */
  expiresAt: number
}

export interface NodeRetryPolicy {
  count: number
  intervalMs: number
}

export interface WorkflowNode {
  id: string
  /** 节点类型，对应执行器注册表 key，如 'script.js' | 'browser.click' | 'http.request' */
  type: string
  name: string
  config: Record<string, unknown>
  inputs: PortDef[]
  outputs: PortDef[]
  position: { x: number; y: number }
  retry?: NodeRetryPolicy
  timeoutMs?: number
}

export interface WorkflowEdge {
  id: string
  source: string
  sourceHandle?: string | null
  target: string
  targetHandle?: string | null
}

export interface WorkflowGraph {
  nodes: WorkflowNode[]
  edges: WorkflowEdge[]
}

/* ------------------------------------------------------------------ */
/* 工作流                                                              */
/* ------------------------------------------------------------------ */

export interface Workflow {
  id: string
  name: string
  type: WorkflowType
  description: string | null
  tags: string[]
  /** 所属目录（M3）：自由文本，null = 未分类 */
  folder: string | null
  draft: WorkflowGraph
  targetUrl: string | null
  loginMode: LoginMode
  credentialId: string | null
  /** 多环境变量表（M5 P1）：active 环境生效，运行时以 `{{env.KEY}}` 引用 */
  environment: WorkflowEnvironment
  archived: boolean
  createdAt: string
  updatedAt: string
}

export interface WorkflowStat {
  runCount: number
  successCount: number
  failureCount: number
  successRate: number
  avgDurationMs: number
  peakMemoryMb: number
}

export interface WorkflowSummary {
  id: string
  name: string
  type: WorkflowType
  targetUrl: string | null
  loginMode: LoginMode
  tags: string[]
  /** 所属目录（M3）：自由文本，null = 未分类 */
  folder: string | null
  archived: boolean
  nodeCount: number
  createdAt: string
  updatedAt: string
  stat: WorkflowStat
  lastRun: RunRecord | null
}

export interface WorkflowVersion {
  id: string
  workflowId: string
  version: number
  snapshot: WorkflowGraph
  publishedAt: string
}

/* ------------------------------------------------------------------ */
/* 项目                                                                */
/* ------------------------------------------------------------------ */

export interface ProjectResourceQuota {
  maxMemoryMB: number
  maxBrowsers: number
  maxPages: number
}

/**
 * 项目级失败重试策略（M6）。
 * 只作为**节点未单独配置 retry 时**的默认值：节点自己的设置永远优先，
 * 避免引入第二个「到底哪套生效」的语义。
 */
export interface ProjectRetryPolicy {
  count: number
  intervalMs: number
}

/**
 * 项目级失败策略（文档 6.2）：
 *  - continue-independent：失败节点的下游跳过，无依赖分支继续执行（v1.0 固有行为，默认）
 *  - fail-fast：失败即停，立即取消运行中尚未完成的所有节点（整次运行记为 failed）
 */
export type ProjectFailurePolicy = 'continue-independent' | 'fail-fast'

export type CanvasNodeKind = 'workflow' | 'project'

export interface ProjectCanvasNode {
  nodeKey: string
  /** 引用类型：workflow = 普通工作流；project = 嵌套子项目（M6 P1） */
  kind: CanvasNodeKind
  /** kind = workflow 时指向被引用的工作流 */
  workflowId: string | null
  /** kind = project 时指向被嵌套的项目 */
  projectId: string | null
  versionId: string | null
  position: { x: number; y: number }
}

export interface ProjectCanvas {
  nodes: ProjectCanvasNode[]
  edges: WorkflowEdge[]
}

export interface Project {
  id: string
  name: string
  description: string | null
  canvas: ProjectCanvas
  triggerType: TriggerType
  cronExpr: string | null
  timezone: string | null
  resource: ProjectResourceQuota
  /** 项目级失败重试：节点未单独配置 retry 时生效（M6） */
  retryPolicy: ProjectRetryPolicy
  /** 项目级失败策略（M6）：失败即停 / 继续执行无依赖分支 */
  failurePolicy: ProjectFailurePolicy
  /** 调度触发最小间隔（毫秒）：0 = 仅用调度器全局防抖（M6 触发频率限制） */
  minIntervalMs: number
  status: ProjectStatus
  /** 最近一次测试运行，用于测试通过后回填输出面板 */
  lastTestRunId: string | null
  /** 调度器推导出的下次计划运行时间（非内容字段，变化不改 updatedAt） */
  nextRunAt: string | null
  /** 最近一次按计划触发的时间（错过调度检查的判据） */
  lastRunAt: string | null
  /** 调度开关：用户点击过一次正式运行后才允许 cron 自动调度（false = 纯待命） */
  scheduleArmed: boolean
  createdAt: string
  updatedAt: string
}

export type ProjectIssueLevel = 'error' | 'warning'

export type ProjectIssueCode =
  | 'empty-canvas'
  | 'missing-workflow'
  | 'missing-project'
  | 'project-cycle'
  | 'missing-snapshot'
  | 'draft-behind'
  | 'broken-edge'
  | 'port-mismatch'
  | 'cycle'
  | 'node-untested'
  /** 校验服务本身不可用（如 IPC 异常）：不能伪装成「校验通过」 */
  | 'validation-unavailable'

export interface ProjectIssue {
  level: ProjectIssueLevel
  code: ProjectIssueCode
  message: string
  /** 定位到画布节点的提示可点击跳转；画布级问题（如空画布、成环）不带 */
  nodeKey?: string
}

/** 发布前的画布校验结果：ok 只看 error 级，warning 不阻断发布 */
export interface ProjectValidation {
  ok: boolean
  issues: ProjectIssue[]
}

/* ------------------------------------------------------------------ */
/* 调度                                                                */
/* ------------------------------------------------------------------ */

/** cron 表达式预览：可视化生成器展示「接下来 N 次触发时间」 */
export interface SchedulePreview {
  valid: boolean
  error: string | null
  times: string[]
}

/** 调度器主动提示（错过计划、被并发挡住、计划运行未能启动） */
export interface ScheduleNotice {
  projectId: string
  projectName: string
  level: 'info' | 'warn'
  message: string
  ts: string
}

/* ------------------------------------------------------------------ */
/* 运行记录与日志                                                      */
/* ------------------------------------------------------------------ */

export interface RunRecord {
  id: string
  projectId: string | null
  workflowId: string | null
  workflowName: string | null
  projectName: string | null
  trigger: TriggerType
  status: RunStatus
  startedAt: string
  endedAt: string | null
  durationMs: number | null
  peakMemoryMb: number | null
  isTest: boolean
  context: Record<string, unknown> | null
  error: RunError | null
}

/** 运行资源采样点：日志详情的内存曲线（写入端与读取端共用同一结构） */
export interface RunSample {
  ts: string
  cpu: number
  memoryMb: number
  browserCount: number
}

export interface RunError {
  message: string
  nodeKey?: string
  nodeName?: string
  stack?: string
  screenshotPath?: string
}

export interface RunNodeEvent {
  id: number
  runId: string
  nodeKey: string
  nodeName: string
  event: 'start' | 'success' | 'failed' | 'log' | 'skipped'
  status: NodeStatus
  message: string | null
  payload: unknown
  ts: string
  durationMs: number | null
}

/** 主进程 → 渲染进程的实时事件（通道 run:event） */
export interface RunEvent {
  runId: string
  projectId: string | null
  workflowId: string | null
  workflowName: string
  type: RunEventType
  nodeKey?: string
  nodeName?: string
  /** 节点级事件携带 NodeStatus，运行级事件携带 RunStatus */
  status?: NodeStatus | RunStatus
  message?: string
  durationMs?: number
  payload?: unknown
  /** run:end 专用：测试运行保留下来的浏览器会话，编辑器接管后画面停在最后一个节点 */
  browserSessionId?: string | null
  ts: string
}

/**
 * 节点过程快照（只有测试运行采集）。
 * 刻意不走 run:event：截图体积大、也不需要落库，单独走 run:shot 通道，只在内存里留存，
 * 供编辑器「运行过程」面板回看每一步的页面样子。
 */
export interface RunNodeShot {
  runId: string
  nodeKey: string
  nodeName: string
  status: 'success' | 'failed'
  dataUrl: string
  width: number
  height: number
  durationMs: number
  ts: string
}

/* ------------------------------------------------------------------ */
/* 运行实例（Dashboard 卡片）                                          */
/* ------------------------------------------------------------------ */

export interface RunInstanceMetric {
  cpu: number
  memoryMb: number
  browserCount: number
}

export interface RunInstance {
  runId: string
  projectId: string | null
  projectName: string
  workflowId: string | null
  workflowName: string
  status: RunStatus
  trigger: TriggerType
  startedAt: string
  elapsedMs: number
  currentNodeKey: string | null
  currentNodeName: string | null
  cronExpr: string | null
  quota: ProjectResourceQuota | null
  metric: RunInstanceMetric
  overQuota: boolean
  /** 已触及全局内存水位并触发告警（渲染层据此每次运行只提示一次） */
  memoryWarned: boolean
}

/* ------------------------------------------------------------------ */
/* 凭证 / 数据源                                                       */
/* ------------------------------------------------------------------ */

export interface Credential {
  id: string
  name: string
  site: string
  hasPassword: boolean
  hasStorageState: boolean
  createdAt: string
  updatedAt: string
}

export type DataSourceType = 'file' | 'api' | 'sqlite' | 'mysql'

/** file 类型配置：本地 CSV / JSON / Excel 文件 */
export interface DataSourceFileConfig {
  /** 文件绝对路径（csv / json / xlsx / xls 按扩展名识别） */
  path: string
  /** csv 分隔符；auto = 按首行探测 */
  delimiter?: ',' | ';' | '\t' | 'auto'
  /** csv 首行是否为表头 */
  header?: boolean
  /** xlsx 工作表名；空 = 第一个表 */
  sheet?: string
}

/** api 类型配置：HTTP 拉取（请求流的轻量模板） */
export interface DataSourceApiConfig {
  url: string
  method?: 'GET' | 'POST'
  headers?: Array<{ key: string; value: string }>
  /** JSONPath：从响应 JSON 提取数据集，如 $.data.items；空 = 整个响应体 */
  dataPath?: string
  timeoutMs?: number
}

/** sqlite 类型配置：只读打开外部库文件 */
export interface DataSourceSqliteConfig {
  file: string
  query: string
}

/** mysql 类型配置：密码单独走 safeStorage 密文，不落 config */
export interface DataSourceMysqlConfig {
  host: string
  port: number
  user: string
  password: string
  database: string
  query: string
}

export interface DataSource {
  id: string
  name: string
  type: DataSourceType
  config: Record<string, unknown>
  /** mysql 是否已设置密码（密码本身不回传渲染层） */
  hasPassword: boolean
  createdAt: string
  updatedAt: string
}

/* ------------------------------------------------------------------ */
/* 设置                                                                */
/* ------------------------------------------------------------------ */

export interface AppSettings {
  locale: Locale
  theme: ThemeMode
  workspaceDir: string
  downloadDir: string
  browserDir: string
  maxConcurrentRuns: number
  maxPagesPerProject: number
  /**
   * 节点并行度（文档 6.2）：同一运行内无依赖节点的并行上限。
   * 浏览器节点不受此值并行——同一次运行共享同一个页面会话，runner 会把 browser.* 串行化。
   */
  maxNodeConcurrency: number
  memoryLimitMb: number
  memoryPolicy: 'warn' | 'stop'
  headless: boolean
  defaultTimeoutMs: number
  logRetentionDays: number
  logRetentionCount: number
  /**
   * 「检查更新」的更新源地址（返回 { version, url?, notes? } 的 JSON）。
   * 留空表示没有分发渠道：设置页会提示未配置，而不是假装检查过。
   */
  updateFeedUrl: string
  /**
   * 下载单文件大小上限（MB，R7）：http.request 落盘等流式写入路径按字节数计数，
   * 超限即中止管道并删除半截文件。0 表示不限制。
   */
  maxDownloadSizeMb: number
}

/** 「检查更新」结果：主进程只做「取版本号 + 比较」，不负责下载安装 */
export interface UpdateCheckResult {
  /** 当前应用版本 */
  current: string
  /** 更新源声明的最新版本；未配置 / 请求失败时为 null */
  latest: string | null
  hasUpdate: boolean
  /** 新版本的下载页或发布页 */
  url: string | null
  notes: string | null
  /** 是否配置了更新源 */
  configured: boolean
  error: string | null
  checkedAt: string
}

export interface AppInfo {
  appVersion: string
  electronVersion: string
  chromeVersion: string
  nodeVersion: string
  platform: string
  arch: string
  workspaceDir: string
  dbPath: string
  encryptionAvailable: boolean
  playwrightVersion: string
  chromiumRevision: string | null
  chromiumInstalled: boolean
  /** 实际生效的内核来源与展示信息（与运行时同一套解析结果） */
  browserSource: BrowserSource
  browserLabel: string
  browserPath: string | null
}

/** 浏览器内核下载状态（设置页 Playwright 区块，经 browser:download:event 推送） */
export interface BrowserDownloadState {
  phase: 'idle' | 'downloading' | 'done' | 'failed'
  /** 最近解析到的百分比（0-100）；CLI 未输出进度时停在 0，UI 以阶段文案为主 */
  percent: number
  /** 当前阶段描述，如「下载 Chromium r1194」「解压安装」 */
  message: string
  error: string | null
  /** done 后指向浏览器目录内新装内核的可执行文件 */
  installedPath: string | null
}

export interface BrowserDownloadStatus extends BrowserDownloadState {
  /** playwright-core 当前期望的 revision（决定下载目标版本） */
  expectedRevision: string | null
  /** 浏览器目录里已就位的最高 revision */
  installedRevision: string | null
  /** 安装目标目录（设置里的「浏览器目录」） */
  installDir: string
}

/** 单日运行统计（本地时区，正式运行不含测试） */
export interface DailyRunStats {
  /** YYYY-MM-DD */
  date: string
  total: number
  success: number
  failed: number
}

export interface WorkspaceStats {
  projectCount: number
  workflowCount: number
  runCountToday: number
  successRateToday: number
  runningCount: number
  queuedCount: number
  /** 最近 7 天逐日运行统计（按时间升序，最后一项是今天） */
  dailyRuns: DailyRunStats[]
  /** 按运行归因的内存占用（Dashboard 卡片用） */
  totalMemoryMb: number
  /** 整个应用进程树的内存水位，与「全局内存上限」比较用的就是这个数 */
  appMemoryMb: number
  /** 整个应用进程树的 CPU 占用（百分比，0–100） */
  appCpuPercent: number
  /** 整机 CPU 占用（百分比，0–100，按两次采样间隔计算） */
  systemCpuPercent: number
  /** 整机已用内存 / 总内存（MB） */
  systemMemoryUsedMb: number
  systemMemoryTotalMb: number
}

/* ------------------------------------------------------------------ */
/* 通用返回                                                            */
/* ------------------------------------------------------------------ */

export type IpcResult<T> = { ok: true; data: T } | { ok: false; error: string; code?: string }
