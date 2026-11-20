/**
 * AI 请求失败后的判定函数（纯函数、零依赖，tests/ai-errors.test.ts 直测）：
 * 两层容错共用「错误消息 + 上下文」判定——网络层重试（同一模型原样重发）与
 * 模型故障转移（换下一个候选），各自判定、互不越界：
 * 可重试的错误重发同模型（瞬时抖动自愈），不可重试但可转移的错误换模型（服务/模型侧问题）。
 */

/** 故障转移最多额外尝试的备选模型数（总尝试 = 默认模型 + 2，避免一次请求拖几分钟） */
export const FAILOVER_EXTRA = 2

/** 同一模型的网络层重试上限（连接失败/限流/5xx 这类瞬时抖动自愈） */
export const NETWORK_RETRIES = 2

/** 网络重试退避基数：第 n 次重试前等 800ms × 2^n（0.8s / 1.6s） */
export const RETRY_BASE_MS = 800

/** 判定所需的最小上下文（ChatOptions 的结构子集，避免反向依赖 ai.service） */
export interface FailoverContext {
  signal?: AbortSignal
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 错误是否值得换下一个模型重试：
 *  - 用户主动停止（外部 signal 已 abort）不转移——是取消不是故障；
 *  - 流式已向渲染层流出过增量不转移——正文已经显示了一半，换模型重发会内容重复；
 *  - HTTP 400/402/413 是请求本身的问题（参数错/余额不足/上下文超长），换模型大概率同样失败；
 *  - 其余（网络错误、超时、401/403/404/429/5xx、空内容）都值得换模型再试。
 */
export function isFailoverable(error: unknown, ctx?: FailoverContext, streamedAny?: boolean): boolean {
  if (ctx?.signal?.aborted) return false
  if (streamedAny) return false
  const message = messageOf(error)
  const match = message.match(/^AI 服务返回 (\d{3})/)
  if (match) {
    const status = Number(match[1])
    return status !== 400 && status !== 402 && status !== 413
  }
  return true
}

/**
 * 网络层瞬时错误判定（同一模型原样重发是否值得）：
 *  - 用户停止、流式已流出增量：不重试；
 *  - HTTP 408（请求超时）/ 429（限流）/ 5xx（服务端瞬时故障）：重试；
 *  - 整体超时（AbortSignal.timeout 掐断）：不重试——模型过载时等满 30s 再赌一次，不如换模型快；
 *  - 连接类错误（net::ERR_* / fetch failed / ECONN* / socket hang up）：重试；
 *  - 其余（400/401/403/404 等确定性失败、空内容）：不重试，交给转移判定。
 */
export function isRetryableNetwork(error: unknown, ctx?: FailoverContext, streamedAny?: boolean): boolean {
  if (ctx?.signal?.aborted) return false
  if (streamedAny) return false
  const message = messageOf(error)
  const match = message.match(/^AI 服务返回 (\d{3})/)
  if (match) {
    const status = Number(match[1])
    return status === 408 || status === 429 || status >= 500
  }
  if (/aborted due to timeout|TimeoutError/i.test(message)) return false
  return /fetch failed|net::ERR|ECONN|ETIMEDOUT|socket hang up|network/i.test(message)
}

/** 退避等待；外部停止信号提前结束（等待期间用户点了停止就不必再等） */
export function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true }
    )
  })
}
