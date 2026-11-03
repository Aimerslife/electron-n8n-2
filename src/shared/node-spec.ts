/**
 * 节点规范（Node Schema）—— 引擎、编辑器、源码生成共用的元数据。
 * 新增节点类型 = 在 NODE_SPECS 注册 + 在引擎注册对应执行器，引擎本身无需改动。
 */
import type { PortDef, WorkflowType } from './types'

export type NodeGroup = 'script' | 'http' | 'browser' | 'flow' | 'datasource'

/**
 * 节点图标名。
 *
 * 为什么是显式联合而不是 string：本文件是主进程也会 import 的共享模块，
 * 不能反向依赖渲染层的图标注册表（`renderer/src/ui/icons.ts`）；但把合法取值
 * 在这里钉死之后，渲染层 `<UiIcon :name="spec.icon" />` 依然能拿到完整的类型检查
 * —— 写错一个名字就是编译期错误，而不是运行时什么都不显示。
 */
export type NodeIconName =
  | 'code'
  | 'arrow-right-arrow-left'
  | 'globe'
  | 'bullseye'
  | 'pencil'
  | 'eye'
  | 'eye-dropper'
  | 'stopwatch'
  | 'comment'
  | 'camera'
  | 'download'
  | 'upload'
  | 'th-large'
  | 'database'
  | 'share-alt'
  | 'sync'

export type FieldKind =
  | 'text'
  | 'textarea'
  | 'number'
  | 'boolean'
  | 'select'
  | 'code'
  | 'json'
  | 'selector'
  /** 数据源选择：选项来自 datasource:list（动态），渲染层需单独拉取 */
  | 'datasource'
  /** 本地文件路径：渲染层附「浏览」按钮走系统文件对话框 */
  | 'file'

export interface NodeFieldSpec {
  key: string
  label: string
  kind: FieldKind
  placeholder?: string
  hint?: string
  required?: boolean
  options?: Array<{ value: string; label: string }>
  /** 仅用于展示条件的字段联动（预留） */
  visibleWhen?: Record<string, unknown>
}

export interface NodeSpec {
  type: string
  label: string
  group: NodeGroup
  icon: NodeIconName
  description: string
  supportedIn: WorkflowType[]
  inputs: PortDef[]
  outputs: PortDef[]
  defaultConfig: Record<string, unknown>
  fields: NodeFieldSpec[]
}

const ANY_IN: PortDef[] = [{ key: 'input', label: '输入', dataType: 'any' }]

/**
 * iframe 作用域（元素类节点共用同一份字段声明）。
 *
 * Playwright 的 locator 不会自动穿透 iframe：`page.locator()` 只能看到主文档。
 * 使用这个字段后，节点改为在 `page.frameLocator(frameSelector)` 内部查找元素。
 * 用 kind: 'text' 而不是 'selector'：这里存的是 iframe 选择器链（`>>` 串联），
 * 不是元素选择器，所以不挂元素拾取按钮；拾取 iframe 内元素时由拾取器自动回填。
 */
const FRAME_FIELD: NodeFieldSpec = {
  key: 'frameSelector',
  label: '所在 iframe',
  kind: 'text',
  placeholder: '#amzv-web',
  hint: '留空 = 主页面（运行时也会自动识别 iframe 归属）。可直接在页面里拾取 iframe 内元素自动回填；嵌套用 >> 串联，如 #outer >> #inner'
}

export const NODE_SPECS: NodeSpec[] = [
  {
    type: 'datasource.read',
    label: '数据源读取',
    group: 'datasource',
    icon: 'database',
    description: '从数据连接器读取数据（本地文件 / API / SQLite / MySQL），输出到 data 端口',
    /**
     * 数据加工流与请求流可用：作为流程起点把外部数据喂进 DAG；
     * 页面流以浏览器操作为主，刻意不开放（避免面板噪音）。
     */
    supportedIn: ['script', 'http'],
    inputs: [],
    outputs: [{ key: 'data', label: '数据', dataType: 'any' }],
    defaultConfig: { dataSourceId: '', maxRows: 0 },
    fields: [
      {
        key: 'dataSourceId',
        label: '数据源',
        kind: 'datasource',
        required: true,
        hint: '在「数据源」页面管理连接器'
      },
      { key: 'maxRows', label: '最多读取行数', kind: 'number', hint: '0 = 不限制' }
    ]
  },
  {
    type: 'script.js',
    label: 'JS 数据加工',
    group: 'script',
    icon: 'code',
    description: '在沙盒中运行 JavaScript，读取 input 与内置数据源，返回加工后的数据',
    supportedIn: ['script'],
    inputs: ANY_IN,
    outputs: [{ key: 'result', label: '返回值', dataType: 'any' }],
    defaultConfig: {
      code: '// input 为上一步数据；配置了数据源时 source 即读取结果\n// return 的值会传给下一步\n\nreturn {\n  received: input,\n  rows: source,\n  ok: true\n}',
      timeoutMs: 10000,
      memoryMb: 512,
      dataSourceId: '',
      maxRows: 0
    },
    fields: [
      {
        key: 'code',
        label: '脚本',
        kind: 'code',
        required: true,
        hint: '可用变量：input（上游数据）、source（数据源读取结果）；通过 return 输出'
      },
      // 数据源属于加工节点的一部分，不再单独建节点
      {
        key: 'dataSourceId',
        label: '数据源',
        kind: 'datasource',
        hint: '可选：读取结果在脚本里通过 source 访问'
      },
      { key: 'maxRows', label: '最多读取行数', kind: 'number', hint: '0 = 不限制' },
      { key: 'timeoutMs', label: '超时（毫秒）', kind: 'number', hint: '默认 10000' },
      {
        key: 'memoryMb',
        label: '内存上限（MB）',
        kind: 'number',
        hint: '0 = 不限制；输入数据或运行增量超过该值时节点失败'
      }
    ]
  },
  {
    type: 'http.request',
    label: 'HTTP 请求',
    group: 'http',
    icon: 'arrow-right-arrow-left',
    description: '发起一次 HTTP 请求并输出响应数据（Query / Header / 输出映射在 M5 请求编辑器中编辑）',
    supportedIn: ['http'],
    inputs: ANY_IN,
    outputs: [
      { key: 'status', label: '状态码', dataType: 'number' },
      { key: 'body', label: '响应体', dataType: 'any' },
      { key: 'headers', label: '响应头', dataType: 'object' },
      { key: 'cookies', label: 'Cookie', dataType: 'array' },
      { key: 'raw', label: '原始文本', dataType: 'string' },
      // file 输出仅在节点配置开启「保存到文件」时有值：{ path, fileName, sizeBytes }
      { key: 'file', label: '保存的文件', dataType: 'file' }
    ],
    defaultConfig: {
      method: 'GET',
      url: 'https://',
      headers: [],
      query: [],
      bodyType: 'json',
      body: '',
      timeoutMs: 30000,
      followRedirect: true,
      proxy: '',
      failOnError: true,
      outputMappings: [],
      preRequestScript: '',
      postResponseScript: '',
      saveToFile: false,
      saveFileName: ''
    },
    // 注意：headers / query / outputMappings 是数组型配置，通用字段渲染器只能表达标量，
    // 硬塞进 fields 会渲染成 [object Object]。它们由 M5 请求编辑器的行编辑器承载。
    fields: [
      {
        key: 'method',
        label: '方法',
        kind: 'select',
        options: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].map((m) => ({
          value: m,
          label: m
        }))
      },
      {
        key: 'url',
        label: 'URL',
        kind: 'text',
        required: true,
        placeholder: 'https://api.example.com/items'
      },
      {
        key: 'bodyType',
        label: 'Body 类型',
        kind: 'select',
        options: [
          { value: 'none', label: '无' },
          { value: 'json', label: 'JSON' },
          { value: 'form', label: '表单' },
          { value: 'raw', label: '原文' },
          { value: 'binary', label: '二进制文件' }
        ]
      },
      {
        key: 'body',
        label: 'Body',
        kind: 'textarea',
        hint: 'JSON / 表单 / 原文为文本内容；二进制文件填本地绝对路径'
      },
      { key: 'timeoutMs', label: '超时（毫秒）', kind: 'number' },
      { key: 'followRedirect', label: '跟随重定向', kind: 'boolean' },
      { key: 'proxy', label: '代理', kind: 'text', placeholder: 'http://127.0.0.1:7890', hint: '留空即直连' },
      { key: 'failOnError', label: '非 2xx 视为失败', kind: 'boolean' },
      {
        key: 'preRequestScript',
        label: '请求前脚本',
        kind: 'code',
        hint: 'input.request = { method, url, headers, body }；return 的对象可改写请求'
      },
      {
        key: 'postResponseScript',
        label: '响应后脚本',
        kind: 'code',
        hint: 'input.response = { status, headers, body, raw, cookies }；return 的对象合并进输出'
      }
    ]
  },
  {
    type: 'browser.goto',
    label: '打开页面',
    group: 'browser',
    icon: 'globe',
    description: '导航到指定 URL',
    supportedIn: ['page'],
    inputs: ANY_IN,
    outputs: [{ key: 'url', label: '最终 URL', dataType: 'string' }],
    defaultConfig: { url: 'https://', waitUntil: 'domcontentloaded' },
    fields: [
      {
        key: 'url',
        label: 'URL',
        kind: 'text',
        required: true,
        hint: '支持 {{input.xxx}} 注入上游数据'
      },
      {
        key: 'waitUntil',
        label: '等待策略',
        kind: 'select',
        options: [
          { value: 'domcontentloaded', label: 'DOMContentLoaded' },
          { value: 'load', label: 'Load' },
          { value: 'networkidle', label: 'Network Idle' }
        ]
      }
    ]
  },
  {
    type: 'browser.click',
    label: '点击',
    group: 'browser',
    icon: 'bullseye',
    description: '点击匹配的元素',
    supportedIn: ['page'],
    inputs: ANY_IN,
    outputs: [{ key: 'clicked', label: '已点击', dataType: 'boolean' }],
    defaultConfig: {
      selector: '',
      frameSelector: '',
      button: 'left',
      clickCount: 1,
      timeoutMs: 15000
    },
    fields: [
      {
        key: 'selector',
        label: '选择器',
        kind: 'selector',
        required: true,
        hint: 'Playwright 选择器引擎语法，由元素拾取自动生成'
      },
      FRAME_FIELD,
      {
        key: 'button',
        label: '按键',
        kind: 'select',
        options: [
          { value: 'left', label: '左键' },
          { value: 'right', label: '右键' },
          { value: 'middle', label: '中键' }
        ]
      },
      { key: 'clickCount', label: '点击次数', kind: 'number' },
      { key: 'timeoutMs', label: '超时（毫秒）', kind: 'number' }
    ]
  },
  {
    type: 'browser.fill',
    label: '填充',
    group: 'browser',
    icon: 'pencil',
    description: '向输入框填入内容',
    supportedIn: ['page'],
    inputs: ANY_IN,
    outputs: [{ key: 'value', label: '填入值', dataType: 'string' }],
    defaultConfig: { selector: '', frameSelector: '', value: '', timeoutMs: 15000 },
    fields: [
      {
        key: 'selector',
        label: '选择器',
        kind: 'selector',
        required: true,
        hint: 'Playwright 选择器引擎语法，由元素拾取自动生成'
      },
      FRAME_FIELD,
      {
        key: 'value',
        label: '内容',
        kind: 'textarea',
        required: true,
        hint: '支持 {{input.xxx}} 注入上游数据'
      },
      { key: 'timeoutMs', label: '超时（毫秒）', kind: 'number' }
    ]
  },
  {
    type: 'browser.hover',
    label: '悬停',
    group: 'browser',
    icon: 'eye-dropper',
    description: '将鼠标移到元素上',
    supportedIn: ['page'],
    inputs: ANY_IN,
    outputs: [{ key: 'hovered', label: '已悬停', dataType: 'boolean' }],
    defaultConfig: { selector: '', frameSelector: '', timeoutMs: 15000 },
    fields: [
      { key: 'selector', label: '选择器', kind: 'selector', required: true },
      FRAME_FIELD,
      { key: 'timeoutMs', label: '超时（毫秒）', kind: 'number' }
    ]
  },
  {
    type: 'browser.wait',
    label: '等待',
    group: 'browser',
    icon: 'stopwatch',
    description: '等待元素出现或固定时长',
    supportedIn: ['page'],
    inputs: ANY_IN,
    outputs: [{ key: 'waited', label: '已等待', dataType: 'boolean' }],
    defaultConfig: { mode: 'selector', selector: '', frameSelector: '', timeoutMs: 15000 },
    fields: [
      {
        key: 'mode',
        label: '等待方式',
        kind: 'select',
        options: [
          { value: 'selector', label: '等待元素可见' },
          { value: 'timeout', label: '固定时长' }
        ]
      },
      { key: 'selector', label: '选择器', kind: 'selector' },
      FRAME_FIELD,
      { key: 'timeoutMs', label: '时长/超时（毫秒）', kind: 'number' }
    ]
  },
  {
    type: 'browser.check',
    label: '检测状态',
    group: 'browser',
    icon: 'eye',
    description:
      '检测元素 / 文本 / Cookie / URL 是否满足条件，输出布尔值；不满足不算失败，可直接接「条件分支」',
    supportedIn: ['page'],
    inputs: ANY_IN,
    outputs: [
      { key: 'ok', label: '是否满足', dataType: 'boolean' },
      { key: 'detail', label: '检测详情', dataType: 'string' }
    ],
    defaultConfig: { mode: 'visible', selector: '', frameSelector: '', value: '', timeoutMs: 3000 },
    fields: [
      {
        key: 'mode',
        label: '检测方式',
        kind: 'select',
        options: [
          { value: 'visible', label: '元素可见' },
          { value: 'text', label: '元素文本包含' },
          { value: 'cookie', label: '存在 Cookie' },
          { value: 'url', label: 'URL 匹配' }
        ]
      },
      {
        key: 'selector',
        label: '选择器',
        kind: 'selector',
        hint: '元素类模式使用。判断登录态请选「登录后才出现」的元素（头像 / 退出按钮）'
      },
      FRAME_FIELD,
      {
        key: 'value',
        label: 'Cookie 名 / 文本 / URL 片段',
        kind: 'text',
        hint: '按检测方式二选一：Cookie 模式填名字，文本模式填要包含的文字，URL 模式填片段'
      },
      {
        key: 'timeoutMs',
        label: '检测超时（毫秒）',
        kind: 'number',
        hint: '默认 3000。检测是快速回答，不该等满默认操作超时'
      }
    ]
  },
  {
    type: 'browser.auth',
    label: '登录状态检测',
    group: 'browser',
    icon: 'eye',
    description: '用登录网址或登录标记元素判断凭证是否有效，按「有凭证 / 无凭证」两个出口分流，并按间隔刷新登录态快照',
    /**
     * 依赖工作流绑定的凭证与已打开的浏览器会话，因此只在页面工作流开放。
     * 两个出口是真正的控制流分支（走 `__active`），不是布尔值传参。
     */
    supportedIn: ['page'],
    inputs: ANY_IN,
    outputs: [
      { key: 'authed', label: '有凭证', dataType: 'any' },
      { key: 'guest', label: '无凭证', dataType: 'any' }
    ],
    defaultConfig: {
      loginUrl: '',
      refreshMinutes: 0,
      checkSelector: '',
      frameSelector: '',
      loginPathPattern: 'login',
      keepAliveUrl: '',
      timeoutMs: 5000
    },
    fields: [
      {
        key: 'loginUrl',
        label: '登录网址',
        kind: 'text',
        placeholder: 'https://example.com/login',
        hint: '最可靠的判定方式：打开该地址，被重定向走 = 有凭证，仍停在登录页 = 无凭证。注意会改变当前页面（无凭证分支正好从登录页继续）'
      },
      {
        key: 'refreshMinutes',
        label: '凭证刷新间隔（分钟）',
        kind: 'number',
        hint: '登录态快照超过该间隔才重新保存；0 = 每次运行都刷新。刷新即把当前最新 Cookie 落盘，等于延长快照有效期'
      },
      {
        key: 'checkSelector',
        label: '登录标记元素',
        kind: 'text',
        placeholder: '#user-avatar',
        hint: '登录后才出现的元素（头像 / 退出按钮）。用于二次确认；留空则按登录网址重定向 / 快照判定'
      },
      FRAME_FIELD,
      {
        key: 'loginPathPattern',
        label: '登录页特征片段',
        kind: 'text',
        placeholder: 'login',
        hint: '最终 URL 含该片段即视为未登录。用于识别「被 302 踢到登录页」的情况，默认 login'
      },
      {
        key: 'keepAliveUrl',
        label: '保活地址',
        kind: 'text',
        placeholder: 'https://example.com/home',
        hint: '可选。刷新前先访问该地址，让站点自己续期 Cookie；填写后后续节点从该页开始'
      },
      { key: 'timeoutMs', label: '检测超时（毫秒）', kind: 'number' }
    ]
  },
  {
    type: 'browser.extract',
    label: '提取数据',
    group: 'browser',
    icon: 'comment',
    description: '从元素读取文本 / 输入值 / 属性',
    supportedIn: ['page'],
    inputs: ANY_IN,
    outputs: [{ key: 'value', label: '提取值', dataType: 'any' }],
    defaultConfig: {
      selector: '',
      frameSelector: '',
      mode: 'text',
      attribute: '',
      multiple: false,
      timeoutMs: 15000
    },
    fields: [
      { key: 'selector', label: '选择器', kind: 'selector', required: true },
      FRAME_FIELD,
      {
        key: 'mode',
        label: '提取内容',
        kind: 'select',
        options: [
          { value: 'text', label: '文本' },
          { value: 'html', label: 'innerHTML' },
          { value: 'value', label: '输入值' },
          { value: 'attribute', label: '属性' }
        ]
      },
      { key: 'attribute', label: '属性名', kind: 'text', hint: '仅“属性”模式需要，如 href' },
      { key: 'multiple', label: '匹配全部元素', kind: 'boolean' },
      { key: 'timeoutMs', label: '超时（毫秒）', kind: 'number' }
    ]
  },
  {
    type: 'browser.screenshot',
    label: '截图',
    group: 'browser',
    icon: 'camera',
    description: '保存页面或元素截图',
    supportedIn: ['page'],
    inputs: ANY_IN,
    outputs: [{ key: 'path', label: '文件路径', dataType: 'file' }],
    defaultConfig: { selector: '', frameSelector: '', fullPage: false },
    fields: [
      { key: 'selector', label: '选择器（留空为整页）', kind: 'selector' },
      FRAME_FIELD,
      { key: 'fullPage', label: '整页截图', kind: 'boolean' }
    ]
  },
  {
    type: 'browser.download',
    label: '下载文件',
    group: 'browser',
    icon: 'download',
    description: '触发下载并等待文件落盘',
    supportedIn: ['page'],
    inputs: ANY_IN,
    outputs: [{ key: 'path', label: '文件路径', dataType: 'file' }],
    defaultConfig: { selector: '', frameSelector: '', timeoutMs: 60000 },
    fields: [
      { key: 'selector', label: '触发元素选择器', kind: 'selector', required: true },
      FRAME_FIELD,
      { key: 'timeoutMs', label: '超时（毫秒）', kind: 'number' }
    ]
  },
  {
    type: 'browser.upload',
    label: '上传文件',
    group: 'browser',
    icon: 'upload',
    description: '把本地文件填入页面的 <input type="file">（M7 上传类）',
    supportedIn: ['page'],
    inputs: ANY_IN,
    outputs: [{ key: 'path', label: '文件路径', dataType: 'file' }],
    defaultConfig: { selector: 'input[type=file]', frameSelector: '', filePath: '', timeoutMs: 30000 },
    fields: [
      {
        key: 'selector',
        label: '文件输入框选择器',
        kind: 'selector',
        required: true,
        hint: '必须是 <input type="file">；隐藏的输入框也能直接 setInputFiles'
      },
      FRAME_FIELD,
      {
        key: 'filePath',
        label: '本地文件',
        kind: 'file',
        required: true,
        hint: '绝对路径；多个文件用换行分隔。支持 {{input.xxx}} 注入'
      },
      { key: 'timeoutMs', label: '超时（毫秒）', kind: 'number' }
    ]
  },
  {
    type: 'flow.branch',
    label: '条件分支',
    group: 'flow',
    icon: 'share-alt',
    description: '按表达式结果把数据送往「满足 / 不满足」两个出口，未命中的分支整体跳过',
    /**
     * 只在页面工作流开放：它的画布已支持手动接线，能把两个出口分别接到不同下游。
     * 请求流 / 加工流的画布仍是只读串联，开放了也配不出分支。
     */
    supportedIn: ['page'],
    inputs: ANY_IN,
    outputs: [
      { key: 'true', label: '满足', dataType: 'any' },
      { key: 'false', label: '不满足', dataType: 'any' }
    ],
    defaultConfig: { expression: 'input?.ok === true', timeoutMs: 5000 },
    fields: [
      {
        key: 'expression',
        label: '条件表达式',
        kind: 'text',
        required: true,
        hint: '可用变量：input（上游数据）。结果为真走「满足」出口，否则走「不满足」'
      },
      { key: 'timeoutMs', label: '求值超时（毫秒）', kind: 'number', hint: '默认 5000' }
    ]
  },
  {
    type: 'flow.loop',
    label: '循环',
    group: 'flow',
    icon: 'sync',
    description: '对输入数组逐项执行「循环体」子图，全部跑完后从「完成」出口输出汇总结果',
    supportedIn: ['page'],
    inputs: ANY_IN,
    outputs: [
      { key: 'each', label: '循环体', dataType: 'any' },
      { key: 'done', label: '完成', dataType: 'any' }
    ],
    defaultConfig: { items: 'input', maxIterations: 100, continueOnError: false },
    fields: [
      {
        key: 'items',
        label: '数组表达式',
        kind: 'text',
        required: true,
        hint: '可用变量：input（上游数据）。结果必须是数组，例如 input.list'
      },
      { key: 'maxIterations', label: '最大迭代次数', kind: 'number', hint: '默认 100，超出直接报错' },
      {
        key: 'continueOnError',
        label: '单次失败继续',
        kind: 'boolean',
        hint: '关闭时任意一次迭代失败即终止整个循环'
      }
    ]
  },
  {
    type: 'flow.workflow',
    label: '工作流引用',
    group: 'flow',
    icon: 'th-large',
    description: '在项目画布中引用一条工作流（页面 / 请求 / 加工），由编排服务装配执行',
    /**
     * 注意：`supportedIn: []` 是刻意的 —— 这个节点只存在于项目编排画布，
     * 不允许出现在 M4/M5/M8 三个工作流编辑器的节点面板里（否则会造出「工作流套工作流」的递归引用）。
     */
    supportedIn: [],
    inputs: ANY_IN,
    outputs: [{ key: 'result', label: '结果', dataType: 'any' }],
    defaultConfig: { workflowId: '', versionId: null },
    fields: []
  }
]

export const NODE_SPEC_MAP: Record<string, NodeSpec> = Object.fromEntries(
  NODE_SPECS.map((spec) => [spec.type, spec])
)

export function getNodeSpec(type: string): NodeSpec | undefined {
  return NODE_SPEC_MAP[type]
}

export function createNodeFromSpec(
  type: string,
  position: { x: number; y: number }
): {
  id: string
  type: string
  name: string
  config: Record<string, unknown>
  inputs: PortDef[]
  outputs: PortDef[]
  position: { x: number; y: number }
} {
  const spec = getNodeSpec(type)
  if (!spec) throw new Error(`未知节点类型：${type}`)
  return {
    id: `${type.replace(/\W/g, '_')}_${Math.random().toString(36).slice(2, 9)}`,
    type: spec.type,
    name: spec.label,
    config: structuredClone(spec.defaultConfig),
    inputs: structuredClone(spec.inputs),
    outputs: structuredClone(spec.outputs),
    position
  }
}

export const NODE_GROUP_LABEL: Record<NodeGroup, string> = {
  script: '数据加工',
  http: '数据请求',
  browser: '页面操作',
  flow: '流程控制',
  datasource: '数据源'
}
