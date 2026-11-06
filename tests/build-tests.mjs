/**
 * 测试构建脚本：用 esbuild JS API 打包全部测试入口。
 *
 * CLI 无法给相对路径 import 配 alias（Invalid alias name），所以用插件把
 * runner 的两个「重依赖」模块在测试期替换成内联 stub：
 *  - executors/browser：拉进 playwright-core + Electron，测试不碰真浏览器
 *  - utils/logger：顶层 log.initialize()，纯 node 进程跑不了
 * 真实实现不受影响：typecheck 与应用运行仍走原模块。
 */
import { build } from 'esbuild'

/** 命中 runner → browser / index → browser 的相对导入，整文件替换为 stub */
const stubBrowser = {
  name: 'stub-browser-for-tests',
  setup(b) {
    b.onResolve({ filter: /^\.\.?\/(executors\/)?browser$/ }, (args) => ({
      path: args.path,
      namespace: 'browser-stub'
    }))
    b.onLoad({ filter: /.*/, namespace: 'browser-stub' }, () => ({
      loader: 'js',
      contents: [
        'export async function captureFailureScreenshot() { return null }',
        'export async function captureNodeShot() { return null }',
        'export function preserveRunBrowser() { return null }',
        'export async function releaseRunBrowser() {}'
      ].join('\n')
    }))
  }
}

/** 命中 utils/logger 的相对导入，替换为静默 stub */
const stubLogger = {
  name: 'stub-logger-for-tests',
  setup(b) {
    b.onResolve({ filter: /^\.\.?\/utils\/logger$/ }, (args) => ({
      path: args.path,
      namespace: 'logger-stub'
    }))
    b.onLoad({ filter: /.*/, namespace: 'logger-stub' }, () => ({
      loader: 'js',
      // 与 src/main/utils/logger.ts 的导出保持一致：少一个导出，全量测试就在打包阶段失败
      contents: [
        'const noop = { info() {}, warn() {}, error() {}, debug() {}, success() {} }',
        'export const logger = noop',
        'export const mainLog = noop',
        'export const engineLog = noop',
        'export const browserLog = noop',
        'export const dbLog = noop'
      ].join('\n')
    }))
  }
}

await build({
  entryPoints: [
    'tests/smoke.test.ts',
    'tests/engine.test.ts',
    'tests/engine-runner.test.ts'
  ],
  bundle: true,
  platform: 'node',
  format: 'esm',
  outdir: 'out',
  outExtension: { '.js': '.mjs' },
  alias: { '@shared': './src/shared' },
  plugins: [stubBrowser, stubLogger],
  external: ['playwright-core', 'electron'],
  logLevel: 'warning'
})
