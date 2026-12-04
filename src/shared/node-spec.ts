/**
 * 节点规范（Node Schema）—— 引擎、编辑器、源码生成共用的元数据。
 * 新增节点类型 = 在 NODE_SPECS 注册 + 在引擎注册对应执行器，引擎本身无需改动。
 */
import type { PortDef, WorkflowType } from './types'

export type NodeGroup = 'script' | 'http' | 'browser' | 'flow' | 'datasource' | 'render' | 'custom' | 'manual' | 'ai'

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
  | 'image'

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

/**
 * 元素序号（nth）：同一选择器命中多个元素时按 0 基序号取第 N 个。
 * 典型场景：页面把「订单信息」与「操作区」拆成两个平行块，任何选择器都无法跨容器
 * 按内容联动 —— 循环体里先用脚本按 $item.orderNo 在左侧行文本里算出行号，这里填
 * {{run.rowNo}}；两块顺序恰好一致时也可直接用迭代下标 {{run.__index}}。
 */
const NTH_FIELD: NodeFieldSpec = {
  key: 'nth',
  label: '元素序号（第 N 个）',
  kind: 'text',
  placeholder: '{{run.rowNo}}',
  hint: '可选，留空 = 第一个。0 基序号，支持 {{run.xxx}}：循环体里配合脚本输出的行号，或迭代下标 __index 做左右两块的行号联动'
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
    description: '在沙盒中运行 JavaScript，读取 input 与内置数据源；可 await fetch(url) 发起请求、await html2png(html) 内建截图，返回加工后的数据与图片',
    supportedIn: ['script'],
    inputs: ANY_IN,
    outputs: [{ key: 'result', label: '返回值', dataType: 'any' }],
    defaultConfig: {
      code: '// input 为工作流直接的上游数据（全局，循环体内不变）；run 为循环体内部上游的数据（最近一跳，循环体首节点是当前迭代项）\n// 配置了数据源时 source 即读取结果；$item 仅循环体内有值（当前迭代项）\n// return 的值会传给下一步\n// 内建 API：const res = await fetch(url, { method, headers, body }) → { ok, status, headers, json(), text() }\n// 内建截图：const png = await html2png(html, { width: 1280, scale: 2 }) → { image, path, width, height }\n\nreturn {\n  received: input,\n  rows: source,\n  ok: true\n}',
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
        hint: '数据根：input（工作流直接的上游数据，全局，循环体内不变）、run（循环体内部上游的数据，最近一跳；循环体首节点为当前迭代项）、source（数据源读取结果）；通过 return 输出'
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
        hint: 'input.request = { method, url, headers, body }（input 为工作流直接的上游数据）；return 的对象可改写请求'
      },
      {
        key: 'postResponseScript',
        label: '响应后脚本',
        kind: 'code',
        hint: 'input.response = { status, headers, body, raw, cookies }（input 为工作流直接的上游数据）；return 的对象合并进输出'
      }
    ]
  },
  {
    type: 'ai.chat',
    label: 'AI 调用',
    group: 'ai',
    icon: 'comment',
    description:
      '运行中途调用大模型：把上游数据交给 AI 摘要 / 分类 / 抽取 / 判断，回答文本经 content 端口流向下游',
    supportedIn: ['page'],
    inputs: ANY_IN,
    outputs: [
      { key: 'content', label: '回答', dataType: 'string' },
      { key: 'model', label: '模型', dataType: 'string' },
      { key: 'usage', label: '用量', dataType: 'object' }
    ],
    defaultConfig: {
      system: '',
      prompt: '',
      model: '',
      temperature: 0.3,
      timeoutMs: 120000
    },
    fields: [
      {
        key: 'system',
        label: '系统提示',
        kind: 'textarea',
        placeholder: '你是一个数据整理助手…',
        hint: '设定角色与输出要求；留空则不发送系统消息'
      },
      {
        key: 'prompt',
        label: '提示词',
        kind: 'textarea',
        required: true,
        placeholder: '总结以下内容，输出一句话：{{run.body}}',
        hint: '支持 {{run.xxx}}（内部上游）/ {{input.xxx}}（工作流直接上游）/ {{env.KEY}}（环境变量）注入'
      },
      {
        key: 'model',
        label: '模型',
        kind: 'text',
        placeholder: '留空跟随设置默认（支持自动故障转移）'
      },
      { key: 'temperature', label: '温度', kind: 'number', hint: '0~2，越低越稳定；抽取类任务建议 0~0.3' },
      { key: 'timeoutMs', label: '超时（毫秒）', kind: 'number', hint: '单次请求超时，推理型模型建议放宽' }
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
        hint: '支持 {{run.xxx}} 引用内部上游数据'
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
        hint: 'Playwright 选择器引擎语法；支持 {{run.xxx}} 引用内部上游数据（如 div.row:has-text("{{run.orderNo}}")）。拾取时会附带备用候选，运行期失效自动逐级降级'
      },
      FRAME_FIELD,
      NTH_FIELD,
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
        hint: 'Playwright 选择器引擎语法；支持 {{run.xxx}} 引用内部上游数据（如 div.row:has-text("{{run.orderNo}}")）。拾取时会附带备用候选，运行期失效自动逐级降级'
      },
      FRAME_FIELD,
      NTH_FIELD,
      {
        key: 'value',
        label: '内容',
        kind: 'textarea',
        required: true,
        hint: '支持 {{run.xxx}} 引用内部上游数据'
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
      {
        key: 'selector',
        label: '选择器',
        kind: 'selector',
        required: true,
        hint: '支持 {{run.xxx}} 引用内部上游数据（按上游数据定位元素）'
      },
      FRAME_FIELD,
      NTH_FIELD,
      { key: 'timeoutMs', label: '超时（毫秒）', kind: 'number' }
    ]
  },
  {
    type: 'browser.wait',
    label: '等待',
    group: 'browser',
    icon: 'stopwatch',
    description: '等待元素出现 / 消失，或固定时长',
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
          { value: 'hidden', label: '等待元素消失' },
          { value: 'timeout', label: '固定时长' }
        ]
      },
      {
        key: 'selector',
        label: '选择器',
        kind: 'selector',
        hint: '支持 {{run.xxx}} 引用内部上游数据（如表格行 div.row:has-text("{{run.orderNo}}")）'
      },
      FRAME_FIELD,
      NTH_FIELD,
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
        hint: '元素类模式使用。判断登录态请选「登录后才出现」的元素（头像 / 退出按钮）。支持 {{run.xxx}} 注入'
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
    type: 'browser.exists',
    label: '元素存在判断',
    group: 'browser',
    icon: 'eye',
    description: '判断拾取的元素是否存在，按「存在 / 不存在」两个出口分流；元素不存在不算失败',
    supportedIn: ['page'],
    inputs: ANY_IN,
    outputs: [
      { key: 'yes', label: '存在', dataType: 'any' },
      { key: 'no', label: '不存在', dataType: 'any' }
    ],
    defaultConfig: { selector: '', frameSelector: '', timeoutMs: 3000 },
    fields: [
      {
        key: 'selector',
        label: '选择器',
        kind: 'selector',
        hint: '支持拾取结果，也支持 {{run.xxx}} 引用上游数据'
      },
      FRAME_FIELD,
      NTH_FIELD,
      {
        key: 'timeoutMs',
        label: '检测超时（毫秒）',
        kind: 'number',
        hint: '默认 3000。判断存在是快速回答，不该等满默认操作超时'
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
      {
        key: 'selector',
        label: '选择器',
        kind: 'selector',
        required: true,
        hint: '支持 {{run.xxx}} 引用内部上游数据（按上游数据定位元素）'
      },
      FRAME_FIELD,
      NTH_FIELD,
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
      NTH_FIELD,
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
      NTH_FIELD,
      { key: 'timeoutMs', label: '超时（毫秒）', kind: 'number' }
    ]
  },
  {
    type: 'browser.upload',
    label: '上传文件',
    group: 'browser',
    icon: 'upload',
    description: '把文件填入页面的 <input type="file">：本地路径或上游给的文件内容（M7 上传类）',
    supportedIn: ['page'],
    inputs: ANY_IN,
    outputs: [
      { key: 'path', label: '文件路径', dataType: 'file' },
      { key: 'name', label: '文件名', dataType: 'string' }
    ],
    defaultConfig: {
      selector: 'input[type=file]',
      frameSelector: '',
      filePath: '',
      fileName: '',
      fileBase64: '',
      timeoutMs: 30000
    },
    fields: [
      {
        key: 'selector',
        label: '文件输入框选择器',
        kind: 'selector',
        required: true,
        hint: '必须是 <input type="file">；隐藏的输入框也能直接 setInputFiles。支持 {{run.xxx}} 注入'
      },
      FRAME_FIELD,
      NTH_FIELD,
      {
        key: 'filePath',
        label: '本地文件',
        kind: 'file',
        hint: '绝对路径；多个文件用换行分隔。支持 {{run.xxx}} 注入。与「文件内容」二选一'
      },
      {
        key: 'fileBase64',
        label: '文件内容（base64）',
        kind: 'textarea',
        hint: '上游直接给文件字节时用这个：支持 {{run.imageBase64}}，可带 data:image/png;base64, 前缀。与「本地文件」二选一'
      },
      {
        key: 'fileName',
        label: '上传后的文件名',
        kind: 'text',
        placeholder: '{{run.orderNo}}.png',
        hint: '仅内联内容使用。页面上显示的文件名就是它（常被用来断言上传成功），支持 {{run.xxx}}；留空按内容类型生成'
      },
      { key: 'timeoutMs', label: '超时（毫秒）', kind: 'number' }
    ]
  },
  {
    type: 'manual.confirm',
    label: '人工介入',
    group: 'manual',
    icon: 'comment',
    description: '挂起流程等待人工处理（验证码 / 风控 / 人工检查），确认或拒绝后继续',
    supportedIn: ['page', 'http', 'script'],
    inputs: ANY_IN,
    outputs: [
      { key: 'confirm', label: '确认', dataType: 'any' },
      { key: 'reject', label: '拒绝', dataType: 'any' }
    ],
    defaultConfig: {
      prompt: '请处理页面上的验证码 / 风控弹窗，完成后确认继续',
      timeoutMinutes: 30,
      requireNote: false
    },
    fields: [
      {
        key: 'prompt',
        label: '提示文案',
        kind: 'textarea',
        required: true,
        hint: '运行时展示给处理人的说明'
      },
      { key: 'timeoutMinutes', label: '等待上限（分钟）', kind: 'number', hint: '0 = 不限时；超时按「拒绝」出口继续' },
      { key: 'requireNote', label: '确认时须填备注', kind: 'boolean' }
    ]
  },
  {
    type: 'flow.vars',
    label: '设置变量',
    group: 'flow',
    icon: 'database',
    description: '把上游数据与页面数据合并进运行变量表，后续任意节点用 {{vars.键名}} 引用',
    /**
     * 只在页面工作流开放：变量节点的价值是「让页面数据活过多跳」，
     * 而请求流 / 加工流的画布不支持手工接线（节点类型固定、顺序执行），
     * 它们的数据靠上一节点的输入端口逐跳传递已经够用。
     */
    supportedIn: ['page'],
    inputs: ANY_IN,
    outputs: [
      { key: 'values', label: '本次设置的变量', dataType: 'object' },
      { key: 'vars', label: '全部变量', dataType: 'object' }
    ],
    defaultConfig: {
      payload: 'orderNo={{run.orderNo}}\npageStatus={{run.value}}'
    },
    fields: [
      {
        key: 'payload',
        label: '变量内容',
        kind: 'code',
        required: true,
        placeholder: 'orderNo={{run.orderNo}}',
        hint: '两种写法：每行一个「键=值」，或整段写成一个 JSON 对象。值里的 {{run.x}} / {{vars.x}} / {{env.X}} 会被替换；某个值只由一个占位符构成时保留原始类型（数组 / 对象 / 数字不会变成字符串）。同名键覆盖、其余变量保留。后续节点在文本字段里写 {{vars.键名}}，条件分支 / 循环的表达式里直接写 vars.键名'
      }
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
    defaultConfig: { expression: 'run?.ok === true', timeoutMs: 5000 },
    fields: [
      {
        key: 'expression',
        label: '条件表达式',
        kind: 'text',
        required: true,
        hint: '数据根：input（工作流直接的上游数据，全局，循环体内不变）、run（循环体内部上游的数据，最近一跳）、vars（「设置变量」写入的变量表）。结果为真走「满足」出口，否则走「不满足」'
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
    defaultConfig: { items: 'run', maxIterations: 100, continueOnError: false },
    fields: [
      {
        key: 'items',
        label: '数组表达式',
        kind: 'text',
        required: true,
        hint: '数据根：run（循环体内部上游的数据，最近一跳；循环体首节点为当前迭代项）、input（工作流直接的上游数据，全局，循环体内不变）、vars（「设置变量」写入的变量表）。结果必须是数组，例如 run.list'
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
  },
  {
    type: 'render.html2png',
    label: 'HTML 转图片',
    group: 'render',
    icon: 'image',
    description: '把 HTML 离屏渲染为 PNG 图片（配合 JS 数据加工产出的 HTML 使用）',
    /**
     * 三种工作流都可用：脚本流（配合 JS 加工节点出报告图）是主场景；
     * 页面流可截取提取到的 HTML 片段；请求流可把响应 HTML 转成图片。
     */
    supportedIn: ['script', 'http', 'page'],
    inputs: ANY_IN,
    outputs: [
      { key: 'image', label: '图片 DataURL', dataType: 'string' },
      { key: 'path', label: '图片文件', dataType: 'file' }
    ],
    defaultConfig: { html: '', width: 1280, scale: 2, background: '#ffffff' },
    fields: [
      {
        key: 'html',
        label: 'HTML 内容',
        kind: 'textarea',
        placeholder: '留空 = 使用上游输入',
        hint: '留空时自动取上游输入：HTML 字符串、{ html } 或 JS 加工节点的 { res: { html } } 均可；填完整 HTML 文档时背景色字段不生效（以文档自身样式为准）'
      },
      { key: 'width', label: '视口宽度（px）', kind: 'number', hint: '100~8000，内容按此宽度排版' },
      { key: 'scale', label: '缩放倍数', kind: 'number', hint: '1~4，2 = 2 倍高清输出' },
      { key: 'background', label: '背景色', kind: 'text', placeholder: '#ffffff', hint: 'HTML 为片段时作为页面底色' }
    ]
  }
]

export const NODE_SPEC_MAP: Record<string, NodeSpec> = Object.fromEntries(
  NODE_SPECS.map((spec) => [spec.type, spec])
)

export function getNodeSpec(type: string): NodeSpec | undefined {
  // 自定义节点优先：用户删除/重建同名内建类型的场景不存在（前缀隔离），但顺序统一放前面更直观
  return customSpecs.get(type) ?? NODE_SPEC_MAP[type]
}

/** 全量节点规格（内建 + 已注册的自定义节点），palette 与校验共用 */
export function allNodeSpecs(): NodeSpec[] {
  return [...NODE_SPECS, ...customSpecs.values()]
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
  datasource: '数据源',
  render: '渲染',
  custom: '自定义',
  manual: '人工',
  ai: 'AI'
}

/* ---------------- 自定义节点（P2 开放）：用户在沙盒语义里定义的可复用节点 ---------------- */

/**
 * 自定义节点的参数字段。
 *
 * 运行时语义：字段值平铺存在节点 `config` 里（与内建节点一致），执行器把
 * config 中除保留字段（timeoutMs / memoryMb）外的全部键打包成沙盒变量
 * `params` 传给脚本 —— 因此 key 必须避开保留字段，且是合法标识符。
 */
export interface CustomNodeFieldDef {
  key: string
  label: string
  kind: 'text' | 'textarea' | 'number' | 'boolean'
  defaultValue?: string | number | boolean
  hint?: string
  required?: boolean
}

export interface CustomNodeDef {
  id: string
  name: string
  description: string
  icon: NodeIconName
  /**
   * 沙盒脚本，语义与 script.js 一致：可用 `input`（上游数据）、`params`（节点
   * 配置参数）、`await html2png(...)`；`return` 的值即输出端口 `result`。
   */
  script: string
  timeoutMs: number
  memoryMb: number
  supportedIn: WorkflowType[]
  fields: CustomNodeFieldDef[]
  createdAt: string
  updatedAt: string
}

/** 自定义节点 type 前缀：`custom.<id>`，与内建类型彻底隔离 */
export const CUSTOM_NODE_PREFIX = 'custom.'

export function customNodeType(id: string): string {
  return `${CUSTOM_NODE_PREFIX}${id}`
}

export function isCustomNodeType(type: string): boolean {
  return type.startsWith(CUSTOM_NODE_PREFIX)
}

/** 执行器把 config 里这些键当作运行控制，不进 params */
export const CUSTOM_NODE_RESERVED_KEYS = ['timeoutMs', 'memoryMb'] as const

function defaultFieldValue(field: CustomNodeFieldDef): string | number | boolean {
  if (field.defaultValue !== undefined) return field.defaultValue
  if (field.kind === 'number') return 0
  if (field.kind === 'boolean') return false
  return ''
}

/** 用户定义 → 节点规格（palette / 配置面板 / 引擎元数据共用同一份转换） */
export function defToSpec(def: CustomNodeDef): NodeSpec {
  return {
    type: customNodeType(def.id),
    label: def.name,
    group: 'custom',
    icon: def.icon,
    description: def.description,
    supportedIn: def.supportedIn,
    inputs: ANY_IN,
    outputs: [{ key: 'result', label: '返回值', dataType: 'any' }],
    defaultConfig: {
      ...Object.fromEntries(def.fields.map((field) => [field.key, defaultFieldValue(field)])),
      timeoutMs: def.timeoutMs,
      memoryMb: def.memoryMb
    },
    fields: def.fields.map((field) => ({
      key: field.key,
      label: field.label,
      kind: field.kind,
      hint: field.hint,
      required: field.required
    }))
  }
}

/**
 * 自定义节点规格注册表（模块级单例，渲染进程全局生效）。
 * 存储层（SQLite）持久化定义；启动时与 CRUD 后由 store 调 register 同步进来，
 * palette、NodeConfigPanel 的 getNodeSpec 因此无需感知存储。
 */
const customSpecs = new Map<string, NodeSpec>()

export function registerCustomNodeSpecs(defs: CustomNodeDef[]): void {
  customSpecs.clear()
  for (const def of defs) customSpecs.set(customNodeType(def.id), defToSpec(def))
}

export function listCustomNodeTypes(): string[] {
  return [...customSpecs.keys()]
}
