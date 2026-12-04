import { resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import vue from '@vitejs/plugin-vue'
import UnoCSS from 'unocss/vite'
import AutoImport from 'unplugin-auto-import/vite'

const alias = {
  '@shared': resolve('src/shared'),
  '@main': resolve('src/main'),
  '@': resolve('src/renderer/src')
}

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    resolve: { alias },
    build: {
      rollupOptions: {
        input: {
          index: resolve('src/main/index.ts'),
          // 启动期 VACUUM worker：独立 bundle，避免 Vite 的浏览器 worker 插件
          // 把 node:module / better-sqlite3 当成浏览器模块外置掉
          'db-maintenance.worker': resolve('src/main/store/db-maintenance.worker.ts'),
          // 表格数据解析 worker（xlsx dense 解析 + mtime 缓存，看板/引擎取数不阻塞主进程）
          'tabular.worker': resolve('src/main/services/tabular.worker.ts')
        }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    resolve: { alias },
    build: {
      rollupOptions: {
        input: { index: resolve('src/preload/index.ts') },
        // sandbox: true 要求 preload 必须是 CJS（Electron 的 ESM preload 仅支持 sandbox: false）
        output: {
          format: 'cjs',
          entryFileNames: '[name].cjs',
          chunkFileNames: '[name].cjs'
        }
      }
    }
  },
  renderer: {
    root: resolve('src/renderer'),
    resolve: { alias },
    plugins: [
      vue(),
      UnoCSS(),
      // 渲染层大量使用 ref/computed/useRouter 等未显式 import 的 API（见 auto-imports.d.ts），
      // 少了这个插件运行时会直接 ReferenceError。
      AutoImport({
        imports: ['vue', 'vue-router', 'pinia', '@vueuse/core'],
        // 绝对路径：dts 相对路径会按 renderer root（src/renderer）解析，
        // 曾经把生成物写到 src/renderer/src/renderer/src/ 嵌套目录（2026-12-03 清理）
        dts: resolve('src/renderer/src/auto-imports.d.ts'),
        vueTemplate: true
      })
    ],
    build: {
      rollupOptions: {
        input: { index: resolve('src/renderer/index.html') },
        output: {
          /**
           * 稳定的 vendor 分包边界。注意 Electron 走 file:// 本地加载，
           * 拆包没有「HTTP 并行下载」收益，意义在于：
           * 1) monaco（约 5MB）强制隔离——它是动态 import 按需加载，
           *    显式分组确保任何 import 路径变化都不会把它并进首屏 chunk；
           * 2) vue / primevue 生态独立成块，业务代码迭代时不打爆 vendor 缓存
           *    （keep-alive 场景重复解析的内存峰值也更可控）。
           */
          manualChunks(id) {
            if (!id.includes('node_modules')) return undefined
            if (id.includes('monaco-editor')) return 'monaco'
            if (id.includes('/primevue/') || id.includes('/@primevue/') || id.includes('primeicons')) {
              return 'primevue'
            }
            if (
              id.includes('/vue/') ||
              id.includes('/@vue/') ||
              id.includes('vue-router') ||
              id.includes('/pinia/')
            ) {
              return 'vue-vendor'
            }
            return undefined
          }
        }
      },
      chunkSizeWarningLimit: 8000
    }
  }
})
