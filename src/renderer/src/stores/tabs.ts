/**
 * 标题栏标签页：多开界面、各自留存内容（App.vue 的 KeepAlive 按 fullPath 缓存实例）。
 *
 * 语义与浏览器一致：
 *  - 「+」每次都真正新建一个标签（默认打开运行页），不做路径去重；
 *  - 侧栏 / 页内导航发生在「当前激活标签」里：路由变化会改写激活标签的路径与标题，
 *    所以标签既是入口也是「当前页」的别名；
 *  - 关闭激活标签后激活右邻（无右邻则左邻），始终至少保留一个标签。
 */
import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import type { RouteLocationNormalized } from 'vue-router'

export interface TabItem {
  id: string
  path: string
  title: string
}

/** 路由名 → 标签标题（与 AppRail 的导航命名保持同一套词汇） */
const ROUTE_TITLES: Record<string, string> = {
  dashboard: '运行',
  workspace: '空间',
  'workflow-editor': '工作流',
  'project-canvas': '编排',
  logs: '日志',
  datasources: '数据源',
  settings: '设置',
  lab: '测试页'
}

/**
 * 标签 id：时间戳 + 随机串，保证跨模块热更新（HMR 会重置一切模块级计数器）也唯一 ——
 * v-for 与 KeepAlive 都以 id 为 key，撞 key 的表现就是「新标签加不出来」。
 */
const nextId = (): string => `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`

function titleOf(route: RouteLocationNormalized): string {
  return ROUTE_TITLES[String(route.name ?? '')] ?? '页面'
}

export const useTabsStore = defineStore('tabs', () => {
  const tabs = ref<TabItem[]>([])
  const activeId = ref('')

  const active = computed(
    () => tabs.value.find((tab) => tab.id === activeId.value) ?? tabs.value[0]
  )

  /** 路由变化（无论来自标签切换还是侧栏导航）都落到当前激活标签上 */
  function syncRoute(route: RouteLocationNormalized): void {
    const current = tabs.value.find((tab) => tab.id === activeId.value)
    if (current) {
      current.path = route.fullPath
      current.title = titleOf(route)
      return
    }
    // 首次进入或全部关闭后的兜底：用当前路由建一个激活标签
    const tab: TabItem = { id: nextId(), path: route.fullPath, title: titleOf(route) }
    tabs.value.push(tab)
    activeId.value = tab.id
  }

  /** 新建标签：每次调用都真的新建一个（浏览器「+」语义），不做路径去重 */
  function open(path = '/dashboard', title = '运行'): void {
    const tab: TabItem = { id: nextId(), path, title }
    tabs.value.push(tab)
    activeId.value = tab.id
  }

  function select(id: string): void {
    const tab = tabs.value.find((item) => item.id === id)
    if (tab) activeId.value = id
  }

  /** 重命名标签：空名（纯空白）忽略，不打断当前编辑 */
  function rename(id: string, title: string): void {
    const tab = tabs.value.find((item) => item.id === id)
    const next = title.trim()
    if (tab && next) tab.title = next
  }

  function close(id: string): void {
    const index = tabs.value.findIndex((tab) => tab.id === id)
    if (index < 0 || tabs.value.length <= 1) return
    tabs.value.splice(index, 1)
    if (activeId.value === id) {
      const next = tabs.value[index] ?? tabs.value[index - 1]
      activeId.value = next.id
    }
  }

  return { tabs, activeId, active, syncRoute, open, select, rename, close }
})
