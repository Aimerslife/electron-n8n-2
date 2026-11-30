/**
 * ESLint 9+ flat config（基建批 f2）。
 *
 * 基线原则：只拦「真错误」，不掺风格——格式统一交给 Prettier（eslint-config-prettier
 * 兜底关闭一切冲突规则）。TypeScript 侧类型与未用变量由 tsc/编辑器自查：
 *  - no-undef 关闭（TS 项目惯例，node/browser 全局无需人工维护清单）
 *  - 未用变量用 @typescript-eslint/no-unused-vars（带 _ 前缀豁免）
 *
 * 覆盖：src/**、tests/**、scripts/**、配置根（electron.vite.config.ts 等）。
 * 产物目录（out/release）与生成类型（*.d.ts）不入检。
 */
import js from '@eslint/js'
import tseslint from 'typescript-eslint'
import pluginVue from 'eslint-plugin-vue'
import prettierConfig from 'eslint-config-prettier'

export default tseslint.config(
  {
    ignores: ['out/**', 'release/**', 'node_modules/**', '.codebuddy/**', '**/*.d.ts']
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  // vue 文件：模板+TS 双解析（plugin 自带 vue-eslint-parser，script 内容交给 ts parser）
  ...pluginVue.configs['flat/essential'],
  {
    files: ['**/*.vue'],
    languageOptions: {
      parserOptions: { parser: tseslint.parser, ecmaVersion: 'latest', sourceType: 'module' }
    }
  },
  {
    rules: {
      // TS 项目：标识符正确性由 tsc 负责
      'no-undef': 'off',
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' }
      ],
      // any 在引擎/IPC 边界普遍存在，先警告不阻断
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-empty-object-type': 'off',
      // 项目事实：ChatView v-html 渲染消息、组件名有单词形态（Chat 等）
      'vue/no-v-html': 'off',
      'vue/multi-word-component-names': 'off',
      // 存量 11 处（NodeConfigPanel 10 / HttpEditor 1）：检查器直接改节点对象是既有架构，
      // 重构成 emit 链路属大改动，另行批次处理；先以警告保持可见
      'vue/no-mutating-props': 'warn'
    }
  },
  // 必须放最后：关闭所有与 Prettier 冲突的规则
  prettierConfig
)
