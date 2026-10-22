import { randomUUID } from 'node:crypto'

/** 统一 ID 生成：使用 Node 内置 crypto，不引入 nanoid 依赖 */
export function newId(prefix?: string): string {
  const id = randomUUID()
  return prefix ? `${prefix}_${id}` : id
}

export function nowIso(): string {
  return new Date().toISOString()
}
