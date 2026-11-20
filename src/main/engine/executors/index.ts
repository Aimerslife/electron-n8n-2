import { registry } from '../registry'
import { scriptExecutor } from './script'
import { browserExecutors } from './browser'
import { httpExecutor } from './http'
import { workflowRefExecutor } from './workflow'
import { projectRefExecutor } from './project'
import { dataSourceReadExecutor } from './datasource'
import { html2ImageExecutor } from './render'
import { branchExecutor, loopExecutor } from './flow'
import { setVarsExecutor } from './vars'
import { manualConfirmExecutor } from './manual'
import { aiChatExecutor } from './ai'

let registered = false

/**
 * 执行器注册入口。
 * 新增节点类型 = 在这里 register 一个执行器，引擎与状态机无需任何改动。
 */
export function registerBuiltinExecutors(): void {
  if (registered) return
  registry.register(scriptExecutor)
  registry.register(httpExecutor)
  registry.register(workflowRefExecutor)
  registry.register(projectRefExecutor)
  registry.register(dataSourceReadExecutor)
  registry.register(html2ImageExecutor)
  registry.register(branchExecutor)
  registry.register(loopExecutor)
  registry.register(setVarsExecutor)
  registry.register(manualConfirmExecutor)
  registry.register(aiChatExecutor)
  for (const executor of browserExecutors) registry.register(executor)
  registered = true
}

export { registry }
