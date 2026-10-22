/**
 * PrimeUI（PrimeVue）授权 key。
 *
 * ⚠️ 当前这把 key 无法通过校验，因此 PrimeVue 会在右下角常驻一个
 *    「Invalid PrimeUI License」水印。原因不在集成侧，已定位到 key 本身：
 *
 *      · 总长 261 字符、2 段（校验器要求恰好 2 段）—— 结构正确
 *      · 第 0 段 175 字符 → 131 字节，JSON 合法，可原样重编码 —— 完整
 *      · 第 1 段（Ed25519 签名）**85 字符 → 63 字节**，而 Ed25519 签名固定 64 字节
 *        （64 字节的 base64url 应为 86 字符）；且 85 % 4 === 1，
 *        这在 base64url 里是结构上不可能出现的长度。
 *
 *    官方校验器 @primeui/license-manager@1.1.0 的实测返回：
 *      { valid: false, status: 'invalid', message: 'PrimeUI license is malformed.' }
 *    它先 split('.')，再对两段分别做 base64url 解码；解签名段的那一步被 try/catch
 *    包着，抛错即返回 'invalid'（malformed）—— 也就是说根本走不到签名比对，
 *    这是「字符串解不出来」，不是「签名不匹配」。
 *
 * 结论：签名段缺 1 个字符。补齐它等价于伪造授权签名，因此本项目不做补齐，
 *      也不去隐藏 PrimeVue 注入的水印节点（它刻意放在 closed shadow root 里）。
 *      正确做法是向 PrimeUI 重新获取完整 key，然后只替换下面这一行字符串。
 */
export const PRIMEUI_LICENSE =
  'eyJpZCI6IjhiMDA0MTAyLThiYzYtNGZhZi05NzNhLWVmMWYxYWQxOTEwMCIsInByb2R1Y3QiOiJwcmltZXVpIiwidGllciI6ImNvbW11bml0eSIsInR5cGUiOiJkZXYiLCJpYXQiOjE3ODU2NzIyNDgsImV4cCI6MTgxNzIwODI0OH0.hNSKLFGBfk-x-lNawUJ5U8HjpT0Q6cUyqyFF1xOH6KI01IE5NqF3z7ZQN6S3aqjBBWDDn7Mwo5OOO2ZgTdUkBQ'