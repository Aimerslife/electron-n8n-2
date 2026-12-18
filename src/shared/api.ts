/**
 * ApiMap —— IPC 的类型契约唯一定义源。
 * preload 依据它生成 `window.api.*` 的类型化签名，渲染层 100% 获得类型推导。
 */
import type { ChannelName, EventChannelName } from './channels'
import type {
  AiSettings,
  AppInfo,
  AppSettings,
  AppUpdateState,
  BrowserDownloadState,
  BrowserDownloadStatus,
  Credential,
  DataSource,
  DataSourceReference,
  DataSourceType,
  FeishuAppSettings,
  McpSettings,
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
  WorkflowCardSpec,
  WorkflowCardStep,
  WorkflowGraph,
  WorkflowSummary,
  WorkflowType,
  WorkflowVersion,
  WorkspaceStats,
  HttpCacheRecord,
  LoopItemSelection,
  BoardQueryRequest,
  ChartKind,
  Dashboard,
  DashboardLayout,
  PreprocessStep,
  ReportDoc,
  ReportDocRun,
  ReportDocSummary
} from './types'
import type { BoardResultSet } from './board-data'
import type {
  BrowserInputKeyboard,
  BrowserInputMouse,
  DomElementInfo,
  PickedElement,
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

/**
 * 独立浏览器窗口的会话状态：主窗口把「当前该显示什么」推给独立窗口。
 * runId 非空 = 投屏中的测试运行（只读画面）；否则跟随预览会话（可交互 + 拾取）。
 */
export interface BrowserWindowSync {
  sessionId: string | null
  runId: string | null
}

/** 独立窗口回传主窗口的画布动作：action = 拾取生成节点；locate = 非拾取点击反查节点 */
export type BrowserPickRelay =
  | { type: 'action'; kind: string; element: PickedElement }
  | { type: 'locate'; x: number; y: number }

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
  /** 工作流卡片（业务说明书）：随工作流一起创建（AI 卡片场景） */
  card?: WorkflowCardSpec | null
}

export interface UpdateWorkflowPayload {
  id: string
  name?: string
  /** 类型：AI 卡片按生成结果重定类型时随草稿图一起替换（type 与图必须自洽） */
  type?: WorkflowType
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
  /** 工作流卡片（业务说明书）：整块覆盖式保存（AI 生成后回填修正步骤） */
  card?: WorkflowCardSpec | null
  archived?: boolean
}

/* ------------------------------------------------------------------ */
/* AI 工作流助手（自然语言 → 工作流图）                                  */
/* ------------------------------------------------------------------ */

/** 随用户轮次发送的附件：图片走 dataUrl（vision 多模态），文本文件直接带内容 */
export interface AiChatAttachment {
  name: string
  kind: 'image' | 'text'
  /** 图片：data URL（data:image/…;base64,…）。持久化时会被剥掉（localStorage 扛不住 base64） */
  dataUrl?: string
  /** 文本文件内容（≤200KB，持久化时截断） */
  text?: string
}

/** 一轮对话：渲染层持有全文（assistant 侧存原始 JSON，模型才能在多轮间延续上下文） */
export interface AiWorkflowTurn {
  role: 'user' | 'assistant'
  content: string
  /** 用户轮可带附件；历史上只有最近一条 user 带真实附件（更早轮次图片降级为占位文本） */
  attachments?: AiChatAttachment[]
}

export interface AiGenerateWorkflowPayload {
  /**
   * 渲染层生成的调用标识：主进程按它广播流式思考增量（EVENT_CH.aiChatDelta），
   * 停止按钮也按它中止（CH.ai.stop）。缺省 = 完全静默（旧调用方兼容）。
   */
  requestId?: string
  /** 聊天页临时选择的模型；缺省 = 跟随设置页默认（候选序列仍以设置清单兜底） */
  model?: string
  /**
   * 聊天页当前关联（选中）的项目：项目知识块把它置顶完整展开，并在头部显式告知
   * 模型「默认围绕该项目回答与编排」；其余项目仅列名。缺省 = 全部项目平铺。
   */
  projectId?: string
  /** 完整对话历史；最后一条必须是 user（本轮指令） */
  history: AiWorkflowTurn[]
  /**
   * 当前图（编辑器内打开时带上）：P1「修改现有画布」模式。
   * nodes 带 config —— 模型必须看到现有配置才能保留它们做增量修改；
   * 服务端在渲染上下文时对超长字段值（如整段代码）做截断。
   */
  currentGraph?: {
    nodes: Array<{ id: string; type: string; name: string; config?: Record<string, unknown> }>
    edges: Array<{ source: string; target: string; sourceHandle?: string; targetHandle?: string }>
  }
  /**
   * 滚动摘要（P1-1）：超出 buildHistory 保留窗口（29 轮）的早期对话由渲染层低频压缩而成，
   * 主进程把它插在 system 之后、history 之前，让长会话仍保留早期目标与已确认决策。
   * 缺省 = 无摘要（短会话/摘要尚未就绪）。
   */
  digest?: string
}

/** 聊天滚动摘要生成：把「被历史窗口裁掉的旧轮次」增量压缩成一段要点文本 */
export interface AiSummarizeHistoryPayload {
  /** 本次新增的溢出轮次（最早在前；主进程按 user/assistant 文本拼接） */
  turns: AiWorkflowTurn[]
  /** 上一份摘要（增量压缩的基数；缺省 = 首次摘要） */
  previousDigest?: string
  /** 指定模型；缺省用设置默认 */
  model?: string
}

/** 聊天输入框「增强提示词」：把简短想法扩写成完整的工作流描述 */
export interface AiEnhancePayload {
  /** 用户当前的输入文本 */
  text: string
  /** 指定模型（跟随聊天页的模型选择）；缺省用设置默认 */
  model?: string
}

/** 编辑器内问答：围绕当前画布与（可选）选中节点的自由提问，返回纯文本回答 */
export interface AiAskContextPayload {
  /** 用户问题；与画布无关的通用问题也允许 */
  question: string
  workflowName: string
  /** 当前工作流 id（可选）：主进程据此反查所属项目，知识块聚焦展开 */
  workflowId?: string
  graph: {
    nodes: Array<{ id: string; type: string; name: string; config: Record<string, unknown> }>
    edges: Array<{ source: string; target: string }>
  }
  /** 当前选中的节点（问答焦点；可为空） */
  selectedNode?: { id: string; type: string; name: string; config: Record<string, unknown> } | null
  /** 指定模型；缺省用设置默认 */
  model?: string
}

/** 失败诊断：主进程找该工作流最近一次失败/停止的运行，结合当前图给出原因分析与修复建议 */
export interface AiDiagnosePayload {
  workflowId: string
  /** 指定要诊断的那次运行（聊天页试运行）；缺省取该工作流最近一次失败 */
  runId?: string
  /** 指定模型（跟随聊天页的模型选择）；缺省用设置默认 */
  model?: string
}

/**
 * 失败自愈：主进程读该工作流最近一次失败运行 + 当前草稿，让 AI 产出修复后的完整
 * 工作流 JSON（normalize 校验通过后返回）。渲染层负责 diff 预览与一键应用。
 */
export interface AiRepairPayload {
  workflowId: string
  /** 指定要修复的那次运行（聊天页试运行）；缺省取该工作流最近一次失败 */
  runId?: string
  /** 指定模型（跟随聊天页的模型选择）；缺省用设置默认 */
  model?: string
}

/**
 * AI 编排项目画布：关联项目模式下，AI 以「修改后的完整画布」应答用户指令。
 * 主进程负责校验与归一化（引用存在性 / 端口匹配 / 无环），渲染层 diff 预览 + 一键应用。
 */
export interface AiModifyCanvasPayload {
  /** 目标项目 id（画布与引用清单都由主进程自查，渲染层只传指令） */
  projectId: string
  /** 用户本轮指令 */
  instruction: string
  /** 指定模型（跟随聊天页的模型选择）；缺省用设置默认 */
  model?: string
}

/** AI 编排结果：summary 直接展示；canvas 已归一化，可原样 project.saveCanvas */
export interface AiCanvasModifyResult {
  /** 给用户看的人话说明（模型生成，聊天流直接渲染） */
  summary: string
  canvas: ProjectCanvas
}

/** 设置页「测试连接」：三项都可选——传输入框当前值（未保存也能测），缺省回落已存设置 */
export interface AiTestConnectionPayload {
  baseUrl?: string
  model?: string
  /** 明文仅存在于这一次传输（与 setting:update 的 apiKey 同语义），主进程即用即弃不落盘 */
  apiKey?: string
}

/** 测试连接结果：ok=false 时 error 是可直接展示的可读原因 */
export interface AiTestResult {
  ok: boolean
  /** 服务端回显的真实模型名（OpenAI 兼容响应顶层 model 字段） */
  model?: string
  latencyMs?: number
  error?: string
}

/** AI 聊天会话元数据（历史任务列表项；不含正文 turns） */
export interface ChatSessionMeta {
  id: string
  title: string
  createdAt: number
  updatedAt: number
}

/** 单个会话完整内容：turns 由渲染层 JSON 序列化，主进程不感知结构 */
export interface ChatSessionFull extends ChatSessionMeta {
  turnsJson: string
}

/** 整会话 upsert 载荷 */
export interface ChatSessionSavePayload {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  /** JSON.stringify(AiWorkflowTurn[])，渲染层已完成附件剥离与轮数截断 */
  turnsJson: string
}

/**
 * 生成结果：主进程已把模型输出规范化成合法图 ——
 * 节点经 createNodeFromSpec 补全端口与默认配置、连线经端口兼容与环校验，
 * 渲染层拿到即可直接 workflow.saveGraph，无需再校验。
 */
export interface AiWorkflowResult {
  name: string
  type: WorkflowType
  /** 给用户看的人话说明（模型生成，面板直接渲染） */
  summary: string
  graph: WorkflowGraph
  /**
   * AI 修正后的抽象步骤（用户视角业务语言，不含技术细节）：
   * 生成工作流的同时回填工作流卡片 —— 一次调用完成「生成 + 修正卡片流程」。
   * 模型缺省时由主进程从节点名兜底生成，因此渲染层可当必有字段用（运行时判空更稳）。
   */
  steps?: WorkflowCardStep[]
  /**
   * 直答形态：用户消息是纯提问/闲聊、无需生成或修改流程时，模型只回这段文本
   * （主进程已 trim 并截断至 8000 字符）。存在时渲染层只显示该文本并忽略工作流字段
   * （name/type/summary/graph 为占位最小值），历史序列化同样只保留该文本。
   */
  reply?: string
}

/** 单次对话生成的用量统计：本次回复所有模型调用（含校验重试轮）的累计 */
export interface AiChatUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  /** 前缀缓存命中 tokens（服务端 prompt_tokens_details.cached_tokens，不支持时缺省） */
  cachedTokens?: number
  /** 从收到请求到产出最终结果的墙钟耗时（毫秒） */
  elapsedMs: number
}

/** 对话生成通道的返回：工作流结果 + 本轮用量统计 */
export interface AiChatReply {
  result: AiWorkflowResult
  usage?: AiChatUsage
}

/* ------------------------------------------------------------------ */
/* 数据分析 Agent（只读）                                              */
/* ------------------------------------------------------------------ */

/**
 * 数据分析 Agent 的请求：用户在本轮显式引用的数据源 id。
 * Agent 可访问范围 = 设置页授权（dataAgent.allowAll / dataSourceIds）∩ 本字段 —— 两道闸门都过才算。
 */
export interface AiDataAgentPayload {
  /** 流式增量广播与停止按钮的归属标识；缺省 = 不广播不响应停止 */
  requestId?: string
  /** 聊天页临时选择的模型；缺省跟随设置默认 */
  model?: string
  /** 对话历史；最后一条必须是 user */
  history: AiWorkflowTurn[]
  /** 用户本轮引用的数据源 id（空数组 = 没有引用任何数据，Agent 只能做通用回答） */
  dataSourceIds: string[]
}

/**
 * Agent 产出的可视化产物：表格或图表。
 * 数据来自工具执行的聚合/采样结果（主进程算好再下发），不是模型手写的数字。
 */
export interface DataAgentArtifact {
  id: string
  kind: 'table' | 'chart'
  title: string
  columns: string[]
  rows: Record<string, unknown>[]
  /** 参与计算的总行数（聚合前），让用户知道结果覆盖了多少数据 */
  total: number
  /** kind='chart' 时的图表形态与字段绑定 */
  chart?: { chartKind: ChartKind; category?: string; values: string[] }
}

/** 数据分析 Agent 的返回：markdown 回答 + 产物 + 工具轨迹 + 用量 */
export interface AiDataAgentReply {
  /** markdown 正文（模型基于工具结果写的分析结论） */
  reply: string
  artifacts: DataAgentArtifact[]
  /** 本轮工具调用轨迹（主进程已执行完，渲染层展示来源依据） */
  toolCalls: AiToolStep[]
  usage?: AiChatUsage
}

/**
 * 钉住输出引用（方案 A「节点钉住输出」）：渲染层只传「哪个节点的输出钉在哪个运行」，
 * 真实数据留在 run_record.context_json 里，由主进程在开跑前解析 ——
 * 大对象不跨 IPC 往返，且引用与数据源天然同源（删除运行后引用自然失效）。
 */
export interface RunPinRef {
  /** 被钉住的画布节点 key（顶层节点；循环体内复合键不支持钉住） */
  nodeKey: string
  /** 数据来源运行 ID */
  runId: string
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
  /**
   * 循环体「单次运行」：只跑指定循环节点的某一项。
   * 仅测试运行生效，越界索引会自动夹到首项/末项。
   */
  loopItem?: LoopItemSelection
  headless?: boolean
  /**
   * 钉住的节点输出（仅项目测试运行生效）：钉住节点跳过真实执行，
   * 直接以历史运行输出喂下游；只服务钉住节点的上游链自动剪掉。
   * 正式运行一律忽略 —— 钉住数据是旧的，不该污染生产链路。
   */
  pins?: RunPinRef[]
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
  /** 本次快照来自哪个文档：空 = 主文档 */
  framePath: string[]
  /** 该文档的地址（iframe 内快照时是 iframe 的 url） */
  url: string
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

/** 数据源预览：列名 + 前N行（view 类型额外带 join 步骤诊断） */
export interface DataSourcePreviewResult {
  columns: string[]
  rows: Array<Record<string, unknown>>
  total: number
  truncated: boolean
  /** view 类型步骤链的 join 诊断（无 join 缺省） */
  joinDiags?: import('./types').JoinDiag[]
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
  /** 自动更新：状态快照查询 / 触发检查 / 开始下载（幂等）/ 退出并安装 */
  'app:updateStatus': { req: void; res: AppUpdateState }
  'app:updateCheck': { req: void; res: AppUpdateState }
  'app:updateDownload': { req: void; res: AppUpdateState }
  'app:updateInstall': { req: void; res: boolean }
  'app:openExternal': { req: { url: string }; res: void }
  'app:pickDirectory': { req: { title?: string; defaultPath?: string } | void; res: string | null }
  'app:pickFile': {
    req: { title?: string; defaultPath?: string; filters?: Array<{ name: string; extensions: string[] }> } | void
    res: string | null
  }
  'app:revealPath': { req: { path: string }; res: void }
  'app:quit': { req: void; res: void }
  'app:openChatWindow': { req: void; res: { open: boolean } }
  'app:closeChatWindow': { req: void; res: void }
  'app:chatWindowState': { req: void; res: { open: boolean } }
  'app:revealMainWindow': { req: { route: string }; res: void }
  'app:openBrowserWindow': { req: BrowserWindowSync; res: void }
  'app:syncBrowserWindow': { req: BrowserWindowSync; res: void }
  'app:browserWindowState': { req: void; res: { open: boolean; sync: BrowserWindowSync } }
  'app:relayBrowserPick': { req: BrowserPickRelay; res: void }
  'app:closeConfirmResult': { req: { confirm: boolean }; res: void }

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
    req: Partial<Omit<AppSettings, 'ai' | 'mcp' | 'feishuApp'>> & {
      ai?: Partial<AiSettings> & { apiKey?: string }
      /** mcp 段放宽：字段可选，主进程折叠回填现值；token 传空串 = 重新生成 */
      mcp?: Partial<McpSettings>
      /** 飞书应用机器人：appSecret 明文仅存在于传输，主进程加密后写 appSecretEnc */
      feishuApp?: Partial<FeishuAppSettings> & { appSecret?: string }
    }
    res: AppSettings
  }
  'setting:reset': { req: void; res: AppSettings }
  'setting:export': { req: void; res: string | null }
  'setting:import': { req: void; res: AppSettings | null }

  // --- feishu（应用机器人：按 open_id 直发私聊卡片）---
  'feishu:test': {
    req: { openId?: string }
    res: { ok: boolean; message: string; latencyMs: number }
  }

  // --- env（全局变量：safeStorage 加密落盘，明文只出现在保存的那一次请求里）---
  'env:list': { req: void; res: { keys: string[] } }

  // --- mcp（MCP 服务器：把工作流暴露为外部 AI 客户端可调用的工具）---
  'mcp:exportConfig': { req: void; res: { saved: boolean; path: string | null } }
  'env:set': { req: { key: string; value: string }; res: { keys: string[] } }
  'env:rename': { req: { key: string; newKey: string }; res: { keys: string[] } }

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

  // --- ai（工作流 AI 助手）---
  'ai:generateWorkflow': { req: AiGenerateWorkflowPayload; res: AiChatReply }
  /** 中止进行中的聊天生成；stopped=false 表示该调用已结束（正常完成或从未存在） */
  'ai:stop': { req: { requestId: string }; res: { stopped: boolean } }
  /** 聊天输入框「增强提示词」：扩写简短想法为完整工作流描述，返回纯文本 */
  'ai:enhancePrompt': { req: AiEnhancePayload; res: string }
  'ai:askContext': { req: AiAskContextPayload; res: string }
  /** 聊天滚动摘要：把被历史窗口裁掉的旧轮次压缩成要点文本（渲染层低频调用，失败静默） */
  'ai:summarizeHistory': { req: AiSummarizeHistoryPayload; res: string }
  'ai:diagnoseRun': { req: AiDiagnosePayload; res: string }
  /** 失败自愈：AI 产出修复后的完整草稿（normalize 已过），渲染层 diff 预览 + 一键应用 */
  'ai:repairWorkflow': { req: AiRepairPayload; res: AiWorkflowResult }
  /** AI 编排项目画布：AI 产出修改后的完整画布（校验已过），渲染层 diff 预览 + 一键应用 */
  'ai:modifyCanvas': { req: AiModifyCanvasPayload; res: AiCanvasModifyResult }
  /** 设置页「测试连接」：最小请求验证 baseUrl+key+model，成功回显服务端真实模型名 */
  'ai:testConnection': { req: AiTestConnectionPayload; res: AiTestResult }
  /** 数据分析 Agent：围绕用户引用的数据源做只读分析（工具循环 + 聚合/采样小结果） */
  'ai:dataAgent': { req: AiDataAgentPayload; res: AiDataAgentReply }
  /** 中止进行中的数据分析 Agent 调用；stopped=false 表示该调用已结束或从未存在 */
  'ai:stopDataAgent': { req: { requestId: string }; res: { stopped: boolean } }
  /** 会话列表（最近更新倒序，瘦列不含正文） */
  'ai:chatSessionList': { req: void; res: ChatSessionMeta[] }
  /** 单个会话完整内容；不存在返回 null */
  'ai:chatSessionGet': { req: { id: string }; res: ChatSessionFull | null }
  /** 整会话 upsert（渲染层是唯一事实源，落库即全量覆盖） */
  'ai:chatSessionSave': { req: ChatSessionSavePayload; res: { saved: boolean } }
  'ai:chatSessionRemove': { req: { id: string }; res: { removed: boolean } }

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
  /** 启用/停用自动调度（点亮/熄灭 cron 开关） */
  'project:armSchedule': { req: { id: string; armed: boolean }; res: Project }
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
  /** droppedPins：开跑前失效被丢弃的钉住引用（来源运行已删 / 节点已移除），渲染层据此提示 */
  'run:start': {
    req: StartRunPayload
    res: { runId: string; droppedPins?: Array<{ nodeKey: string; reason: string }> }
  }
  /** ok=false 表示主进程里没有这条运行（已结束的残留卡片），reason 供 UI 提示 */
  'run:stop': { req: { runId: string }; res: { ok: boolean; reason?: string } }
  'run:pause': { req: { runId: string }; res: { ok: boolean; reason?: string } }
  'run:resume': { req: { runId: string }; res: { ok: boolean; reason?: string } }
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
  /** 连接向导草稿预览：主源 + 步骤链未落库，实时展开看效果（含 join 诊断） */
  'datasource:draftPreview': {
    req: { baseSourceId: string; steps: PreprocessStep[]; limit?: number }
    res: DataSourcePreviewResult
  }
  /** 删除前引用检查：工作流节点 / 看板卡片 / 数据视图 / 报告块里引用了该数据源的位置 */
  'datasource:references': {
    req: { id: string }
    res: DataSourceReference[]
  }
  /** 回写连接测试结果（卡片健康徽标） */
  'datasource:reportTest': {
    req: { id: string; ok: boolean; message: string; latencyMs: number }
    res: DataSource
  }

  // --- dashboard（M8 数据看板） ---
  'dashboard:list': { req: void; res: Dashboard[] }
  'dashboard:create': {
    req: { name: string; layout: DashboardLayout; refreshSec?: number }
    res: Dashboard
  }
  'dashboard:update': {
    req: { id: string; name?: string; layout?: DashboardLayout; refreshSec?: number }
    res: Dashboard
  }
  'dashboard:remove': { req: { id: string }; res: void }
  /** 卡片取数统一入口：主进程执行读取 + 过滤聚合，行数硬上限 */
  'dashboard:runQuery': { req: BoardQueryRequest; res: BoardResultSet }
  /**
   * 单张卡片截图导出：rect 是卡片在当前窗口内的矩形（CSS px，渲染层量好后传入），
   * 主进程按矩形 capturePage 裁剪存 PNG，返回保存路径（取消 = null）。
   */
  'dashboard:exportWidgetPng': {
    req: { name: string; rect: { x: number; y: number; width: number; height: number } }
    res: string | null
  }
  /** 工作流数据集：某工作流最近一次成功运行的节点输出清单（null = 无成功运行） */
  'dashboard:workflowOutput': {
    req: { workflowId: string }
    res: { runId: string; endedAt: string; nodes: Array<{ key: string; preview: string }> } | null
  }
  /** 看板问数：取全部数据卡当前结果交给 AI，回答用户提问 */
  'dashboard:ask': { req: { boardId: string; question: string }; res: { answer: string; usedCards: number } }
  /** 定时快照测试：按当前落库配置立即推一次飞书，返回人类可读结果 */
  'dashboard:snapshotTest': { req: { boardId: string }; res: { ok: boolean; message: string } }
  /** 一键生成看板：按数据源自动生成布局（配置了 AI 用 AI 方案，否则启发式） */
  'dashboard:generate': { req: { sourceId: string }; res: import('@shared/types').DashboardLayout }
  /**
   * AI 搭板：对话式变更计划。AI 依据当前卡片摘要 + 数据源列型出增删改方案，
   * 主进程物化成完整 widget 描述返回；渲染层预览确认后应用到 draft（不自动落库）。
   */
  'dashboard:aiPlan': {
    req: import('@shared/types').BoardAiPlanRequest
    res: import('@shared/types').BoardAiPlanResult
  }
  /** 告警测试：立即取数评估 + 推送（飞书/桌面 toast），返回人类可读结果描述 */
  'dashboard:alertTest': {
    req: { alert: import('@shared/types').BoardAlert }
    res: { ok: boolean; message: string }
  }

  // --- reportdoc（结构化数据叙事报告：M9 报告能力已并入） ---
  'reportdoc:list': { req: void; res: ReportDocSummary[] }
  'reportdoc:create': { req: { name: string; doc: ReportDoc }; res: ReportDocSummary }
  'reportdoc:update': {
    req: {
      id: string
      name?: string
      doc?: ReportDoc
      channels?: ReportDocSummary['channels']
      cronExpr?: string
      scheduleArmed?: boolean
    }
    res: ReportDocSummary
  }
  'reportdoc:remove': { req: { id: string }; res: void }
  /** AI 结论叙述：按章节取数生成 conclusions（数字白名单校验，失败降级模板句式） */
  'reportdoc:generateNarration': {
    req: { id: string; sectionIndex: number }
    res: { conclusions: string[]; level: 'ai' | 'template' }
  }
  /** 内容级导出 PDF：渲染层构建完整内容 HTML，主进程隐藏窗口渲染后 printToPDF（取消 = null） */
  'reportdoc:exportPdf': { req: { name: string; html: string }; res: string | null }
  /** 内容级导出交互 HTML：自包含单文件落盘（内嵌 echarts，图表可交互；取消 = null） */
  'reportdoc:exportHtml': { req: { name: string; html: string }; res: string | null }
  /** 生成并推送一次：取数 → 结论 → markdown → 推飞书 → 留档，全链路一次完成 */
  'reportdoc:generate': { req: { id: string; trigger?: 'manual' | 'cron' }; res: ReportDocRun }
  'reportdoc:runs': { req: { reportDocId: string; limit?: number }; res: ReportDocRun[] }
  /** 重推历史 run 的 markdown（不重新生成） */
  'reportdoc:push': { req: { runId: string }; res: ReportDocRun }
  /** webhook 连通性测试 */
  'reportdoc:testWebhook': { req: { url: string }; res: { ok: boolean; message: string; latencyMs: number } }
  /** AI 一键生成报告草稿：从数据源列型分析出初稿（不落库） */
  'reportdoc:draft': { req: { sourceId: string }; res: { name: string; doc: ReportDoc } }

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
  /** 把运行会话转为编辑器预览会话（测试运行失败/停止后拾取用） */
  'browser:adopt': { req: { sessionId: string }; res: boolean }
  'browser:setPicking': { req: { sessionId: string; enabled: boolean }; res: void }
  'browser:setPopupPolicy': {
    req: { sessionId: string; autoDismiss: boolean; closeSelectors: string[] }
    res: void
  }
  'browser:inputMouse': { req: BrowserInputMouse; res: void }
  'browser:inputKeyboard': { req: BrowserInputKeyboard; res: void }
  'browser:setViewport': { req: { sessionId: string; viewport: Viewport }; res: Viewport }
  'browser:htmlTree': {
    req: { sessionId: string; maxBytes?: number; framePath?: string[] }
    res: HtmlTreeResult
  }
  'browser:highlight': {
    req: {
      sessionId: string
      selector: string | null
      mode?: 'hover' | 'pick'
      scroll?: boolean
      /** 结构图节点的局部 treePath，优先于 selector */
      treePath?: string | null
      /** 元素所在文档的 iframe 链，空 = 主文档 */
      framePath?: string[]
    }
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

/**
 * 编译期审计：ApiMap 键集合必须与 CH 常量派生的通道全集（ChannelName）完全一致。
 * - CH 新增通道而 ApiMap 漏写 → 报「CH 有 ApiMap 缺失的通道」并列出通道名；
 * - ApiMap 键 typo / 未在 CH 注册 → 报「ApiMap 有未在 CH 注册的通道」。
 * 漂移从「运行时通道不存在」提前到编译期。
 */
type AssertChannelSetsAligned<MapT, ChT extends string> = [Exclude<ChT, keyof MapT>] extends [never]
  ? [Exclude<keyof MapT, ChT>] extends [never]
    ? true
    : { 'ApiMap 有未在 CH 注册的通道': Exclude<keyof MapT, ChT> }
  : { 'CH 有 ApiMap 缺失的通道': Exclude<ChT, keyof MapT> }

export const _apiChannelAudit: AssertChannelSetsAligned<ApiMap, ChannelName> = true

/**
 * 关闭确认载荷：文案由主进程按系统语言生成，渲染层只负责按项目风格呈现。
 * details 是「退出后」的影响清单；footnote 是排期恢复说明。
 */
export interface CloseConfirmPayload {
  title: string
  message: string
  details: string[]
  footnote: string
  cancelText: string
  confirmText: string
}

/** 主进程 → 渲染进程 的事件表 */
export interface EventMap {
  'run:event': RunEvent
  /** RunEvent 合批：200ms 窗口内的节点事件一次送达（run:event:batch） */
  'run:event:batch': RunEvent[]
  'run:instances': RunInstance[]
  /** 节点过程快照：只在测试运行期间推送，体积大但不落库 */
  'run:shot': RunNodeShot
  'window:state': WindowState
  'app:close-confirm': CloseConfirmPayload
  'setting:changed': AppSettings
  'browser:event': unknown
  'workflow:changed': { id: string; reason: 'updated' | 'removed' | 'created' }
  'schedule:notice': ScheduleNotice
  /** 浏览器内核下载进度（设置页） */
  'browser:download:event': BrowserDownloadState
  /** 自动更新状态推送（设置页「关于」区块实时刷新） */
  'app:update:event': AppUpdateState
  /** AI 聊天流式增量：思考过程与正文的追加片段，渲染层按 requestId 累积 */
  'ai:chat:delta': AiChatDelta
  /** AI 模型故障转移：主进程自动切换备选模型时广播，渲染层全局 toast */
  'ai:notice': AiNotice
  /** 独立 AI 聊天窗口开关状态：open=true 窗口已打开，主窗口隐藏聊天入口 */
  'chat-window:changed': { open: boolean }
  /** 主窗口导航请求（来自独立窗口的跨页动作）：主窗口 router.push 并前置 */
  'app:navigate': { route: string }
  /** 独立浏览器窗口的会话状态推送：主窗口把当前预览会话 / 投屏运行推给独立窗口 */
  'browser-window:sync': BrowserWindowSync
  /** 独立窗口拾取动作回传（主窗口 PageEditorView 消费，生成 / 反查节点） */
  'browser-window:pick-action': BrowserPickRelay
}

/** 事件通道同款审计：EventMap 键集合必须与 EVENT_CH 全集完全一致 */
export const _eventChannelAudit: AssertChannelSetsAligned<EventMap, EventChannelName> = true

/** AI 工具步骤：模型请求的只读工具已在主进程执行完成（P0 agent 化），聊天页展示查询轨迹 */
export interface AiToolStep {
  /** 工具名（list_workflows / get_workflow / list_runs / get_run） */
  name: string
  /** 一句话结果摘要（如「列出 3 个工作流」） */
  summary: string
  /** 第几轮工具调用（1 基） */
  round: number
  ts: string
}

/** AI 聊天的流式增量：reasoning 是深度思考过程（GLM/DeepSeek 风格 reasoning_content），content 是正文 */
export interface AiChatDelta {
  requestId: string
  reasoning?: string
  content?: string
  /** 校验重试轮开始：渲染层据此清空正文预览，重新累积 */
  contentReset?: boolean
  /** 工具步骤：探测阶段执行了一个只读工具，流式卡展示步骤行 */
  toolStep?: AiToolStep
}

/** 模型故障转移通知：默认模型请求失败后按清单自动切换了备选模型 */
export interface AiFailoverNotice {
  kind: 'failover'
  /** 失败的模型 */
  from: string
  /** 自动接手的模型 */
  to: string
  ts: string
}

/** 校验重试通知：上一轮输出未通过校验，已把问题清单喂回模型自动重试 */
export interface AiRetryNotice {
  kind: 'retry'
  /** 重试轮次（从 2 起：2 = 第一次重试） */
  attempt: number
  ts: string
}

export type AiNotice = AiFailoverNotice | AiRetryNotice
