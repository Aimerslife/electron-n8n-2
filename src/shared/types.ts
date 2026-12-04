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

/**
 * 项目状态只有两种持久态：未发布（draft）/ 已发布（published）。
 * 「运行中」不落库——由活跃运行实例推导（测试运行不算）。
 * 历史数据里的 tested 在 DAO 读取时折叠为 draft。
 */
export type ProjectStatus = 'draft' | 'published'

export type TriggerType = 'manual' | 'cron' | 'upstream'

export type RunStatus = 'queued' | 'running' | 'paused' | 'success' | 'failed' | 'stopped'

/**
 * 循环体「单次运行」：只跑指定循环节点的某一项（0 基索引，与编辑器预览序号一致）。
 * 只用于测试运行；正式运行不携带，所有循环照常逐项执行。
 */
export interface LoopItemSelection {
  nodeKey: string
  index: number
}

export type NodeStatus = 'pending' | 'running' | 'success' | 'failed' | 'skipped' | 'paused'

export type RunEventType = 'run:start' | 'run:end' | 'node:start' | 'node:waiting' | 'node:success' | 'node:failed' | 'log'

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
/* 工作流卡片（业务说明书）                                              */
/* ------------------------------------------------------------------ */

/**
 * 卡片上的一条抽象步骤：用户视角的业务语言（「打开审批列表」「逐单截图」），
 * 不出现节点类型、选择器、脚本代码等技术细节 —— 技术实现只存在于工作流草稿里。
 */
export interface WorkflowCardStep {
  id: string
  title: string
  detail?: string
}

/**
 * 工作流卡片：挂在工作流上的抽象规格（1:1，随工作流一起创建/删除）。
 * 卡片是用户与 AI 沟通的「业务说明书」——用户描述目标/步骤/参考文档，
 * AI 据此生成实际工作流，并把真实实现反推成抽象步骤回填（修正卡片流程）。
 */
export interface WorkflowCardSpec {
  version: 1
  /** 业务目标一句话（卡片标题来源） */
  goal: string
  /** 抽象步骤（AI 生成后回填修正） */
  steps: WorkflowCardStep[]
  /** 参考文档（用户粘贴的文本，生成时喂给模型） */
  docs: Array<{ name: string; content: string }>
  /** 最近一次 AI 生成/修正时间（与 workflow.updatedAt 比对得出「待同步」） */
  syncedAt?: string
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
  /** 弹窗处理：自动关闭浮层 + 自定义关闭选择器（页面工作流编辑器里配置） */
  popupPolicy: PopupPolicy
  /** 工作流卡片（业务说明书）：null = 没有 AI 卡片 */
  card: WorkflowCardSpec | null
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
  /** 工作流卡片（完整 spec，列表渲染卡片栏用；体量小，随列表下发） */
  card: WorkflowCardSpec | null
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

/**
 * 弹窗处理策略（工作流级）。
 *
 * 为什么不一律全自动：不同站点「关闭」的表示方式差别太大 —— 有的按钮只有
 * 一个图标、连 aria-label 都没有，有的浮层根本不提供关闭入口（只能让流程
 * 自己处理）。默认按启发式自动关（见 popup-guard），配置项用于两种情况：
 * 整项关掉，或补上这个站点专用的关闭选择器。
 *
 * 归属放在工作流上而不是项目：弹窗是该页面的事（同一个项目里不同站点各有
 * 各的浮层），而且「页面工作流编辑器里点测试运行」根本不经过项目。
 */
export interface PopupPolicy {
  /** 自动关闭升级通知 / 系统错误提示这类浮层 */
  autoDismiss: boolean
  /**
   * 额外关闭控件选择器：每轮扫描时先在页面里找这些选择器命中的可见元素并点击，
   * 之后才走启发式。适用于「class 是随机 hash、按钮无 aria」的浮层。
   */
  closeSelectors: string[]
}

export type CanvasNodeKind = 'workflow' | 'project' | 'control'

/** 画布控制节点的形态：for = 循环迭代；if = 条件分支 */
export type ControlNodeType = 'for' | 'if'

/**
 * 画布控制节点配置。
 *
 * for 的 `items` 与 if 的 `expression` 都在脚本沙盒里求值：`input` 变量 =
 * 上游画布节点的完整输出，与工作流内 flow.loop / flow.branch 的语义完全一致。
 */
export interface ProjectControlConfig {
  type: ControlNodeType
  /** 显示名（缺省按 type 给「循环节点」/「条件节点」） */
  name?: string
  /** for：迭代数组表达式，如 `input.rows` */
  items?: string
  /** for：最大迭代次数（防大数据集失控，默认 100） */
  maxIterations?: number
  /** for：某一项失败时是否继续跑剩余项 */
  continueOnError?: boolean
  /** if：条件表达式，如 `input.status === 200` */
  expression?: string
  /** for：循环体子画布（内部放工作流 / 子项目引用，对每一项串行执行一遍） */
  body?: ProjectCanvas
}

export interface ProjectCanvasNode {
  nodeKey: string
  /** 引用类型：workflow = 普通工作流；project = 嵌套子项目（M6 P1）；control = 循环 / 条件 */
  kind: CanvasNodeKind
  /** kind = workflow 时指向被引用的工作流 */
  workflowId: string | null
  /** kind = project 时指向被嵌套的项目 */
  projectId: string | null
  versionId: string | null
  /** kind = control 时的控制流配置 */
  control?: ProjectControlConfig | null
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
  /** 项目级弹窗兜底：页面工作流自己没配时按它走（缺省自动关闭） */
  popupPolicy: PopupPolicy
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
  | 'control-missing-expr'
  | 'control-empty-body'
  | 'control-nested'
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
  /** run:start 专用：测试运行标记（渲染层运行面板用它过滤「启动中」瞬态） */
  isTest?: boolean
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

/** 人工介入待办（manual.confirm 挂起时随运行实例广播给运行面板） */
export interface ManualPendingRequest {
  runId: string
  nodeKey: string
  nodeName: string
  /** 展示给处理人的提示文案（节点 prompt 配置） */
  prompt: string
  /** 确认时是否必须填写备注 */
  requireNote: boolean
  /** 挂起时刻（ISO） */
  since: string
  /** 等待上限毫秒；0 = 不限时（到点按「拒绝」出口继续） */
  timeoutMs: number
}

export interface RunInstance {
  runId: string
  projectId: string | null
  projectName: string
  workflowId: string | null
  workflowName: string
  status: RunStatus
  trigger: TriggerType
  /** 测试运行（编辑器里的沙盒执行）：运行面板不上墙，只有正式运行展示 */
  isTest: boolean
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
  /** 等待人工介入的请求（manual.confirm 挂起时非空；挂起态只存内存，应用重启随孤儿清理终止） */
  manualPending?: ManualPendingRequest[]
  /**
   * 编排（项目）运行包含的引用工作流（项目运行时非空，随实例投影下发）。
   * 单工作流运行没有这个字段——它本身就是一条工作流。
   * 「运行工作流」指标据此计数：项目在跑 = 画布上引用的每个工作流都算运行中，
   * 而不是把整个项目只当成 1 个（串行编排同一时刻只执行一个内层工作流）。
   */
  orchestrated?: Array<{ workflowId: string; workflowName: string }>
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
  /** 登录页地址：登录态过期时据此用账号密码自动重新登录 */
  loginUrl: string
  /** 是否允许自动填表登录（需同时具备账号密码与登录页） */
  autoLogin: boolean
  createdAt: string
  updatedAt: string
}

export type DataSourceType = 'file' | 'api' | 'sqlite' | 'mysql' | 'postgres' | 'webdav'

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
  /** 认证方式：none = 不带认证；bearer = Authorization: Bearer <token>；basic = Basic user:password */
  auth?: 'none' | 'bearer' | 'basic'
  /** basic 认证用户名（bearer 不需要） */
  user?: string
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

/** postgres 类型配置：结构与 mysql 同构，密码同样走 secret 通道 */
export interface DataSourcePostgresConfig {
  host: string
  port: number
  user: string
  password: string
  database: string
  query: string
}

/** webdav 类型配置：HTTP GET 拉取远端文件（csv/tsv/txt/json/xlsx/xls）；密码走 secret 通道 */
export interface DataSourceWebdavConfig {
  /** 文件完整 URL（如 https://dav.example.com/dav/reports/orders.csv） */
  url: string
  /** 用户名；匿名访问留空 */
  user: string
  timeoutMs?: number
}

export interface DataSource {
  id: string
  name: string
  type: DataSourceType
  config: Record<string, unknown>
  /** mysql 是否已设置密码（密码本身不回传渲染层） */
  hasPassword: boolean
  /** 最近一次连接测试结果（卡片健康徽标）；null/undefined = 从未测过 */
  lastTestAt?: string | null
  lastTestOk?: boolean | null
  lastTestMessage?: string | null
  lastTestLatencyMs?: number | null
  createdAt: string
  updatedAt: string
}

/* ------------------------------------------------------------------ */
/* 数据看板（M8）                                                       */
/* ------------------------------------------------------------------ */

/** 卡片类型：数据卡（kpi/chart/table）+ 叙事卡（text/image/progress/kpiGrid/iframe） */
export type WidgetType = 'kpi' | 'chart' | 'table' | 'text' | 'image' | 'progress' | 'kpiGrid' | 'iframe'

/** 图表形态（ECharts 系列映射） */
export type ChartKind =
  | 'line'
  | 'bar'
  | 'pie'
  | 'area'
  | 'scatter'
  | 'funnel'
  | 'gauge'
  | 'radar'
  | 'heatmap'
  | 'waterfall'
  | 'treemap'
  | 'combo'

/** 图表调色板预设（theme = 应用主题色系） */
export type ChartPalette = 'theme' | 'tableau10' | 'tableau20' | 'monochrome' | 'warm' | 'cool'

/** 卡片取数：kind=datasource 走数据连接器；inline 直接贴静态行集 */
export interface WidgetQuery {
  kind: 'datasource' | 'inline'
  /** kind=datasource：数据源 id */
  dataSourceId?: string
  /** 数据源读取上限（0 = 不限），复用 readPayload 的 maxRows 语义 */
  maxRows?: number
  /** JSONPath：从 API/JSON 结果里提取行数组（如 $.data.list） */
  dataPath?: string
  /** kind=inline：静态行集 */
  rows?: Array<Record<string, unknown>>
}

/** 卡片数据绑定：哪个字段当维度、哪个当指标 */
export interface WidgetBind {
  /** 维度字段（X 轴 / 分组 / 饼图名称） */
  category?: string
  /** 指标字段（Y 轴 / 值 / 饼图数值）；chart 可多个 = 多系列 */
  value?: string[]
  /** 按维度列拆分系列（Tableau Color 语义）：该列的每个值生成一条系列线 */
  seriesBy?: string
  /** 聚合方式：行集按 category 分组后对 value 应用（none = 不聚合直取） */
  agg?: 'sum' | 'avg' | 'max' | 'min' | 'count' | 'none'
  /** 维度取前 N 项（按指标降序），0 = 不截断 */
  topN?: number
  /** 行过滤：简单包含匹配（key 子串 value）；多条件 AND */
  filters?: Array<{ key: string; value: string }>
}

/** 卡片样式 */
export interface WidgetStyle {
  /** KPI：单位后缀；chart：Y 轴名 */
  unit?: string
  /** 数值小数位 */
  decimals?: number
  /** 千分位分隔（KPI/表格/图表轴；缺省 true） */
  thousands?: boolean
  /** 百分比语义：值按 0~1 小数解释，显示为 ×100 + % 后缀 */
  percent?: boolean
  /** 日期列显示格式（dayjs token，如 YYYY-MM-DD；空 = 原样显示） */
  dateFormat?: string
  /** 折线是否平滑 */
  smooth?: boolean
  /** 柱状是否堆叠 */
  stack?: boolean
  /** 饼图半径占比（环形图用，0 = 实心） */
  donut?: number
  /** KPI 阈值：占比超 warn 显示黄、超 danger 显示红 */
  threshold?: { warn?: number; danger?: number }
  /** 图表调色板预设（缺省 theme = 应用主题色系） */
  palette?: ChartPalette
  /** 按系列覆盖颜色（下标对应系列/扇区顺序）；未指定的位置回退调色板 */
  seriesColors?: string[]
  /** 直角坐标图（线/柱/面积/散点/组合）底部缩放滑块（dataZoom），大维度量时使用 */
  dataZoom?: boolean
}

/**
 * 卡片外观（仿 Tableau 格式窗格）：全部可选 ——
 * 解析链 widget.appearance → 板级 defaults.appearance → 主题默认，
 * 颜色缺省走主题 CSS 变量，暗色主题自动适配；旧看板无此字段照常渲染。
 */
export interface WidgetAppearance {
  /* —— 背景 —— */
  /** theme = 跟随主题面板色；transparent = 全透明（露板底） */
  bgMode?: 'theme' | 'solid' | 'gradient' | 'transparent'
  bgColor?: string
  /** 渐变两端色（bgMode=gradient） */
  bgGradient?: [string, string]
  /* —— 边框 —— */
  borderWidth?: number
  borderColor?: string
  borderStyle?: 'solid' | 'dashed' | 'dotted'
  /* —— 圆角 / 内距 / 阴影 —— */
  radius?: number
  padding?: number
  shadow?: 'none' | 'sm' | 'md' | 'lg'
  /* —— 标题区 —— */
  titleShow?: boolean
  titleAlign?: 'left' | 'center' | 'right'
  titleSize?: number
  titleColor?: string
  titleWeight?: 'normal' | 'medium' | 'semibold' | 'bold'
  /** 副标题（弱化色，显示在标题下） */
  subtitle?: string
  /** 标题下分隔线 */
  titleDivider?: boolean
}

export interface BoardWidget {
  id: string
  type: WidgetType
  /** type=chart 时的图表形态（折线/柱状/饼图） */
  chartKind?: ChartKind
  title: string
  /** 12 列网格坐标（grid-layout-plus {x,y,w,h}，单位=列/行） */
  grid: { x: number; y: number; w: number; h: number }
  query: WidgetQuery
  bind: WidgetBind
  style: WidgetStyle
  /** 卡片外观（背景/边框/标题区…），缺省回落板级 defaults 再回落主题 */
  appearance?: WidgetAppearance | null
  /** 深度定制逃生门：整段 ECharts option 覆盖（模板变量 {{data}} {{bind}} 注入） */
  optionOverride?: Record<string, unknown> | null
  /* —— 非数据卡专用字段 —— */
  /** type=text：Markdown/纯文本内容 */
  text?: string
  /** type=image：图片地址（URL 或 data:） */
  src?: string
  /** type=image：适配方式 */
  imageFit?: 'contain' | 'cover' | 'fill'
  /** type=progress：目标值（默认 100） */
  target?: number
  /** type=kpiGrid：一卡多指标（复用 value 字段名 + 独立单位） */
  items?: Array<{ label: string; field?: string; unit?: string }>
  /** type=iframe：嵌入网页地址 */
  url?: string
}

/** 看板完整配置：渲染器与配置器的唯一契约 */
export interface DashboardLayout {
  widgets: BoardWidget[]
  /** 板级默认：卡片外观/调色板/板底色（Tableau「工作簿格式」分层） */
  defaults?: {
    appearance?: WidgetAppearance
    palette?: ChartPalette
    background?: string
  }
}

export interface Dashboard {
  id: string
  name: string
  layout: DashboardLayout
  /** 自动刷新秒数（0 = 不刷新） */
  refreshSec: number
  createdAt: string
  updatedAt: string
}

/** 看板取数请求：主进程统一入口，带行数上限 */
export interface BoardQueryRequest {
  widgetId: string
  query: WidgetQuery
  bind: WidgetBind
}

/* ------------------------------------------------------------------ */
/* AI 数据分析报告（M9）                                                */
/* ------------------------------------------------------------------ */

/** 报告数据段：一段 = 一次看板同款取数（复用 query/bind 契约，AI 只看聚合后的小表） */
export interface ReportSection {
  /** 段落标题（如「月度营收趋势」「渠道占比」） */
  title: string
  /** 取数定义：datasource 或 inline，与看板卡片同构 */
  query: WidgetQuery
  /** 绑定与聚合：与看板卡片同构 */
  bind: WidgetBind
}

/** 报告定义（用户配置态）：数据段 + AI 叙述 + 推送渠道 + 调度节奏 */
export interface ReportDefinition {
  id: string
  name: string
  /** 数据段列表（≤10 段） */
  sections: ReportSection[]
  /** 叙述深度：insight = L1 单次结构化洞察；template = L0 固定句式（无 AI） */
  narration: 'insight' | 'template'
  /** 叙述要求附加语（业务口径说明，拼进 system prompt） */
  promptHint?: string
  /** 推送渠道：webhook（飞书群机器人）与 email 至少配一个 */
  channels: {
    /** 飞书群机器人 webhook 完整地址；空 = 不推飞书 */
    webhookUrl?: string
    /** 邮件收件人（逗号分隔）；空 = 不推邮件（P0 仅落 push 记录标记 unsupported） */
    email?: string
  }
  /** 调度：cronExpr 空 = 不排期（仅手动生成）；armed = 点亮 */
  cronExpr?: string
  scheduleArmed?: boolean
  createdAt: string
  updatedAt: string
}

/** 报告运行实例（每次生成/推送的留档） */
export interface ReportRun {
  id: string
  reportId: string
  reportName: string
  /** 触发方式 */
  trigger: 'manual' | 'cron'
  startedAt: string
  status: 'success' | 'failed'
  /** narration 实际生效级别：insight（AI 成功）/ template（模板或 AI 失败降级） */
  narrationLevel: 'insight' | 'template'
  /** L1 结构化叙述（narrationLevel=insight 时存在） */
  insight?: {
    headline: string
    highlights: string[]
    anomalies: string[]
    suggestions: string[]
  }
  /** 各段聚合结果（与 sections 一一对应；推送正文由此渲染） */
  sections: Array<{
    title: string
    columns: string[]
    rows: Array<Record<string, unknown>>
    /** 本段模板叙述（两级别都生成，AI 失败时唯一叙述来源） */
    summary: string
  }>
  /** 最终推送正文（Markdown） */
  markdown: string
  /** 数据指纹（各段行集 hash）；同周期判重 */
  dataHash: string
  /** 推送结果明细 */
  pushes: Array<{ channel: 'webhook' | 'email'; ok: boolean; message: string; at: string }>
  error?: string
}

/* ------------------------------------------------------------------ */
/* 设置                                                                */
/* ------------------------------------------------------------------ */

/**
 * AI 辅助（P2「AI 辅助选择器修复」）：OpenAI 兼容 chat/completions 端点。
 * 密钥绝不明文落盘——electron-store 里只存 safeStorage 加密后的 `apiKeyEnc`；
 * 明文仅存在于设置保存的那一次 IPC 传输中。
 */
export interface AiSettings {
  /** 形如 `https://api.openai.com/v1`（不带 /chat/completions 后缀，主进程负责拼接） */
  baseUrl: string
  /** 当前生效的模型（chat/completions 的 model 参数） */
  model: string
  /** 可选模型清单：设置页 chips 一键切换（点选即保存生效）；不含当前 model 也无妨 */
  models?: string[]
  /** safeStorage 加密的 base64 密文；渲染层只读它判断「已配置」，永远拿不到明文 */
  apiKeyEnc: string
  /** 按模型绑定的专属密钥（模型名 → safeStorage 密文）：不同模型各有密钥，切换互不影响；未配置专属时回落 apiKeyEnc */
  apiKeyEncByModel?: Record<string, string>
}

/**
 * MCP 服务器设置：把工作流以 MCP 工具的形式暴露给外部 AI 客户端
 * （Claude Desktop / Cursor 等）。仅监听 127.0.0.1，访问令牌做最简鉴权。
 */
export interface McpSettings {
  enabled: boolean
  /** 本机回环端口（服务只绑 127.0.0.1） */
  port: number
  /** Bearer 访问令牌；空串 = 下次启用时自动生成 */
  token: string
}

/** MCP 服务器实时状态（设置页状态徽标 + 连接指引，经 app:info 下发） */
export interface McpStatus {
  enabled: boolean
  running: boolean
  /** 当前监听端口（未启用时回设置值） */
  port: number
  /** 就绪端点地址；未启用/未启动时为 null */
  url: string | null
  /** 启动失败原因（端口被占用等） */
  error: string | null
  /** stdio 桥脚本绝对路径（stdio-only 客户端的连接指引用） */
  bridgePath: string
}

/**
 * 数据分析 Agent 的数据源权限（设置页配置）。
 *
 * 默认拒绝：allowAll=false 且 dataSourceIds 为空时，Agent 一个数据源也读不到。
 * Agent 实际可访问的数据源 = 设置授权 ∩ 用户在本轮会话里显式引用 —— 两道闸门都过才算。
 */
export interface DataAgentSettings {
  /** 允许 Agent 访问全部数据源（关闭时只认 dataSourceIds 白名单） */
  allowAll: boolean
  /** 白名单：允许 Agent 访问的数据源 id 清单 */
  dataSourceIds: string[]
}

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
  /**
   * 节点间隔（ms）：相邻执行批次之间的缓冲时间，0 = 不间隔（默认）。
   * 给项目画布运行留出「中间加载」节奏——批次之间稍作停顿，削平内存与 CPU 峰值。
   */
  nodeIntervalMs: number
  /** 循环轮次间隔（ms）：循环体相邻两轮之间的缓冲时间，0 = 不间隔（默认） */
  loopIntervalMs: number
  /**
   * 运行结束桌面提醒：主窗口收起（最小化/隐藏）时，运行结束在桌面右下角
   * 弹自绘通知条，点击聚焦主窗口。用户正看着界面时不弹。
   */
  runNotify: boolean
  /**
   * 专家模式（默认关 = 简单模式）：关闭时界面隐藏技术性参数与高级概念
   * （节点并行度/运行节奏等资源参数），功能本身不受影响。面向非专业用户的默认形态。
   */
  expertMode: boolean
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
  /** AI 服务配置（P2）：未配置时选择器修复只走规则式 */
  ai: AiSettings
  /** MCP 服务器（把工作流暴露为外部 AI 客户端可调用的工具） */
  mcp: McpSettings
  /** 数据分析 Agent 的数据源访问权限（默认拒绝，见 DataAgentSettings） */
  dataAgent: DataAgentSettings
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

/** 自动更新（electron-updater + GitHub Releases）的状态机节点 */
export type AppUpdateStatus =
  | 'idle' // 尚未检查
  | 'checking' // 正在检查
  | 'available' // 有新版本，等待用户下载
  | 'none' // 已是最新
  | 'downloading' // 下载中（progress 有值）
  | 'downloaded' // 下载完成，等待重启安装
  | 'error' // 检查或下载失败（error 有值）

/** 下载进度（体积统一 MB，速度保留 B/s 供展示层格式化） */
export interface AppUpdateProgress {
  percent: number
  transferredMb: number
  totalMb: number
  bytesPerSecond: number
}

/** 自动更新全量状态快照：EVENT_CH.appUpdate 推送与 app:updateStatus 的响应同构 */
export interface AppUpdateState {
  status: AppUpdateStatus
  /** 新版本号；available / downloaded 时有值 */
  version: string | null
  currentVersion: string
  /** 更新说明（releaseNotes 去标签截断后的纯文本） */
  notes: string | null
  /** 发布日期（ISO） */
  date: string | null
  progress: AppUpdateProgress | null
  error: string | null
  /** 打包环境才有内置的 app-update.yml；开发环境恒 false，入口显示不可用 */
  supported: boolean
  /** 最近一次检查时间（ISO）；null = 从未检查 */
  checkedAt: string | null
}

/** 沙箱内置库条目：globalName 即脚本里可直接使用的全局对象名 */
export interface SandboxLibInfo {
  name: string
  version: string
  globalName: string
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
  /** 脚本沙箱内置的纯计算工具库（设置页「脚本环境」展示，与 sandbox.ts 注入同一来源） */
  sandboxLibs: SandboxLibInfo[]
  chromiumRevision: string | null
  chromiumInstalled: boolean
  /** 实际生效的内核来源与展示信息（与运行时同一套解析结果） */
  browserSource: BrowserSource
  browserLabel: string
  browserPath: string | null
  /** MCP 服务器实时状态（设置页 MCP 区块） */
  mcp: McpStatus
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
