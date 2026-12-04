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
 * 写入契约：`kind` 必填 —— 历史画布从库里读出来时可能没有该字段，但 service 读取侧会归一化，
 * 且 saveCanvas 写入必须由渲染层显式带上，否则无法确定节点类型。
 */
export const zProjectCanvasNode = z.object({
  nodeKey: z.string().min(1).max(120),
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

/** 工作流卡片的抽象步骤：用户视角业务语言，不含节点类型等技术细节 */
export const zWorkflowCardStep = z.object({
  id: z.string().min(1).max(64),
  title: z.string().min(1, '步骤标题不能为空').max(120),
  detail: z.string().max(2_000).optional()
})

/** 工作流卡片（业务说明书）：目标 + 抽象步骤 + 参考文档，随工作流 1:1 落库 */
export const zWorkflowCardSpec = z.object({
  version: z.literal(1),
  goal: z.string().max(500),
  steps: z.array(zWorkflowCardStep).max(30),
  docs: z
    .array(z.object({ name: z.string().max(120), content: z.string().max(20_000) }))
    .max(10),
  syncedAt: z.string().optional()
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
  loginMode: zLoginMode.optional(),
  /** 工作流卡片（AI 卡片场景随工作流一起创建） */
  card: zWorkflowCardSpec.nullish()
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
  /** 类型：AI 卡片按生成结果重定类型时随草稿图一起替换（type 与图必须自洽） */
  type: zWorkflowType.optional(),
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
  /** 工作流卡片：整块覆盖式保存（AI 生成后回填修正步骤） */
  card: zWorkflowCardSpec.nullish(),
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
  /** 钉住输出引用（仅项目测试运行生效）：同因，zod 漏声明 = 钉住整体静默失效 */
  pins: z
    .array(
      z.object({
        nodeKey: z.string().min(1),
        runId: z.string().min(1)
      })
    )
    .optional(),
  stopAtNodeKey: z.string().min(1).optional(),
  /** 循环体单次运行：zod 默认剥未声明的键，漏声明会让该参数静默失效 */
  loopItem: z
    .object({
      nodeKey: z.string().min(1),
      index: z.number().int().nonnegative()
    })
    .optional(),
  headless: z.boolean().optional()
})

/* AI 工作流助手：对话轮次上限 30（约 15 轮往返），单条限长防 token 失控 */
export const zAiChatAttachment = z.object({
  name: z.string().min(1).max(200),
  kind: z.enum(['image', 'text']),
  /** 图片 data URL：base64 后约 1.37 倍体积，8M 字符 ≈ 原图 5.5MB */
  dataUrl: z.string().max(8_000_000).optional(),
  text: z.string().max(200_000).optional()
})

export const zAiWorkflowTurn = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.string().min(1).max(16_000),
  attachments: z.array(zAiChatAttachment).max(6).optional()
})

export const zAiGenerateWorkflow = z.object({
  /** 渲染层生成的调用标识：流式增量广播与停止按钮都按它归属；缺省 = 不广播不响应停止 */
  requestId: z.string().min(8).max(80).optional(),
  /** 聊天页临时选择的模型（不传 = 跟随设置页默认） */
  model: z.string().min(1).max(120).optional(),
  /** 聊天页当前关联（选中）的项目 id：项目知识块据此聚焦注入（置顶展开，其余项目仅列名） */
  projectId: z.string().min(1).max(64).optional(),
  history: z.array(zAiWorkflowTurn).min(1).max(30),
  currentGraph: z
    .object({
      nodes: z
        .array(
          z.object({
            id: z.string().min(1),
            type: z.string().min(1),
            name: z.string(),
            /** 「修改现有画布」模式必须带上现有配置（模型要保留它们做增量修改） */
            config: z.record(z.string(), z.unknown()).optional()
          })
        )
        .max(100),
      edges: z
        .array(
          z.object({
            source: z.string().min(1),
            target: z.string().min(1),
            sourceHandle: z.string().optional(),
            targetHandle: z.string().optional()
          })
        )
        .max(300)
    })
    .optional(),
  /** 滚动摘要（P1-1）：被历史窗口裁掉的早期对话压缩文本，主进程注入 system 与 history 之间 */
  digest: z.string().min(1).max(4_000).optional()
})

/** 聊天滚动摘要生成：新增溢出轮次 + 上一份摘要（增量压缩基数） */
export const zAiSummarizeHistory = z.object({
  turns: z.array(zAiWorkflowTurn).min(1).max(40),
  previousDigest: z.string().min(1).max(4_000).optional(),
  model: z.string().min(1).max(120).optional()
})

/** 中止聊天生成：requestId 必须与 generateWorkflow 调用时一致 */
export const zAiStopChat = z.object({
  requestId: z.string().min(1).max(80)
})

/**
 * 数据分析 Agent：对话历史沿用工作流助手同款轮次结构；
 * dataSourceIds 是用户本轮显式引用的数据源（主进程再与设置授权求交）。
 */
export const zAiDataAgent = z.object({
  requestId: z.string().min(8).max(80).optional(),
  model: z.string().min(1).max(120).optional(),
  history: z.array(zAiWorkflowTurn).min(1).max(30),
  dataSourceIds: z.array(z.string().min(1).max(64)).max(20)
})

/** 聊天「增强提示词」：当前输入文本 + 可选模型（跟随聊天页模型选择） */
export const zAiEnhancePrompt = z.object({
  text: z.string().min(1).max(4_000),
  model: z.string().min(1).max(120).optional()
})

/** 编辑器内问答：图上下文 + 可选选中节点（config 必带，回答要落到具体字段） */
export const zAiAskContext = z.object({
  question: z.string().min(1).max(4_000),
  workflowName: z.string().max(120),
  workflowId: z.string().min(1).max(120).optional(),
  graph: z.object({
    nodes: z
      .array(
        z.object({
          id: z.string().min(1),
          type: z.string().min(1),
          name: z.string(),
          config: z.record(z.string(), z.unknown())
        })
      )
      .max(100),
    edges: z
      .array(z.object({ source: z.string().min(1), target: z.string().min(1) }))
      .max(300)
  }),
  selectedNode: z
    .object({
      id: z.string().min(1),
      type: z.string().min(1),
      name: z.string(),
      config: z.record(z.string(), z.unknown())
    })
    .nullish(),
  model: z.string().min(1).max(120).optional()
})

/** 失败诊断：只需工作流 id —— 最近失败运行与当前图都由主进程自查 */
export const zAiDiagnose = z.object({
  workflowId: z.string().min(1),
  runId: z.string().min(1).max(64).optional(),
  model: z.string().min(1).max(120).optional()
})

/** 失败自愈：AI 产出修复后的完整草稿（normalize 校验通过后返回，渲染层 diff 预览 + 一键应用） */
export const zAiRepair = z.object({
  workflowId: z.string().min(1),
  runId: z.string().min(1).max(64).optional(),
  model: z.string().min(1).max(120).optional()
})

/** AI 编排项目画布：项目与指令都由渲染层显式传入（画布内容由主进程自查） */
export const zAiModifyCanvas = z.object({
  projectId: z.string().min(1),
  instruction: z.string().min(1).max(8_000),
  model: z.string().min(1).max(120).optional()
})

/** 设置页「测试连接」：三项都可选——传输入框当前值（未保存也能测），缺省回落已存设置 */
export const zAiTestConnection = z.object({
  baseUrl: z.string().max(500).optional(),
  model: z.string().max(120).optional(),
  /** 明文仅存在于这一次传输（与 setting:update 的 apiKey 同语义），主进程即用即弃 */
  apiKey: z.string().max(500).optional()
})

/**
 * AI 聊天会话保存（SQLite 持久化）：渲染层序列化好的 turns JSON 原样落库，
 * 主进程不感知轮次结构（附件剥离与轮数截断都在渲染层完成）。
 */
export const zChatSessionSave = z.object({
  id: z.string().min(1).max(80),
  title: z.string().max(200),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  /** JSON.stringify(AiWorkflowTurn[])，≤16MB（60 轮含图 JSON 的兜底上限） */
  turnsJson: z.string().max(16_000_000)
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
  maxBytes: z.number().int().positive().max(8_000_000).optional(),
  /** 抓哪个文档：空 = 主文档；非空 = 从主文档逐层下探的 iframe 选择器链 */
  framePath: z.array(z.string().min(1).max(300)).max(8).optional()
})

export const zBrowserHighlight = z.object({
  sessionId: z.string().min(1),
  selector: z.string().nullable(),
  mode: z.enum(['hover', 'pick']).optional(),
  scroll: z.boolean().optional(),
  /** 结构图节点的局部 treePath（元素所在文档内），比 selector 精确：重复 class 的行不会串行 */
  treePath: z.string().max(4000).nullable().optional(),
  /** 元素所在文档：空 = 主文档；非空 = 从主文档下探的 iframe 选择器链 */
  framePath: z.array(z.string().min(1).max(300)).max(8).optional()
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

/** 全局变量：键名与模板 {{env.KEY}} 解析正则对齐（字母/数字/下划线），值为空 = 删除该键 */
export const zEnvSet = z.object({
  key: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/, '变量名只能包含字母、数字与下划线，以字母或下划线开头'),
  value: z.string().max(4096)
})

/** 全局变量改名：新旧键名同规则；值不经过渲染层，改名由主进程原子完成 */
export const zEnvRename = z.object({
  key: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/, '变量名只能包含字母、数字与下划线，以字母或下划线开头'),
  newKey: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/, '新变量名只能包含字母、数字与下划线，以字母或下划线开头')
})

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
    /** 节点间隔（ms）：相邻批次之间的缓冲，0 = 不间隔 */
    nodeIntervalMs: z.number().int().min(0).max(60_000),
    /** 循环轮次间隔（ms）：循环体相邻两轮之间的缓冲，0 = 不间隔 */
    loopIntervalMs: z.number().int().min(0).max(60_000),
    /** 运行结束桌面提醒：主窗口收起时弹出（自绘 toast，见 main/services/run-notify.ts） */
    runNotify: z.boolean(),
    /** 专家模式（默认关）：关闭时隐藏技术性参数，界面保持简单形态 */
    expertMode: z.boolean(),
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
      /** 可选模型清单（设置页 chips 一键切换） */
      models: z.array(z.string().max(120)).max(50).optional(),
      apiKey: z.string().max(400).optional()
    }),
    /** MCP 服务器：token 传空串 = 主进程重新生成（「重新生成令牌」按钮的通路） */
    mcp: z
      .object({
        enabled: z.boolean().optional(),
        port: z.number().int().min(1024).max(65535).optional(),
        token: z.string().max(128).optional()
      })
      .optional(),
    /** 数据分析 Agent 的数据源权限：allowAll=false 时只认 dataSourceIds 白名单 */
    dataAgent: z
      .object({
        allowAll: z.boolean(),
        dataSourceIds: z.array(z.string().min(1).max(64)).max(500)
      })
      .optional()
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
export const zKeyPayload = z.object({ key: z.string().min(1) })
/** 启用/停用项目的自动调度（点亮/熄灭 cron 开关） */
export const zArmSchedulePayload = z.object({ id: z.string().min(1), armed: z.boolean() })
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

/** 回写连接测试结果（卡片健康徽标用） */
export const zDataSourceReportTest = z.object({
  id: z.string().min(1),
  ok: z.boolean(),
  message: z.string().max(500),
  latencyMs: z.number().int().min(0)
})

export const zDataSourcePreview = z.object({
  id: z.string().min(1),
  limit: z.number().int().min(1).max(500).optional()
})

/* ------------------------------------------------------------------ */
/* M8 数据看板                                                         */
/* ------------------------------------------------------------------ */

export const zBoardQuery = z.object({
  kind: z.enum(['datasource', 'inline']),
  dataSourceId: z.string().max(80).optional(),
  maxRows: z.number().int().min(0).max(100_000).optional(),
  dataPath: z.string().max(200).optional(),
  rows: z.array(z.record(z.string(), z.unknown())).max(100_000).optional()
})

export const zBoardBind = z.object({
  category: z.string().max(120).optional(),
  value: z.array(z.string().max(120)).max(10).optional(),
  seriesBy: z.string().max(120).optional(),
  agg: z.enum(['sum', 'avg', 'max', 'min', 'count', 'none']).optional(),
  topN: z.number().int().min(0).max(1000).optional(),
  filters: z
    .array(z.object({ key: z.string().max(120), value: z.string().max(200) }))
    .max(10)
    .optional()
})

export const zBoardStyle = z.object({
  unit: z.string().max(20).optional(),
  decimals: z.number().int().min(0).max(6).optional(),
  thousands: z.boolean().optional(),
  percent: z.boolean().optional(),
  dateFormat: z.string().max(40).optional(),
  smooth: z.boolean().optional(),
  stack: z.boolean().optional(),
  donut: z.number().min(0).max(90).optional(),
  threshold: z
    .object({ warn: z.number(), danger: z.number() })
    .partial()
    .optional(),
  palette: z.enum(['theme', 'tableau10', 'tableau20', 'monochrome', 'warm', 'cool']).optional(),
  seriesColors: z.array(z.string().max(32)).max(20).optional()
})

/** 卡片外观（背景/边框/间距/标题区），全部可选；颜色允许 hex/rgb/var() 形式 */
const zColor = z.string().max(120)
export const zBoardAppearance = z.object({
  bgMode: z.enum(['theme', 'solid', 'gradient', 'transparent']).optional(),
  bgColor: zColor.optional(),
  bgGradient: z.tuple([zColor, zColor]).optional(),
  borderWidth: z.number().min(0).max(20).optional(),
  borderColor: zColor.optional(),
  borderStyle: z.enum(['solid', 'dashed', 'dotted']).optional(),
  radius: z.number().min(0).max(60).optional(),
  padding: z.number().min(0).max(80).optional(),
  shadow: z.enum(['none', 'sm', 'md', 'lg']).optional(),
  titleShow: z.boolean().optional(),
  titleAlign: z.enum(['left', 'center', 'right']).optional(),
  titleSize: z.number().min(8).max(40).optional(),
  titleColor: zColor.optional(),
  titleWeight: z.enum(['normal', 'medium', 'semibold', 'bold']).optional(),
  subtitle: z.string().max(200).optional(),
  titleDivider: z.boolean().optional()
})

export const zBoardWidget = z.object({
  id: z.string().min(1).max(80),
  type: z.enum(['kpi', 'chart', 'table', 'text', 'image', 'progress', 'kpiGrid', 'iframe']),
  chartKind: z
    .enum(['line', 'bar', 'pie', 'area', 'scatter', 'funnel', 'gauge', 'radar', 'heatmap', 'waterfall', 'treemap', 'combo'])
    .optional(),
  // 允许空标题：makeWidget 造卡默认无标题，展示层对空串有兼容；min(1) 会让「加卡未命名即保存」静默失败
  title: z.string().max(120),
  grid: z.object({
    x: z.number().int().min(0).max(11),
    y: z.number().int().min(0),
    w: z.number().int().min(1).max(12),
    h: z.number().int().min(1).max(24)
  }),
  query: zBoardQuery,
  bind: zBoardBind,
  style: zBoardStyle,
  appearance: zBoardAppearance.nullable().optional(),
  optionOverride: z.record(z.string(), z.unknown()).nullable().optional(),
  /* 叙事卡内容字段 */
  text: z.string().max(20_000).optional(),
  src: z.string().max(200_000).optional(),
  imageFit: z.enum(['contain', 'cover', 'fill']).optional(),
  target: z.number().optional(),
  items: z
    .array(z.object({ label: z.string().max(120), field: z.string().max(120).optional(), unit: z.string().max(20).optional() }))
    .max(12)
    .optional(),
  url: z.string().max(2000).optional()
})

export const zDashboardLayout = z.object({
  widgets: z.array(zBoardWidget).max(100),
  defaults: z
    .object({
      appearance: zBoardAppearance.optional(),
      palette: z.enum(['theme', 'tableau10', 'tableau20', 'monochrome', 'warm', 'cool']).optional(),
      background: zColor.optional()
    })
    .optional()
})

export const zDashboardCreate = z.object({
  name: z.string().min(1).max(120),
  layout: zDashboardLayout,
  refreshSec: z.number().int().min(0).max(3600).optional()
})

export const zDashboardUpdate = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(120).optional(),
  layout: zDashboardLayout.optional(),
  refreshSec: z.number().int().min(0).max(3600).optional()
})

/** 卡片取数请求：主进程统一执行，行数硬上限防渲染层误拉全量 */
export const zBoardQueryRequest = z.object({
  widgetId: z.string().min(1).max(80),
  query: zBoardQuery,
  bind: zBoardBind
})

/** 整板截图导出：name 用作默认文件名 */
export const zDashboardExportPng = z.object({
  name: z.string().min(1).max(160)
})

/* ------------------------------------------------------------------ */
/* M9 AI 数据分析报告                                                   */
/* ------------------------------------------------------------------ */

export const zReportSection = z.object({
  title: z.string().min(1).max(120),
  query: zBoardQuery,
  bind: zBoardBind
})

export const zReportCreate = z.object({
  name: z.string().min(1).max(120),
  sections: z.array(zReportSection).min(1).max(10),
  narration: z.enum(['insight', 'template']).default('insight'),
  promptHint: z.string().max(2000).optional(),
  channels: z
    .object({
      webhookUrl: z.string().max(600).optional(),
      email: z.string().max(400).optional()
    })
    .default({}),
  cronExpr: z.string().max(100).optional(),
  scheduleArmed: z.boolean().optional()
})

export const zReportUpdate = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(120).optional(),
  sections: z.array(zReportSection).min(1).max(10).optional(),
  narration: z.enum(['insight', 'template']).optional(),
  promptHint: z.string().max(2000).optional(),
  channels: z
    .object({
      webhookUrl: z.string().max(600).optional(),
      email: z.string().max(400).optional()
    })
    .optional(),
  cronExpr: z.string().max(100).optional(),
  scheduleArmed: z.boolean().optional()
})

export const zReportGenerate = z.object({
  id: z.string().min(1),
  trigger: z.enum(['manual', 'cron']).default('manual')
})

export const zReportRuns = z.object({
  reportId: z.string().min(1),
  limit: z.number().int().min(1).max(50).optional()
})

export const zReportPush = z.object({ runId: z.string().min(1) })

export const zReportTestWebhook = z.object({
  url: z.string().min(1).max(600)
})
