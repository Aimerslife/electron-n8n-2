import type { NodeExecutor } from '../registry'
import { readDataSourceById } from '../../services/datasource.service'

/**
 * M7 数据连接器执行器：datasource.read
 * 从已保存的数据源读取数据，输出到 data 端口喂给下游。
 * 配置只有两个键：dataSourceId（必填）+ maxRows（0 = 不限制）。
 */
export const dataSourceReadExecutor: NodeExecutor = {
  type: 'datasource.read',

  validate(node) {
    if (!String(node.config.dataSourceId ?? '').trim()) return ['未选择数据源']
    return []
  },

  async run(ctx, node) {
    const dataSourceId = String(node.config.dataSourceId ?? '')
    const maxRows = Math.max(0, Number(node.config.maxRows ?? 0) || 0)

    const data = await readDataSourceById(dataSourceId, maxRows)
    const count = Array.isArray(data) ? data.length : 1
    ctx.logger(`数据源读取完成：${count} 条数据`)

    return { data }
  }
}
