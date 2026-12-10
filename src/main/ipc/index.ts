import { registerAppIpc } from './app.ipc'
import { registerWorkflowIpc } from './workflow.ipc'
import { registerProjectIpc } from './project.ipc'
import { registerRunIpc } from './run.ipc'
import { registerBrowserIpc } from './browser.ipc'
import { registerDataSourceIpc } from './datasource.ipc'
import { registerDashboardIpc } from './dashboard.ipc'
import { registerCredentialIpc } from './credential.ipc'
import { registerCustomNodeIpc } from './custom-node.ipc'
import { registerHttpIpc } from './http.ipc'
import { registerAiIpc } from './ai.ipc'
import { registerChatSessionIpc } from './chat-session.ipc'
import { registerReportDocIpc } from './reportdoc.ipc'
import { mainLog } from '../utils/logger'

/**
 * IPC 路由注册总入口 —— 按域拆分，shared/api.ts 是唯一的契约真源。
 * 新增一个 *.ipc.ts 必须在这里挂上，否则渲染层调用会得到
 * "No handler registered for 'xxx'" —— 这类漏挂不会在编译期暴露。
 */
export function registerAllIpc(): void {
  registerAppIpc()
  registerWorkflowIpc()
  registerProjectIpc()
  registerRunIpc()
  registerBrowserIpc()
  registerCredentialIpc()
  registerDataSourceIpc()
  registerDashboardIpc()
  registerCustomNodeIpc()
  registerHttpIpc()
  registerAiIpc()
  registerChatSessionIpc()
  registerReportDocIpc()
  mainLog.info('IPC 路由注册完成')
}
