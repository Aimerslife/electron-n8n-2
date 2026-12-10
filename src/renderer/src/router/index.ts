import { createRouter, createWebHashHistory, type RouteRecordRaw } from 'vue-router'

/**
 * 路由表：页面一律用 `() => import(...)` 声明。
 *
 * 为什么不能用 defineAsyncComponent 包一层（旧 lazy() 写法）：
 * AsyncComponent 是在 RouterView **渲染阶段**才 resolve 的，与 App.vue 里
 * `<Transition mode="out-in"> + <KeepAlive>` 组合存在已知竞争 —— 实测每次路由
 * 切换都报 insertBefore / parentNode DOM 错误，真实数据下会直接打断渲染管线，
 * 表现为「点面包屑回到上级页面一片空白」。
 *
 * 而 vue-router 4 原生支持异步组件函数：import 在**导航阶段**完成（导航守卫等待），
 * RouterView 拿到的永远是已解析的同步组件，Transition 竞争随之消失。
 * chunk 加载失败的可见性由下方 router.onError 等价提供。
 */
const routes: RouteRecordRaw[] = [
  {
    // 启动页：默认进入控制台（普通用户先看到「能做什么」）；Lab 监控矩阵保留在侧栏入口
    path: '/',
    redirect: '/dashboard'
  },
  {
    path: '/dashboard',
    name: 'dashboard',
    component: () => import('@/views/DashboardView.vue')
  },
  {
    path: '/workspace',
    name: 'workspace',
    component: () => import('@/views/WorkspaceView.vue')
  },
  {
    // AI 聊天：自然语言构建整个流程（KeepAlive 缓存实例，切走再回会话还在）
    path: '/chat',
    name: 'chat',
    component: () => import('@/views/ChatView.vue')
  },
  {
    // 独立浏览器窗口：把页面编辑器的内嵌浏览器摘出去单独成窗，
    // 循环体编辑（内嵌画布被隐藏）时也能看画面 / 拾取元素；单例 detached 窗口直落此路由
    path: '/browser',
    name: 'browser-detached',
    component: () => import('@/views/BrowserDetachedView.vue')
  },
  {
    path: '/workflow/:id',
    name: 'workflow-editor',
    component: () => import('@/views/WorkflowEditorView.vue'),
    props: true
  },
  {
    path: '/project/:id',
    name: 'project-canvas',
    component: () => import('@/views/ProjectCanvasView.vue'),
    props: true
  },
  {
    path: '/logs',
    name: 'logs',
    component: () => import('@/views/LogsView.vue')
  },
  {
    path: '/datasources',
    name: 'datasources',
    component: () => import('@/views/DataSourcesView.vue')
  },
  {
    // 数据看板：列表态（无 id）/ 展示与编辑态（带 id，?edit=1 进编辑）
    path: '/board/:id?',
    name: 'board',
    component: () => import('@/views/BoardView.vue'),
    props: true
  },
  {
    // 结构化数据叙事报告：列表态（无 id）/ 渲染态（带 id）
    // 旧 M9 报告入口 /report 已并入，老链接重定向
    path: '/reportdoc/:id?',
    name: 'reportdoc',
    component: () => import('@/views/ReportDocView.vue'),
    props: true
  },
  // 旧 M9 报告入口已并入叙事报告；老链接带 id 重定向到对应文档
  { path: '/report/:id?', redirect: (to) => ({ path: `/reportdoc/${to.params.id ?? ''}` }) },
  {
    path: '/settings',
    name: 'settings',
    component: () => import('@/views/SettingsView.vue')
  },
  {
    // 测试页：全窗口展示（隐藏标题栏 / 侧栏 / 状态栏），由页面内「进入控制台」返回
    path: '/lab',
    name: 'lab',
    component: () => import('@/views/LabView.vue'),
    meta: { fullscreen: true }
  },
  { path: '/:pathMatch(.*)*', redirect: '/' }
]

/**
 * 使用 hash 路由：生产环境渲染进程从 file:// 加载，history 模式会失效。
 */
export const router = createRouter({
  history: createWebHashHistory(),
  routes
})

/**
 * 动态 import 失败时 vue-router 会中止导航，RouterView 停留在旧页面且只把错误
 * 抛给 onError —— 这里显式打出来，避免「点了没反应」却无线索（生产环境同样生效）。
 */
router.onError((error, to) => {
  console.error(
    `[route] 进入 "${to?.fullPath ?? '?'}" 失败：${error?.name ?? 'Error'} · ${error?.message ?? String(error)}`,
    error?.stack ?? ''
  )
})
