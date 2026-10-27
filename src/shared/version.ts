/**
 * 版本号比较（「检查更新」用）。
 *
 * 只比较数字段：`v1.2.10` > `1.2.9`；预发布后缀（`-beta.2`）不参与比较 ——
 * 更新源声明的是「可升级到的最新版」，预发布与否由更新源自己决定要不要下发。
 */
export function compareVersions(a: string, b: string): number {
  const parse = (value: string): number[] =>
    value
      .trim()
      .replace(/^v/i, '')
      // 先砍掉预发布 / 构建后缀（-beta.1、+build.7），它们不参与比较
      .split(/[-+]/)[0]
      .split('.')
      .map((part) => {
        const n = Number.parseInt(part, 10)
        return Number.isFinite(n) ? n : 0
      })

  const left = parse(a)
  const right = parse(b)
  const length = Math.max(left.length, right.length)
  for (let i = 0; i < length; i += 1) {
    const l = left[i] ?? 0
    const r = right[i] ?? 0
    if (l !== r) return l > r ? 1 : -1
  }
  return 0
}
