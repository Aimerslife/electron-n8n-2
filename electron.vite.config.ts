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
        input: { index: resolve('src/main/index.ts') }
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
        dts: 'src/renderer/src/auto-imports.d.ts',
        vueTemplate: true
      })
    ],
    build: {
      rollupOptions: {
        input: { index: resolve('src/renderer/index.html') }
      },
      chunkSizeWarningLimit: 8000
    }
  }
})
