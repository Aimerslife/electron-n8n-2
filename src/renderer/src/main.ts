/**
 * 渲染进程入口。
 * CSS 顺序即层叠优先级：字体 → reset → 第三方组件库 → 设计令牌 → 基础层 → 原子化工具类。
 */
// 字体必须本地打包：桌面应用不能依赖 CDN（CSP 与离线），也不能赌用户机器上装了 Inter。
// opsz 版本带「光学尺寸轴」——这正是小字号下清晰度的关键（11–14px 会自动加粗字干、放宽字距）。
import '@fontsource-variable/inter/opsz.css'
import '@fontsource-variable/jetbrains-mono/wght.css'
import '@unocss/reset/tailwind.css'
import '@vue-flow/core/dist/style.css'
import '@vue-flow/core/dist/theme-default.css'
import '@/design/tokens.css'
import '@/design/base.css'
import 'virtual:uno.css'

import { createApp } from 'vue'
import { createPinia } from 'pinia'
import PrimeVue from 'primevue/config'
import ToastService from 'primevue/toastservice'
import ConfirmationService from 'primevue/confirmationservice'
import Tooltip from 'primevue/tooltip'
import { registerLicense } from '@primeui/license-manager'
import { primevueOptions } from '@/design/primevue'
import { PRIMEUI_LICENSE } from '@/design/license'
import { router } from '@/router'
import { i18n } from '@/i18n'
import App from '@/App.vue'

/**
 * PrimeUI 授权。渲染层是唯一宿主，因此在这里一次性注册（必须在 app.use(PrimeVue) 之前，
 * 因为插件的 setup() 会立即校验）。
 *
 * PrimeVue 5 的插件在 setup() 里**无条件**校验授权：只要拿不到有效结果，就向 body 注入一个
 * 「Invalid PrimeUI License」水印（放在 closed shadow root 内，页面样式无法覆盖）。
 * 当前这把 key 的签名段缺 1 个字符，详见 design/license.ts 的定位记录。
 */
registerLicense({ primeui: PRIMEUI_LICENSE })

/**
 * 渲染层错误上报：主进程的 console-message 监听会把这些内容写进日志文件
 * （用户数据目录 logs/main.log，Linux 为 ~/.config/FlowPilot/logs/），
 * 这样「白屏但无日志」的情况可以被定位。
 * 注意 Electron 的 console-message 不带堆栈，所以这里必须自己把 stack 打出来。
 */
window.addEventListener('error', (event) => {
  console.error('[renderer-error]', event.error?.stack ?? event.message)
})
window.addEventListener('unhandledrejection', (event) => {
  const reason = event.reason as { stack?: string; message?: string } | undefined
  console.error('[renderer-rejection]', reason?.stack ?? reason?.message ?? String(event.reason))
})

const app = createApp(App)
app.use(createPinia())
app.use(i18n)
app.use(router)
app.use(PrimeVue, primevueOptions)
app.use(ToastService)
app.use(ConfirmationService)
app.directive('tooltip', Tooltip)

/** Vue 内部捕获的组件错误不会触发 window.error，必须单独接住（否则只剩一句 [object DOMException]） */
app.config.errorHandler = (err, _instance, info) => {
  const error = err as Error
  console.error(
    `[vue-error] ${info} · ${error?.name ?? 'Error'} · ${error?.message ?? String(err)}`,
    error?.stack ?? ''
  )
}

app.mount('#app')

// P2 自定义节点：启动即注册 spec（palette / 配置面板的 getNodeSpec 依赖）。
// 失败静默 —— 打开节点面板时会再次 ensureLoaded。
void import('@/stores/customNodes')
  .then(({ useCustomNodesStore }) => useCustomNodesStore().ensureLoaded())
  .catch(() => {})
