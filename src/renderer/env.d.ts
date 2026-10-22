/// <reference types="vite/client" />

declare module '*.vue' {
  import type { DefineComponent } from 'vue'
  const component: DefineComponent<Record<string, unknown>, Record<string, unknown>, unknown>
  export default component
}

declare module '*?worker' {
  const workerConstructor: {
    new (options?: { name?: string }): Worker
  }
  export default workerConstructor
}

declare module 'virtual:uno.css'

/**
 * monaco-editor 的 exports map 暴露了该子路径，但没有配套类型。
 * 它是纯副作用模块（注册全部基础语言），因此声明为空模块即可。
 */
declare module 'monaco-editor/basic-languages/monaco.contribution'
