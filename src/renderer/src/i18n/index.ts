/**
 * 渲染层国际化（M9：中文 / English）。
 *
 * 设计取舍：
 *  - `legacy: false` + Composition API，模板里用 `$t`，脚本里用 `useI18n()`；
 *  - 缺失词条回退简体中文：新增页面即使还没翻译，也不会显示成键名；
 *  - 语言切换由设置广播驱动（settings store 调 applyLocale），不依赖刷新页面。
 */
import { createI18n } from 'vue-i18n'
import type { Locale } from '@shared/types'
import zhCN from './zh-CN'
import enUS from './en-US'

export const i18n = createI18n({
  legacy: false,
  locale: 'zh-CN',
  fallbackLocale: 'zh-CN',
  messages: {
    'zh-CN': zhCN,
    'en-US': enUS
  }
})

export function applyLocale(locale: Locale): void {
  i18n.global.locale.value = locale
  // 让浏览器/辅助技术知道当前语言（也方便 CSS 按 lang 做排版微调）
  document.documentElement.lang = locale
}
