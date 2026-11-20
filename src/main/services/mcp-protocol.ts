/**
 * MCP（Model Context Protocol）协议层 —— 纯实现，零 Electron / 零依赖导入。
 *
 * 只负责 JSON-RPC 2.0 信封与 MCP 方法路由（initialize / ping / tools.list / tools.call），
 * 工具清单与执行由注入的 options 提供：可独立单测（tests/mcp.test.ts）。
 * 传输层（Streamable HTTP / stdio）在 mcp.service.ts。
 */

export const LATEST_PROTOCOL_VERSION = '2025-06-18'
/** 服务器能应答的协议版本：客户端请求了不在表里的版本时回退到 LATEST */
export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']

/* ---------------- JSON-RPC 2.0 信封 ---------------- */

export interface JsonRpcId {
  /** request 的 id；notification 没有 id。null 仅出现在对畸形消息的应答里 */
  id: string | number | null
  isNotification: boolean
}

export interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: string | number | null
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

/* ---------------- MCP 实体 ---------------- */

/** 工具定义：inputSchema 是标准 JSON Schema，直接透传给客户端做参数校验/表单 */
export interface McpToolDef {
  name: string
  title?: string
  description: string
  inputSchema: Record<string, unknown>
}

/** tools/call 的结果：结构化数据 + 文本兜底（旧客户端只读 content） */
export interface McpToolResult {
  content: Array<{ type: 'text'; text: string }>
  /** 协议 2025-06-18 起支持 structuredContent；文本里永远有同一份数据的 JSON 串 */
  structuredContent?: unknown
  /** 工具执行失败（业务错误）：协议错误（未知工具等）走 JSON-RPC error */
  isError?: boolean
}

export interface McpDispatchOptions {
  serverInfo: { name: string; title: string; version: string }
  instructions?: string
  listTools: () => McpToolDef[] | Promise<McpToolDef[]>
  callTool: (name: string, args: Record<string, unknown> | undefined) => Promise<McpToolResult>
}

/* ---------------- 错误码 ---------------- */

export const RPC_ERRORS = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603
} as const

function errorResponse(id: string | number | null, code: number, message: string, data?: unknown): JsonRpcResponse {
  const error: JsonRpcResponse['error'] = { code, message }
  if (data !== undefined) error.data = data
  return { jsonrpc: '2.0', id, error }
}

function resultResponse(id: string | number | null, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result }
}

/**
 * 从消息里取出 id 与「是否通知」；不合法的消息按无 id 处理（应答携带 null id）。
 * 非对象消息（数字/字符串/null）不算通知——发送方多半是想发请求但格式坏了，
 * 回一条错误应答比静默 202 更利于排查。
 */
function readId(message: unknown): JsonRpcId {
  if (typeof message !== 'object' || message === null) return { id: null, isNotification: false }
  const raw = (message as Record<string, unknown>).id
  const hasId = raw !== undefined && raw !== null
  if (hasId && typeof raw !== 'string' && typeof raw !== 'number') {
    // id 类型非法：按请求对待（有 id 槽位），应答用 null，客户端才能关联错误
    return { id: null, isNotification: false }
  }
  return { id: hasId ? (raw as string | number) : null, isNotification: !hasId }
}

function negotiateProtocolVersion(requested: unknown): string {
  return typeof requested === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
    ? requested
    : LATEST_PROTOCOL_VERSION
}

function readParams(message: unknown): Record<string, unknown> {
  const params = (message as Record<string, unknown> | null)?.params
  return typeof params === 'object' && params !== null ? (params as Record<string, unknown>) : {}
}

/** 单条消息 → 0..1 条应答（通知不产生应答） */
async function dispatchOne(message: unknown, options: McpDispatchOptions): Promise<JsonRpcResponse[]> {
  const { id, isNotification } = readId(message)
  if (typeof message !== 'object' || message === null) {
    return isNotification
      ? []
      : [errorResponse(id, RPC_ERRORS.invalidRequest, '请求必须是 JSON-RPC 2.0 对象')]
  }
  const method = (message as Record<string, unknown>).method
  if (typeof method !== 'string') {
    return isNotification ? [] : [errorResponse(id, RPC_ERRORS.invalidRequest, '缺少 method 字段')]
  }
  const params = readParams(message)

  try {
    switch (method) {
      // 通知：客户端初始化完成。无应答。
      case 'notifications/initialized':
      case 'notifications/cancelled':
        return []

      case 'initialize': {
        const result = {
          protocolVersion: negotiateProtocolVersion(params.protocolVersion),
          capabilities: {
            tools: { listChanged: false }
            // prompts / resources 未提供：不声明对应能力，客户端会跳过相关入口
          },
          serverInfo: options.serverInfo,
          instructions: options.instructions
        }
        return isNotification ? [] : [resultResponse(id, result)]
      }

      case 'ping':
        return isNotification ? [] : [resultResponse(id, {})]

      case 'tools/list': {
        const tools = await options.listTools()
        return isNotification ? [] : [resultResponse(id, { tools })]
      }

      case 'tools/call': {
        const name = typeof params.name === 'string' ? params.name : ''
        if (!name) {
          return isNotification
            ? []
            : [errorResponse(id, RPC_ERRORS.invalidParams, 'tools/call 缺少 name 参数')]
        }
        const rawArgs = params.arguments
        const args =
          typeof rawArgs === 'object' && rawArgs !== null && !Array.isArray(rawArgs)
            ? (rawArgs as Record<string, unknown>)
            : undefined
        const result = await options.callTool(name, args)
        return isNotification ? [] : [resultResponse(id, result)]
      }

      default:
        return isNotification
          ? []
          : [errorResponse(id, RPC_ERRORS.methodNotFound, `未知方法：${method}`)]
    }
  } catch (error) {
    const message2 = error instanceof Error ? error.message : String(error)
    return isNotification ? [] : [errorResponse(id, RPC_ERRORS.internalError, message2)]
  }
}

/**
 * 分发一条（或一批）JSON-RPC 消息，返回应答数组。
 * - 通知（无 id）→ 无应答
 * - 批量消息（数组）→ 逐条分发、按序合并应答（MCP 2025-06-18 已移除批处理，兼容旧客户端无害）
 * - 未知工具走 JSON-RPC invalidParams（协议层错误）；工具内部失败走 isError 结果（由 callTool 决定）
 */
export async function dispatchJsonRpc(message: unknown, options: McpDispatchOptions): Promise<JsonRpcResponse[]> {
  if (Array.isArray(message)) {
    const out: JsonRpcResponse[] = []
    for (const item of message) out.push(...(await dispatchOne(item, options)))
    return out
  }
  return dispatchOne(message, options)
}
