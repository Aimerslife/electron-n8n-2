/**
 * Preload —— 渲染进程与主进程之间唯一的桥。
 *
 * 设计：这里只暴露「极简的泛型通道转发器」，不手写几十个方法。
 * 原因：
 *  1. sandbox: true 下 preload 必须是 CJS 且能力受限，保持它足够小更安全；
 *  2. 类型契约集中在 shared/api.ts 的 ApiMap，由渲染层的 lib/api.ts 消费，
 *     避免同一份签名在两处维护而漂移。
 */
import { contextBridge, ipcRenderer } from 'electron'
import type { IpcRendererEvent } from 'electron'

type Listener = (payload: unknown) => void

const bridge = {
  invoke(channel: string, payload?: unknown): Promise<unknown> {
    return ipcRenderer.invoke(channel, payload)
  },
  on(channel: string, listener: Listener): () => void {
    const wrapped = (_event: IpcRendererEvent, payload: unknown): void => listener(payload)
    ipcRenderer.on(channel, wrapped)
    return () => {
      ipcRenderer.removeListener(channel, wrapped)
    }
  }
}

contextBridge.exposeInMainWorld('__ipc', bridge)

export type IpcBridge = typeof bridge
