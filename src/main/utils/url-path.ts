/**
 * URL 路径归一化（忽略 query / hash / 末尾斜杠）：`https://x/a/?q=1#/h` → `/a`。
 *
 * 引擎登录页判定（browser.goto 停留检测、source-gen 注释、session 自动落盘闸门）
 * 共用同一口径——「是否还停在登录路径上」三个地方各写一份会漂移
 * （2026-12-03 收敛，原 session.ts samePath / browser.ts / source-gen.ts urlPathOf）。
 */
export function urlPathOf(raw: string): string | null {
  try {
    const path = new URL(raw).pathname.replace(/\/+$/, '')
    return path || '/'
  } catch {
    return null
  }
}

/** 只比路径：登录页常带 `?redirect=` / `#/login`，带查询串会永远匹配不上 */
export function sameUrlPath(left: string, right: string): boolean {
  const a = urlPathOf(left)
  return Boolean(a) && a === urlPathOf(right)
}
