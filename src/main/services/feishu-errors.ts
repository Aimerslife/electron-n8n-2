/**
 * 飞书错误码 → 人话（纯函数，无 electron / 网络依赖，可单测）。
 *
 * 为什么单独成文件：飞书的业务错误经常是「HTTP 400 + JSON body」，
 * 权限类问题（如缺少 im:resource:upload）只有把 code 翻译出来用户才知道该做什么；
 * 直接把 body 截断塞进提示，用户只能看到一串 JSON。
 */

/** 宽松解析响应体（非 JSON 返回 null，不抛错） */
export function parseJsonBody(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** 常见错误码翻成人话（其余原样带飞书 msg） */
export function friendlyFeishuError(code: number | string, msg: string): string {
  switch (Number(code)) {
    case 230002:
      return `机器人不在该会话中（${msg}）`
    case 230013:
      return `机器人未对该用户开放（${msg}）——请在飞书开发者后台把用户加入应用可用范围`
    case 99991400:
      return `请求过于频繁（${msg}）`
    case 99991663:
    case 99991664:
      return `访问令牌已失效（自动重试后仍失败，请检查 App ID / App Secret）`
    // 上传素材（im/v1/images、im/v1/files）被拒：应用没有开通 im:resource 权限族。
    // 没有这个权限就发不出图片 / PDF / HTML 附件，只会降级成卡片。
    case 99991672:
      return '应用缺少「上传素材」权限——请到飞书开放平台 → 权限管理 开通 im:resource:upload（或 im:resource），发布应用版本后重试'
    case 234001:
      return `请求参数不合法（${msg}）`
    default:
      return String(msg).slice(0, 200)
  }
}

/**
 * 4xx/5xx 响应的可读描述。
 *
 * 飞书业务错误（如 99991672 缺少上传素材权限）是 HTTP 400 + JSON body；
 * 先解析 code 翻成人话，翻不了再退回「HTTP 状态 + 响应片段」。
 */
export function describeHttpFailure(status: number, text: string): string {
  const json = parseJsonBody(text)
  if (json && typeof json.code === 'number') {
    return `飞书错误 code=${json.code}：${friendlyFeishuError(json.code, String(json.msg ?? text))}`
  }
  return `HTTP ${status}：${text.slice(0, 180)}`
}
