import { CH } from '@shared/channels'
import { zCustomNodeSave, zIdPayload } from '@shared/schemas'
import { handle } from './handle'
import { listCustomNodes, removeCustomNode, saveCustomNode } from '../services/custom-node.service'

/** P2 自定义节点 IPC：定义的 CRUD（执行不经过 IPC，runner 直连 service） */
export function registerCustomNodeIpc(): void {
  handle(CH.customNode.list, () => listCustomNodes())
  handle(CH.customNode.save, (payload) => saveCustomNode(payload), zCustomNodeSave)
  handle(CH.customNode.remove, ({ id }) => removeCustomNode(id), zIdPayload)
}
