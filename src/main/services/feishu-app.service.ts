/**
 * 飞书应用机器人（企业自建应用）通道：把报告/告警/快照私聊推给个人。
 *
 * 为什么需要它：群自定义机器人 webhook 只能发到它自己所在的群，不能定向到人；
 * 应用机器人拿 tenant_access_token 后调 im/v1/messages?receive_id_type=open_id
 * 才能给单个用户发卡片。凭据全局唯一（所有报告共用一套 App ID/Secret），
 * 接收人按报告/告警/快照各自配置 open_id 列表。
 *
 * 安全：App Secret 只存 safeStorage 密文（与 AI apiKey 同一语义），
 * 明文仅存在于设置保存的那一次 IPC 传输中。
 */
import { safeStorage } from 'electron'
import { request as undiciRequest } from 'undici'
import type { FeishuAppSettings, ReportPushTarget } from '@shared/types'
import { getSettings } from './config.service'
import { describeHttpFailure, friendlyFeishuError, parseJsonBody } from './feishu-errors'
import { mainLog } from '../utils/logger'

const FEISHU_BASE = 'https://open.feishu.cn/open-apis'
const REQUEST_TIMEOUT_MS = 15_000
/** 令牌提前 5 分钟过期，避免临界点请求被打回 */
const TOKEN_SAFETY_MS = 5 * 60_000

/* ------------------------------------------------------------------ */
/* 凭据                                                                */
/* ------------------------------------------------------------------ */

/**
 * 保存 App Secret 明文：加密成 appSecretEnc 存储串，空串 = 清除。
 * 钥匙串不可用时抛错拒绝保存（与 AI 密钥同一语义，明文落盘不可接受）。
 */
export function encryptAppSecret(plain: string): string {
  const trimmed = plain.trim()
  if (!trimmed) return ''
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('系统钥匙串不可用，无法安全保存飞书 App Secret')
  }
  return safeStorage.encryptString(trimmed).toString('base64')
}

function decryptAppSecret(settings: FeishuAppSettings): string {
  if (!settings.appSecretEnc) return ''
  try {
    return safeStorage.decryptString(Buffer.from(settings.appSecretEnc, 'base64'))
  } catch (error) {
    mainLog.warn('飞书 App Secret 解密失败（换机器或钥匙串变更），请到设置页重新保存', {
      error: error instanceof Error ? error.message : String(error)
    })
    return ''
  }
}

/** 私聊推送是否可用：开关打开 + App ID + App Secret 都已配置 */
export function feishuAppConfigured(): boolean {
  const s = getSettings().feishuApp
  return Boolean(s.enabled && s.appId.trim() && s.appSecretEnc)
}

/* ------------------------------------------------------------------ */
/* tenant_access_token（进程内缓存）                                     */
/* ------------------------------------------------------------------ */

interface TokenCache {
  /** 凭据指纹：App ID/Secret 变了就作废旧令牌 */
  key: string
  token: string
  /** 毫秒时间戳 */
  expireAt: number
}

let tokenCache: TokenCache | null = null

async function fetchTenantToken(): Promise<string> {
  const s = getSettings().feishuApp
  const appId = s.appId.trim()
  const appSecret = decryptAppSecret(s)
  if (!s.enabled) throw new Error('飞书应用机器人未启用（到「设置 → 飞书应用机器人」打开）')
  if (!appId || !appSecret) throw new Error('未配置飞书应用 App ID / App Secret')

  const key = `${appId}|${s.appSecretEnc}`
  if (tokenCache && tokenCache.key === key && tokenCache.expireAt > Date.now()) return tokenCache.token

  const res = await postJson(`${FEISHU_BASE}/auth/v3/tenant_access_token/internal`, { app_id: appId, app_secret: appSecret })
  if (res.statusCode >= 400) {
    throw new Error(`获取飞书令牌失败：HTTP ${res.statusCode} ${res.text.slice(0, 160)}`)
  }
  const body = res.json as { code?: number; msg?: string; tenant_access_token?: string; expire?: number } | null
  if (!body || body.code !== 0 || !body.tenant_access_token) {
    const code = body?.code ?? 'unknown'
    const hint = code === 10003 || code === 10014 ? '（App ID 或 App Secret 不正确）' : ''
    throw new Error(`获取飞书令牌失败：code=${code} ${body?.msg ?? res.text.slice(0, 160)}${hint}`)
  }
  // expire 单位是秒（通常 7200）
  const ttlSec = Math.max(60, Number(body.expire ?? 7200))
  tokenCache = { key, token: body.tenant_access_token, expireAt: Date.now() + ttlSec * 1000 - TOKEN_SAFETY_MS }
  return body.tenant_access_token
}

/** 设置变更后调用：丢弃进程内令牌缓存（凭据/开关变化立即生效） */
export function resetFeishuTokenCache(): void {
  tokenCache = null
}

/* ------------------------------------------------------------------ */
/* 发送                                                                */
/* ------------------------------------------------------------------ */

export interface FeishuSendResult {
  ok: boolean
  message: string
}

/** 与群 webhook 同构的卡片（同一套观感：标题模板 + lark_md 正文） */
export function buildFeishuCard(title: string, markdown: string, headerTemplate = 'blue'): Record<string, unknown> {
  return {
    config: { wide_screen_mode: true },
    header: {
      template: headerTemplate,
      title: { tag: 'plain_text', content: title }
    },
    elements: [
      {
        tag: 'div',
        text: { tag: 'lark_md', content: markdown.slice(0, 9000) }
      }
    ]
  }
}

/**
 * 给单个 open_id 发卡片。令牌失效（99991663/99991664）时刷新并重试一次。
 */
export async function sendCardToOpenId(openId: string, card: Record<string, unknown>): Promise<FeishuSendResult> {
  const target = openId.trim()
  if (!target) return { ok: false, message: 'open_id 为空' }
  return await sendMessageToOpenId(target, 'interactive', JSON.stringify(card))
}

/**
 * 给单个 open_id 发任意 msg_type 消息（image / file / interactive 共用）。
 * 令牌失效（99991663/99991664）时刷新并重试一次。
 */
async function sendMessageToOpenId(
  openId: string,
  msgType: string,
  content: string
): Promise<FeishuSendResult> {
  const target = openId.trim()
  if (!target) return { ok: false, message: 'open_id 为空' }
  try {
    let token = await fetchTenantToken()
    let res = await postJson(
      `${FEISHU_BASE}/im/v1/messages?receive_id_type=open_id`,
      { receive_id: target, msg_type: msgType, content },
      { Authorization: `Bearer ${token}` }
    )
    let body = res.json as { code?: number; msg?: string } | null
    if (body?.code === 99991663 || body?.code === 99991664) {
      tokenCache = null
      token = await fetchTenantToken()
      res = await postJson(
        `${FEISHU_BASE}/im/v1/messages?receive_id_type=open_id`,
        { receive_id: target, msg_type: msgType, content },
        { Authorization: `Bearer ${token}` }
      )
      body = res.json as { code?: number; msg?: string } | null
    }
    if (res.statusCode >= 400) {
      return { ok: false, message: describeHttpFailure(res.statusCode, res.text) }
    }
    if (!body || body.code !== 0) {
      const code = body?.code ?? 'unknown'
      return { ok: false, message: `飞书错误 code=${code}：${friendlyFeishuError(code, body?.msg ?? res.text)}` }
    }
    return { ok: true, message: '推送成功' }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * 批量投递（串行，单点失败隔离）：返回每个接收人的结果，供报告推送留档逐条记录。
 * 开关/凭据未就绪时返回空数组 —— 调用方按「未配置」处理，不算失败也不阻断群 webhook。
 */
export async function sendCardToTargets(
  targets: ReportPushTarget[] | undefined,
  title: string,
  markdown: string,
  headerTemplate = 'blue'
): Promise<Array<{ name: string; ok: boolean; message: string }>> {
  const list = (targets ?? []).filter((t) => t.enabled !== false && t.openId.trim())
  if (!list.length) return []
  if (!feishuAppConfigured()) {
    return list.map((t) => ({ name: t.name, ok: false, message: '飞书应用机器人未配置或未启用，已跳过私聊推送' }))
  }
  const card = buildFeishuCard(title, markdown, headerTemplate)
  const results: Array<{ name: string; ok: boolean; message: string }> = []
  // 串行发送：批量接口一次最多 200 人，但这里量级很小，串行换清晰的逐人结果
  for (const t of list) {
    const r = await sendCardToOpenId(t.openId, card)
    results.push({ name: t.name, ...r })
    if (!r.ok) mainLog.warn('飞书私聊推送失败', { name: t.name, message: r.message })
  }
  return results
}

/* ------------------------------------------------------------------ */
/* 图片 / 文件附件                                                      */
/* ------------------------------------------------------------------ */

/** 飞书图片上限 10MB；文件（PDF/HTML）上限 30MB */
const IMAGE_LIMIT_BYTES = 10 * 1024 * 1024
const FILE_LIMIT_BYTES = 30 * 1024 * 1024

export interface FeishuOutboundMedia {
  /** image = 图片消息；pdf/html = 文件消息 */
  kind: 'image' | 'pdf' | 'html'
  buffer: Buffer
  /** 收件人看到/下载的文件名（含扩展名） */
  fileName: string
}

/** multipart 上传（图片走 im/v1/images，文件走 im/v1/files）；令牌失效重试一次 */
async function uploadMultipart(
  path: string,
  buildForm: () => FormData
): Promise<{ ok: true; json: Record<string, unknown> } | { ok: false; message: string }> {
  try {
    let token = await fetchTenantToken()
    let res = await fetch(`${FEISHU_BASE}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: buildForm(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    })
    let text = await res.text()
    let json = parseJsonBody(text)
    if (isTokenInvalid(json)) {
      tokenCache = null
      token = await fetchTenantToken()
      res = await fetch(`${FEISHU_BASE}${path}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: buildForm(),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      })
      text = await res.text()
      json = parseJsonBody(text)
    }
    if (res.status >= 400) return { ok: false, message: describeHttpFailure(res.status, text) }
    const code = Number(json?.code ?? -1)
    if (code !== 0) {
      return { ok: false, message: `飞书错误 code=${code < 0 ? 'unknown' : code}：${friendlyFeishuError(code, String(json?.msg ?? text).slice(0, 200))}` }
    }
    return { ok: true, json: json ?? {} }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}

function isTokenInvalid(json: Record<string, unknown> | null): boolean {
  const code = Number(json?.code)
  return code === 99991663 || code === 99991664
}

/**
 * 把附件推给一批 open_id：上传只做一次（image_key / file_key 复用），然后逐人发送。
 * 上传失败时降级为卡片推送 —— 宁可形式降级，也不让用户什么都收不到。
 */
export async function sendMediaToTargets(
  targets: ReportPushTarget[] | undefined,
  media: FeishuOutboundMedia,
  fallback: { title: string; markdown: string; headerTemplate?: string }
): Promise<Array<{ name: string; ok: boolean; message: string }>> {
  const list = (targets ?? []).filter((t) => t.enabled !== false && t.openId.trim())
  if (!list.length) return []
  if (!feishuAppConfigured()) {
    return list.map((t) => ({ name: t.name, ok: false, message: '飞书应用机器人未配置或未启用，已跳过私聊推送' }))
  }

  const uploaded = await uploadMedia(media)
  if (!uploaded.ok) {
    const formName = media.kind === 'image' ? '图片' : media.kind === 'pdf' ? 'PDF' : 'HTML'
    mainLog.warn('飞书附件上传失败，降级为卡片', {
      kind: media.kind,
      fileName: media.fileName,
      bytes: media.buffer.byteLength,
      message: uploaded.message
    })
    const results = await sendCardToTargets(targets, fallback.title, fallback.markdown, fallback.headerTemplate)
    // ok 仍然标 false：用户明确选了附件形式，没发出去就不能报成功，
    // 否则界面上是绿色「已生成推送」，用户却只收到卡片（本项目踩过的真实坑）。
    return results.map((r) => ({
      name: r.name,
      ok: false,
      message: r.ok
        ? `${formName} 附件发送失败（${uploaded.message}）；已降级为卡片送达`
        : `${formName} 附件发送失败（${uploaded.message}）；卡片也未送达：${r.message}`
    }))
  }

  const content =
    media.kind === 'image'
      ? JSON.stringify({ image_key: uploaded.key })
      : JSON.stringify({ file_key: uploaded.key })
  const msgType = media.kind === 'image' ? 'image' : 'file'

  const results: Array<{ name: string; ok: boolean; message: string }> = []
  for (const t of list) {
    const r = await sendMessageToOpenId(t.openId, msgType, content)
    results.push({ name: t.name, ...r })
    if (!r.ok) mainLog.warn('飞书私聊附件推送失败', { name: t.name, kind: media.kind, message: r.message })
  }
  return results
}

/** 上传附件并取回 image_key / file_key */
async function uploadMedia(
  media: FeishuOutboundMedia
): Promise<{ ok: true; key: string } | { ok: false; message: string }> {
  if (!media.buffer.byteLength) return { ok: false, message: '附件内容为空' }
  if (media.kind === 'image') {
    if (media.buffer.byteLength > IMAGE_LIMIT_BYTES) {
      return { ok: false, message: `图片 ${(media.buffer.byteLength / 1024 / 1024).toFixed(1)}MB 超过飞书 10MB 上限` }
    }
    const mime = media.fileName.toLowerCase().endsWith('.jpg') || media.fileName.toLowerCase().endsWith('.jpeg')
      ? 'image/jpeg'
      : 'image/png'
    const res = await uploadMultipart('/im/v1/images', () => {
      const form = new FormData()
      form.set('image_type', 'message')
      form.set('image', new Blob([new Uint8Array(media.buffer)], { type: mime }), media.fileName)
      return form
    })
    if (!res.ok) return res
    const key = res.json.data && (res.json.data as Record<string, unknown>).image_key
    return key ? { ok: true, key: String(key) } : { ok: false, message: '飞书未返回 image_key' }
  }

  if (media.buffer.byteLength > FILE_LIMIT_BYTES) {
    return { ok: false, message: `文件 ${(media.buffer.byteLength / 1024 / 1024).toFixed(1)}MB 超过飞书 30MB 上限` }
  }
  const fileType = media.kind === 'pdf' ? 'pdf' : 'stream'
  const mime = media.kind === 'pdf' ? 'application/pdf' : 'text/html'
  const res = await uploadMultipart('/im/v1/files', () => {
    const form = new FormData()
    form.set('file_type', fileType)
    form.set('file_name', media.fileName)
    form.set('file', new Blob([new Uint8Array(media.buffer)], { type: mime }), media.fileName)
    return form
  })
  if (!res.ok) return res
  const key = res.json.data && (res.json.data as Record<string, unknown>).file_key
  return key ? { ok: true, key: String(key) } : { ok: false, message: '飞书未返回 file_key' }
}

/* ------------------------------------------------------------------ */
/* 测试                                                                */
/* ------------------------------------------------------------------ */

/**
 * 连通性测试：openId 缺省只验证凭据能否换到令牌；
 * 带 openId 则真发一条测试卡片，验证机器人对该用户可见。
 */
export async function testFeishuApp(openId?: string): Promise<{ ok: boolean; message: string; latencyMs: number }> {
  const startedAt = Date.now()
  const s = getSettings().feishuApp
  if (!s.enabled) return { ok: false, message: '飞书应用机器人未启用', latencyMs: 0 }
  if (!s.appId.trim() || !s.appSecretEnc) return { ok: false, message: '未配置 App ID / App Secret', latencyMs: 0 }
  try {
    await fetchTenantToken()
    if (openId?.trim()) {
      const r = await sendCardToOpenId(
        openId,
        buildFeishuCard('✅ FlowPilot 飞书私聊测试', '这是一条 FlowPilot 私聊通道测试消息。收到即代表机器人可达你。')
      )
      return { ...r, latencyMs: Date.now() - startedAt }
    }
    return { ok: true, message: '凭据有效，已成功获取机器人令牌', latencyMs: Date.now() - startedAt }
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
      latencyMs: Date.now() - startedAt
    }
  }
}

/* ------------------------------------------------------------------ */
/* HTTP                                                                */
/* ------------------------------------------------------------------ */

interface JsonResponse {
  statusCode: number
  text: string
  json: unknown | null
}

async function postJson(url: string, payload: unknown, headers: Record<string, string> = {}): Promise<JsonResponse> {
  const response = await undiciRequest(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
    body: JSON.stringify(payload),
    headersTimeout: REQUEST_TIMEOUT_MS,
    bodyTimeout: REQUEST_TIMEOUT_MS
  })
  const text = await response.body.text().catch(() => '')
  let json: unknown | null = null
  try {
    json = JSON.parse(text)
  } catch {
    /* 非 JSON 响应交给调用方按 HTTP 状态处理 */
  }
  return { statusCode: response.statusCode, text, json }
}
