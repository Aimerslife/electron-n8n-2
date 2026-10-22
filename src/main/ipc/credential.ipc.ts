/**
 * 凭证（M4.4 / 7.2）IPC 路由。
 * 入参全部走 zod：密文字段只在主进程侧生成，渲染层无法指定存储格式。
 */
import { CH } from '@shared/channels'
import { zCredentialCreate, zCredentialUpdate, zIdPayload } from '@shared/schemas'
import { handle } from './handle'
import { credentialService } from '../services/credential.service'

export function registerCredentialIpc(): void {
  handle(CH.credential.list, () => credentialService.list())
  handle(CH.credential.create, (payload) => credentialService.create(payload), zCredentialCreate)
  handle(CH.credential.update, (payload) => credentialService.update(payload), zCredentialUpdate)
  handle(CH.credential.remove, ({ id }) => credentialService.remove(id), zIdPayload)
  handle(CH.credential.clearState, ({ id }) => credentialService.clearState(id), zIdPayload)
}
