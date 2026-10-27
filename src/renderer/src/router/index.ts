import type { Component } from 'vue'
import { createRouter, createWebHashHistory } from 'vue-router'

/**
 * 懒加载路由包装器。
 *
 * 为什么要包一层：动态 import 失败时 vue-router 只会把错误抛给 console，
 * RouterView 会渲染成空注释节点 —— 用户看到的是「全黑页面」，没有任何线索。
 * 这里显式把 chunk 名与真实错误名/消息打出来，便于定位（生产环境同样生效）。
 */
function lazy(name: string, loader: () => Promise<unknown>) {
  return async (): Promise<Component> => {
    try {
      const module = (await loader()) as { default: Component }
      return module.default
    } catch (error) {
      const err = error as Error
      console.error(
        `[route] 加载 "${name}" 失败：${err?.name ?? 'Error'} · ${err?.message ?? String(error)}`,
        err?.stack ?? ''
      )
      throw error
    }
  }
}

/**
 * 使用 hash 路由：生产环境渲染进程从 file:// 加载，history 模式会失效。
 */
export const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    {
      path: '/',
      name: 'dashboard',
      component: lazy('DashboardView', () => import('@/views/DashboardView.vue'))
    },
    {
      path: '/workspace',
      name: 'workspace',
      component: lazy('WorkspaceView', () => import('@/views/WorkspaceView.vue'))
    },
    {
      path: '/workflow/:id',
      name: 'workflow-editor',
      component: lazy('WorkflowEditorView', () => import('@/views/WorkflowEditorView.vue')),
      props: true
    },
    {
      path: '/project/:id',
      name: 'project-canvas',
      component: lazy('ProjectCanvasView', () => import('@/views/ProjectCanvasView.vue')),
      props: true
    },
    {
      path: '/logs',
      name: 'logs',
      component: lazy('LogsView', () => import('@/views/LogsView.vue'))
    },
    {
      path: '/datasources',
      name: 'datasources',
      component: lazy('DataSourcesView', () => import('@/views/DataSourcesView.vue'))
    },
    {
      path: '/settings',
      name: 'settings',
      component: lazy('SettingsView', () => import('@/views/SettingsView.vue'))
    },
    {
      // 测试页：全窗口展示（隐藏标题栏 / 侧栏 / 状态栏），由页面内「进入控制台」返回
      path: '/lab',
      name: 'lab',
      component: lazy('LabView', () => import('@/views/LabView.vue')),
      meta: { fullscreen: true }
    },
    { path: '/:pathMatch(.*)*', redirect: '/' }
  ]
})
