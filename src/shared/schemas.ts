/**
 * IPC 入参运行时校验（zod）。
 * 目的：渲染层的 TS 类型在运行时不存在，主进程必须自己兜住脏数据，
 * 否则一个 `undefined` 就能把 SQLite 写入变成难查的静默失败。
 */
import { z } from 'zod'
import type { ProjectCanvas } from './types'

export const zWorkflowType = z.enum(['page', 'http', 'script'])
export const zLoginMode = z.enum(['guest', 'authed'])
export const zRunStatus = z.enum(['queued', 'running', 'paused', 'success', 'failed', 'stopped'])
export const zTrigger = z.enum(['manual', 'cron', 'upstream'])
export const zTheme = z.enum([
  'light',
  'dark',
  'system',
  'ocean',
  'forest',
  'violet',
  'sunset',
  'chipGray'
])

export const zPortDef = z.object({
  key: z.string(),
  label: z.string(),
  dataType: z.enum(['string', 'number', 'boolean', 'object', 'array', 'file', 'any']),
  required: z.boolean().optional()
})

export const zWorkflowNode = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  name: z.string(),
  config: z.record(z.string(), z.unknown()),
  inputs: z.array(zPortDef),
  outputs: z.array(zPortDef),
  position: z.object({ x: z.number(), y: z.number() }),
  retry: z.object({ count: z.number(), intervalMs: z.number() }).optional(),
  timeoutMs: z.number().optional()
})

export const zWorkflowEdge = z.object({
  id: z.string().min(1),
  source: z.string().min(1),
  sourceHandle: z.string().nullish(),
  target: z.string().min(1),
  targetHandle: z.string().nullish()
})

export const zWorkflowGraph = z.object({
  nodes: z.array(zWorkflowNode),
  edges: z.array(zWorkflowEdge)
})

/**
 * 项目编排画布节点：引用一个工作流（可锁定发布快照），或嵌套另一个项目（M6 P1）。
 * `kind` 允许缺省：历史画布只有 workflowId，读取侧会归一化，写入侧由渲染层显式带上。
 */
export const zProjectCanvasNode = z.object({
  nodeKey: z.string().min(1).max(120),
  // 仅用于 saveCanvas 写入校验（读取归一化在 service 层），渲染层写入时总是显式带 kind
  kind: z.enum(['workflow', 'project', 'control']),
  workflowId: z.string().min(1).nullable(),
  projectId: z.string().min(1).nullable(),
  versionId: z.string().nullable(),
  position: z.object({ x: z.number(), y: z.number() }),
  /** kind = control 时的控制流配置：表达式与循环体子画布 */
  control: z
    .object({
      type: z.enum(['for', 'if']),
      name: z.string().max(60).optional(),
      items: z.string().max(500).optional(),
      maxIterations: z.number().int().min(1).max(10_000).optional(),
      continueOnError: z.boolean().optional(),
      expression: z.string().max(2000).optional(),
      // 循环体与画布互相嵌套（画布含节点、节点含循环体）：z.lazy 延迟求值打破循环
      body: z.lazy(() => zProjectCanvas.optional())
    })
    .nullish()
})

export const zProjectCanvas: z.ZodType<ProjectCanvas> = z.object({
  nodes: z.array(zProjectCanvasNode).max(200),
  edges: z.array(zWorkflowEdge).max(500)
})

export const zProjectSaveCanvas = z.object({ id: z.string().min(1), canvas: zProjectCanvas })

/**
 * 弹窗处理策略：工作流（编辑器）与项目（编排兜底）共用同一份约束。
 * 选择器由用户填写，只在页面里 querySelector；限长防止误填整段 HTML。
 */
export const zPopupPolicy = z.object({
  autoDismiss: z.boolean(),
  closeSelectors: z.array(z.string().min(1).max(200)).max(10)
})

/** 项目级配置的局部更新：只接受内容字段，调度推导字段（nextRunAt 等）由服务端维护 */
export const zProjectUpdate = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(120).optional(),
  description: z.string().nullish(),
  triggerType: zTrigger.optional(),
  cronExpr: z.string().nullish(),
  timezone: z.string().nullish(),
  resource: z
    .object({
      maxMemoryMB: z.number().int().min(0),
      maxBrowsers: z.number().int().min(0),
      maxPages: z.number().int().min(0)
    })
    .optional(),
  /** 项目级失败重试（节点未单独配置时生效）；上限 10 次防止误填把运行拖死 */
  retryPolicy: z
    .object({
      count: z.number().int().min(0).max(10),
      intervalMs: z.number().int().min(0).max(600_000)
    })
    .optional(),
  /** 项目级失败策略（M6 6.2）：失败即停 / 继续执行无依赖分支 */
  failurePolicy: z.enum(['continue-independent', 'fail-fast']).optional(),
  /** 项目级弹窗兜底：页面工作流自己没配时按它走 */
  popupPolicy: zPopupPolicy.optional(),
  /** 调度触发最小间隔（毫秒）：0 = 不额外限制 */
  minIntervalMs: z.number().int().min(0).max(86_400_000).optional(),
  status: z.enum(['draft', 'tested', 'published']).optional()
})

export const zProjectCreate = z.object({
  name: z.string().min(1).max(120),
  description: z.string().optional()
})

export const zCreateWorkflow = z.object({
  name: z.string().min(1, '名称不能为空').max(120),
  type: zWorkflowType,
  description: z.string().nullish(),
  /** 标签：去重与长度在上层统一处理，这里只约束数量与单条长度 */
  tags: z.array(z.string().max(32)).max(20).optional(),
  /** 所属目录（M3）：空串由服务层归一成 null（未分类） */
  folder: z.string().max(60).nullish(),
  targetUrl: z.string().nullish(),
  credentialId: z.string().nullish(),
  loginMode: zLoginMode.optional()
})

/** 环境变量行：结构必须与 shared/env.ts 的 EnvVariable 一一对应 */
export const zEnvVariable = z.object({
  key: z.string().max(120),
  value: z.string().max(4000),
  note: z.string().max(500).optional(),
  enabled: z.boolean().optional()
})

/**
 * 工作流环境变量表（M5 P1）。
 * 三个环境固定存在：缺键会在 zod 层直接报错，而不是等到运行时 `{{env.KEY}}` 解析成空串。
 */
export const zWorkflowEnvironment = z.object({
  active: z.enum(['dev', 'staging', 'prod']),
  variables: z.object({
    dev: z.array(zEnvVariable).max(200),
    staging: z.array(zEnvVariable).max(200),
    prod: z.array(zEnvVariable).max(200)
  })
})

export const zUpdateWorkflow = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(120).optional(),
  description: z.string().nullish(),
  tags: z.array(z.string()).optional(),
  /** 所属目录：null = 未分类 */
  folder: z.string().max(60).nullish(),
  draft: zWorkflowGraph.optional(),
  targetUrl: z.string().nullish(),
  credentialId: z.string().nullish(),
  loginMode: zLoginMode.optional(),
  /** 多环境变量表：zod 默认剥掉未声明的键，漏写等于「保存成功但没存进去」 */
  environment: zWorkflowEnvironment.optional(),
  /** 弹窗处理：自动关闭浮层 + 自定义关闭选择器（页面工作流编辑器里配置） */
  popupPolicy: zPopupPolicy.optional(),
  archived: z.boolean().optional()
})

export const zWorkflowSaveGraph = z.object({ id: z.string().min(1), graph: zWorkflowGraph })
export const zWorkflowArchive = z.object({ id: z.string().min(1), archived: z.boolean() })

export const zStartRun = z.object({
  workflowId: z.string().min(1).optional(),
  projectId: z.string().min(1).optional(),
  trigger: zTrigger.optional(),
  isTest: z.boolean().optional(),
  input: z.unknown().optional(),
  /** 上游完整输出：zod 默认会剥掉未声明的键，漏声明等于静默丢参数 */
  inputFallback: z.unknown().optional(),
  stopAtNodeKey: z.string().min(1).optional(),
  headless: z.boolean().optional()
})

export const zLogQuery = z.object({
  status: z.union([zRunStatus, z.literal('all')]).optional(),
  trigger: z.union([zTrigger, z.literal('all')]).optional(),
  workflowId: z.string().nullish(),
  projectId: z.string().nullish(),
  keyword: z.string().optional(),
  from: z.string().nullish(),
  to: z.string().nullish(),
  onlyFailures: z.boolean().optional(),
  isTest: z.boolean().nullish(),
  limit: z.number().int().positive().max(500).optional(),
  offset: z.number().int().min(0).optional()
})

/** 凭证创建：用户名/密码可空（只用登录态快照的凭证） */
export const zCredentialCreate = z.object({
  name: z.string().min(1, '名称不能为空').max(120),
  site: z.string().nullish(),
  username: z.string().nullish(),
  password: z.string().nullish(),
  /** 登录页地址：登录态过期时用账号密码自动重登 */
  loginUrl: z.string().nullish(),
  autoLogin: z.boolean().optional()
})

/** 凭证更新：字段缺省 = 不修改；显式 null = 清空 */
export const zCredentialUpdate = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(120).optional(),
  site: z.string().nullish(),
  username: z.string().nullish(),
  password: z.string().nullish(),
  loginUrl: z.string().nullish(),
  autoLogin: z.boolean().optional()
})

/** 日志导出：与列表共用筛选条件，额外带导出格式 */
export const zLogExport = zLogQuery.extend({
  format: z.enum(['csv', 'json']).optional()
})

export const zViewport = z.object({
  width: z.number().int().min(200).max(4096),
  height: z.number().int().min(200).max(4096)
})

export const zBrowserOpen = z.object({
  workflowId: z.string().min(1),
  url: z.string(),
  viewport: zViewport,
  // 不接收 headless：编辑器内嵌浏览器恒定无头（要投屏到右侧面板），设置项只影响正式运行
  credentialId: z.string().nullish(),
  userAgent: z.string().nullish(),
  picking: z.boolean().optional(),
  /** 显示端 DPR：漏声明会被 zod 剥掉，内嵌画面就退回 1x 而发虚 */
  deviceScaleFactor: z.number().positive().max(4).optional()
})

export const zBrowserMouse = z.object({
  sessionId: z.string().min(1),
  action: z.enum(['move', 'down', 'up', 'wheel']),
  x: z.number(),
  y: z.number(),
  button: z.enum(['left', 'middle', 'right']).optional(),
  clickCount: z.number().optional(),
  deltaX: z.number().optional(),
  deltaY: z.number().optional()
})

export const zBrowserKeyboard = z.object({
  sessionId: z.string().min(1),
  kind: z.enum(['text', 'press']),
  value: z.string()
})

export const zBrowserNavigate = z.object({ sessionId: z.string().min(1), url: z.string().min(1) })

/** 视口变更：preset 只用于界面记忆，不参与主进程逻辑，因此不进契约 */
export const zBrowserResize = z.object({
  sessionId: z.string().min(1),
  width: z.number().int().min(200).max(4096),
  height: z.number().int().min(200).max(4096)
})

export const zBrowserSetViewport = z.object({ sessionId: z.string().min(1), viewport: zViewport })
export const zBrowserSetPicking = z.object({ sessionId: z.string().min(1), enabled: z.boolean() })

/** 浮层策略热更新：编辑器里拨开关不必重开浏览器，直接把新策略推给已加载的页面 */
export const zBrowserSetPopupPolicy = z.object({
  sessionId: z.string().min(1),
  autoDismiss: z.boolean(),
  closeSelectors: z.array(z.string().min(1).max(300)).max(10)
})

/** HTML 树抓取：maxBytes 封顶，避免整页 DOM 一次性撑爆 IPC 载荷 */
export const zBrowserHtmlTree = z.object({
  sessionId: z.string().min(1),
  maxBytes: z.number().int().positive().max(8_000_000).optional()
})

export const zBrowserHighlight = z.object({
  sessionId: z.string().min(1),
  selector: z.string().nullable(),
  mode: z.enum(['hover', 'pick']).optional(),
  scroll: z.boolean().optional()
})

export const zBrowserSelectorFor = z.object({
  sessionId: z.string().min(1),
  selector: z.string().min(1)
})

export const zBrowserSelectorFix = z.object({
  sessionId: z.string().min(1),
  selector: z.string().min(1),
  /** 节点类型（browser.click 等），给 AI 兜底提供动作语义；缺省按通用元素理解 */
  actionType: z.string().max(40).optional()
})

/* --- 自定义节点（P2 开放） --- */

const zCustomNodeField = z.object({
  /** 合法标识符且避开运行控制保留字段（timeoutMs / memoryMb 在 service 层再拦一次） */
  key: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, '参数键必须是合法标识符'),
  label: z.string().min(1),
  kind: z.enum(['text', 'textarea', 'number', 'boolean']),
  defaultValue: z.union([z.string(), z.number(), z.boolean()]).optional(),
  hint: z.string().optional(),
  required: z.boolean().optional()
})

export const zCustomNodeDef = z.object({
  /** 空串 = 新建（主进程生成 id 与时间戳） */
  id: z.string(),
  name: z.string().min(1),
  description: z.string(),
  icon: z.enum([
    'code',
    'arrow-right-arrow-left',
    'globe',
    'bullseye',
    'pencil',
    'eye',
    'eye-dropper',
    'stopwatch',
    'comment',
    'camera',
    'download',
    'upload',
    'th-large',
    'database',
    'share-alt',
    'sync',
    'image'
  ]),
  script: z.string().min(1),
  timeoutMs: z.number().finite().nonnegative(),
  memoryMb: z.number().finite().nonnegative(),
  supportedIn: z.array(z.enum(['page', 'http', 'script'])),
  fields: z.array(zCustomNodeField),
  createdAt: z.string(),
  updatedAt: z.string()
})

export const zCustomNodeSave = z.object({ def: zCustomNodeDef })

export const zBrowserElementAt = z.object({
  sessionId: z.string().min(1),
  x: z.number().finite(),
  y: z.number().finite()
})

/** 设置补丁：字段与 AppSettings 一一对应，删掉设置项时这里必须同步 */
export const zSettingPatch = z
  .object({
    locale: z.enum(['zh-CN', 'en-US']),
    theme: zTheme,
    workspaceDir: z.string(),
    downloadDir: z.string(),
    browserDir: z.string(),
    maxConcurrentRuns: z.number().int().min(1).max(32),
    maxPagesPerProject: z.number().int().min(1).max(64),
    /** 节点并行度：1=串行（默认），上限 8 防止把机器打满 */
    maxNodeConcurrency: z.number().int().min(1).max(8),
    memoryLimitMb: z.number().int().min(0),
    memoryPolicy: z.enum(['warn', 'stop']),
    headless: z.boolean(),
    defaultTimeoutMs: z.number().int().min(1000).max(600_000),
    logRetentionDays: z.number().int().min(0),
    logRetentionCount: z.number().int().min(0),
    updateFeedUrl: z.string().max(500),
    maxDownloadSizeMb: z.number().int().min(0).max(102_400),
    /** AI 服务（P2）：明文 apiKey 仅存在于本次传输，主进程加密后写 apiKeyEnc，传空串即清除 */
    ai: z.object({
      baseUrl: z.string().max(500),
      model: z.string().max(120),
      apiKey: z.string().max(400).optional()
    })
  })
  .partial()

export const zSchedulePreview = z.object({
  expr: z.string().max(160),
  tz: z.string().max(64).nullish(),
  count: z.number().int().min(1).max(10).optional()
})

export const zPathPayload = z.object({ path: z.string().min(1) })
export const zUrlPayload = z.object({ url: z.string().min(1) })
export const zIdPayload = z.object({ id: z.string().min(1) })
export const zRunIdPayload = z.object({ runId: z.string().min(1) })
export const zSessionPayload = z.object({ sessionId: z.string().min(1) })
export const zClipboardWrite = z.object({ text: z.string() })
export const zRemoveRuns = z.object({ runIds: z.array(z.string().min(1)).max(200) })

/** 人工介入响应（manual.confirm 挂起时的用户操作） */
export const zManualRespond = z.object({
  runId: z.string().min(1),
  nodeKey: z.string().min(1),
  action: z.enum(['confirm', 'reject']),
  note: z.string().optional()
})

/** 浏览器内核下载：start 触发 / cancel 中止 */
export const zBrowserDownload = z.object({ action: z.enum(['start', 'cancel']) })

/* ------------------------------------------------------------------ */
/* M7 数据连接器                                                       */
/* ------------------------------------------------------------------ */

export const zDataSourceType = z.enum(['file', 'api', 'sqlite', 'mysql', 'postgres', 'webdav'])

/** 各类型配置做「关键字段存在性」校验，细节交由 service 的解析层报可读错误 */
export const zDataSourceConfig = z.record(z.string(), z.unknown())

export const zDataSourceCreate = z.object({
  name: z.string().min(1).max(120),
  type: zDataSourceType,
  config: zDataSourceConfig,
  password: z.string().optional()
})

export const zDataSourceUpdate = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(120).optional(),
  config: zDataSourceConfig.optional(),
  password: z.string().nullish()
})

export const zDataSourceTest = z.object({
  id: z.string().min(1).optional(),
  type: zDataSourceType.optional(),
  config: zDataSourceConfig.optional(),
  password: z.string().nullish()
})

export const zDataSourcePreview = z.object({
  id: z.string().min(1),
  limit: z.number().int().min(1).max(500).optional()
})
