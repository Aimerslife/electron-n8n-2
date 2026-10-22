/**
 * 深拷贝工具。
 *
 * 为什么不直接用 structuredClone：从 Pinia / ref 里取出来的对象是 **Vue 的响应式 Proxy**，
 * 而 structuredClone 无法克隆 Proxy，会抛 DataCloneError（表现为组件 setup 直接失败、整页空白）。
 * 我们的图数据严格是 JSON（来自 IPC / SQLite），因此 JSON 往返既安全又足够。
 */
export function deepClone<T>(value: T): T {
  if (value === null || value === undefined) return value
  if (typeof value !== 'object') return value
  return JSON.parse(JSON.stringify(value)) as T
}
