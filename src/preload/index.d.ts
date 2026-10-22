/** 渲染层可见的 window 增强类型（由 preload 通过 contextBridge 注入） */
export interface IpcBridge {
  invoke(channel: string, payload?: unknown): Promise<unknown>
  on(channel: string, listener: (payload: unknown) => void): () => void
}

declare global {
  interface Window {
    __ipc: IpcBridge
  }
}

export {}
