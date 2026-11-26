import { CUSTOM_NODE_RESERVED_KEYS, isCustomNodeType } from '@shared/node-spec'
import type { NodeExecutor } from '../registry'
import { runInSandbox } from '../sandbox'
import { scriptRoots } from '../data-roots'
import { getCustomNodeDef } from '../../services/custom-node.service'

/**
 * 自定义节点执行器（P2 开放）：`type = custom.<id>`，一个执行器服务全部自定义节点。
 *
 * 刻意不注册进 registry：那是精确 Map（一个 type 一个执行器），
 * 也是导出脚本建议候选的来源——自定义节点不该出现在「是否想用 xxx？」里。
 * runner 对 `custom.` 前缀的节点分派到这里。
 *
 * 执行语义与 script.js 同构：脚本拿到 `input`（上游）与 `params`（config 中
 * 除保留字段外的键值），`return` 的值即输出端口 `result`。
 */
export const customNodeExecutor: NodeExecutor = {
  type: 'custom.<id>',

  validate(node) {
    if (!isCustomNodeType(node.type)) return []
    const id = node.type.slice('custom.'.length)
    const def = getCustomNodeDef(id)
    if (!def) return ['自定义节点定义不存在或已被删除']
    const errors: string[] = []
    for (const field of def.fields) {
      if (!field.required) continue
      const value = node.config[field.key]
      if (value === undefined || value === null || String(value).trim() === '') {
        errors.push(`参数「${field.label}」不能为空`)
      }
    }
    return errors
  },

  async run(ctx, node) {
    const id = node.type.slice('custom.'.length)
    const def = getCustomNodeDef(id)
    if (!def) throw new Error('自定义节点定义不存在或已被删除（可在节点面板重新创建）')

    // config 平铺键值 → params；保留字段（运行控制）不进脚本
    const reserved = CUSTOM_NODE_RESERVED_KEYS as readonly string[]
    const params: Record<string, unknown> = Object.fromEntries(
      Object.entries(node.config).filter(([key]) => !reserved.includes(key))
    )

    ctx.logger(`执行自定义节点「${def.name}」`)
    // 两种引用模式的 input / run 分配见 data-roots.ts
    const roots = scriptRoots(ctx)
    const result = await runInSandbox({
      code: def.script,
      input: roots.input,
      run: roots.run,
      item: roots.item,
      index: roots.index ?? undefined,
      global: ctx.globals,
      params,
      timeoutMs: Number(node.config.timeoutMs) > 0 ? Number(node.config.timeoutMs) : def.timeoutMs,
      memoryMb: Number(node.config.memoryMb) >= 0 && node.config.memoryMb !== undefined ? Number(node.config.memoryMb) : def.memoryMb,
      onLog: (level, message) => ctx.logger(message, { level }),
      downloadDir: ctx.downloadDir,
      signal: ctx.signal
    })

    if (!result.ok) {
      const error = new Error(result.error ?? '自定义节点脚本执行失败')
      if (result.stack) error.stack = result.stack
      throw error
    }

    return { result: result.value }
  }
}
