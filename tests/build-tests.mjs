/**
 * 测试构建脚本：用 esbuild JS API 打包全部测试入口。
 *
 * CLI 无法给相对路径 import 配 alias（Invalid alias name），所以用插件把
 * runner 的两个「重依赖」模块在测试期替换成内联 stub：
 *  - executors/browser：拉进 playwright-core + Electron，测试不碰真浏览器
 *  - utils/logger：顶层 log.initialize()，纯 node 进程跑不了
 *  - electron：`import { BrowserWindow } from 'electron'` 在纯 node 下拿到的是
 *    「可执行文件路径字符串」，命名导出直接 SyntaxError；html2png-core 会被
 *    node-spec / sandbox 间接拉进引擎测试，所以必须换成 stub。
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
        'export async function popupDiagnostics() { return null }',
        'export async function drainPopupsToLogger() {}',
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

/**
 * electron stub：html2png-core 只需要 BrowserWindow 与 app.getPath，
 * 引擎测试不会真的渲染，给最小实现即可（返回空字符串 / 临时目录也无妨，
 * 相关用例本来就不碰 html2png 的输出内容）。
 */
const stubElectron = {
  name: 'stub-electron-for-tests',
  setup(b) {
    b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'electron-stub' }))
    b.onLoad({ filter: /.*/, namespace: 'electron-stub' }, () => ({
      loader: 'js',
      contents: [
        'export class BrowserWindow {',
        '  constructor() {}',
        '  async loadURL() {}',
        '  async loadFile() {}',
        '  destroy() {}',
        '  webContents = {',
        '    async executeJavaScript() { return "" },',
        '    on() {},',
        '    once() {},',
        '    setWindowOpenHandler() {},',
        '    session: { setPermissionRequestHandler() {} }',
        '  }',
        '}',
        'export const app = { getPath: () => process.cwd(), isPackaged: false, on() {} }',
        // env-vars.service 进入引擎测试链（executors/workflow → activeEnvVars），
        // 假实现用对称字符串包装：语义测试只需要「加密后能解回原值」，不关心强度
        'export const safeStorage = {',
        '  isEncryptionAvailable: () => true,',
        '  encryptString: (s) => Buffer.from("__ENC__" + s, "utf8"),',
        '  decryptString: (b) => Buffer.from(String(b.toString("utf8")).slice(7), "utf8")',
        '}',
        'export default { BrowserWindow, app, safeStorage }'
      ].join('\n')
    }))
  }
}

/**
 * ai.service stub：executors/ai（ai.chat 节点）把 chatCompletion 拉进引擎测试链，
 * 真模块带 electron safeStorage + config.service（electron-store），纯 node 跑不了。
 * 测试用例通过 globalThis.__flowpilotAiChatMock 注入假实现（返回 {content, model?, usage?}）。
 */
const stubAiService = {
  name: 'stub-ai-service-for-tests',
  setup(b) {
    b.onResolve({ filter: /^\.\.?\/(\.\.?\/)?services\/ai\.service$/ }, (args) => ({
      path: args.path,
      namespace: 'ai-service-stub'
    }))
    b.onLoad({ filter: /.*/, namespace: 'ai-service-stub' }, () => ({
      loader: 'js',
      contents: [
        'export async function chatCompletion(messages, opts = {}) {',
        '  const impl = globalThis.__flowpilotAiChatMock',
        '  if (typeof impl !== "function") throw new Error("AI 服务未配置（测试环境未注入 __flowpilotAiChatMock）")',
        '  return impl(messages, opts)',
        '}'
      ].join('\n')
    }))
  }
}

await build({
  entryPoints: [
    'tests/smoke.test.ts',
    'tests/engine.test.ts',
    'tests/engine-runner.test.ts',
    'tests/vars.test.ts',
    'tests/ai-vision.test.ts',
    'tests/ai-errors.test.ts',
    'tests/ai-prompt.test.ts',
    'tests/log-truncate.test.ts',
    'tests/env-vars.test.ts',
    'tests/ai-knowledge.test.ts',
    'tests/preview-display.test.ts',
    'tests/mcp.test.ts'
  ],
  bundle: true,
  platform: 'node',
  format: 'esm',
  outdir: 'out',
  outExtension: { '.js': '.mjs' },
  alias: { '@shared': './src/shared' },
  plugins: [stubBrowser, stubLogger, stubElectron, stubAiService],
  // electron 不能留 external：留了就按原样 import，纯 node 下命名导出 SyntaxError
  // undici（sandbox/executors/http 的 fetch 实现）是纯 node cjs 包：external 走真包，
  // 打进 ESM bundle 会因 cjs 动态 require 直接崩（Dynamic require of node:assert）
  external: ['playwright-core', 'undici'],
  logLevel: 'warning'
})
