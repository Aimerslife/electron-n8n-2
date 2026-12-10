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
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 自动扫描 tests/*.test.ts 作为入口：新增测试文件不再需要同时改
 * build-tests.mjs 与 package.json 两处硬编码清单（漏一处就静默不跑）。
 */
const testsDir = fileURLToPath(new URL('.', import.meta.url))
const testEntries = readdirSync(testsDir)
  .filter((f) => f.endsWith('.test.ts'))
  .sort()
  .map((f) => `tests/${f}`)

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
        '  static getAllWindows() { return [] }',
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
        // IPC 契约测试：捕获 handle() 注册的 handler，供测试直接调用（不启真实 Electron）
        'export const ipcMain = {',
        '  handlers: new Map(),',
        '  handle(channel, fn) { this.handlers.set(channel, fn) }',
        '}',
        'export const shell = { openExternal: async () => {} }',
        'export const clipboard = { writeText() {}, readText: () => "" }',
        'export const dialog = { showSaveDialog: async () => ({ canceled: true }), showOpenDialog: async () => ({ canceled: true }) }',
        // env-vars.service 进入引擎测试链（executors/workflow → activeEnvVars），
        // 假实现用对称字符串包装：语义测试只需要「加密后能解回原值」，不关心强度
        'export const safeStorage = {',
        '  isEncryptionAvailable: () => true,',
        '  encryptString: (s) => Buffer.from("__ENC__" + s, "utf8"),',
        '  decryptString: (b) => Buffer.from(String(b.toString("utf8")).slice(7), "utf8")',
        '}',
        'export default { BrowserWindow, app, safeStorage, ipcMain, shell, clipboard, dialog }'
      ].join('\n')
    }))
  }
}

/**
 * ai.service stub：executors/ai（ai.chat 节点）与 ai-workflow.service（生成/摘要/直答）
 * 把 chatCompletion 拉进引擎测试链，真模块带 electron safeStorage + config.service
 * （electron-store），纯 node 跑不了。测试用例通过 globalThis.__flowpilotAiChatMock
 * 注入假实现（返回 {content, model?, usage?}）；aiConfigured 经
 * globalThis.__flowpilotAiConfigured 覆写（缺省 true）。
 */
const stubAiService = {
  name: 'stub-ai-service-for-tests',
  setup(b) {
    // 同一模块两种相对形态：'./ai.service'（services 目录内部）与 '../services/ai.service'（引擎侧）
    b.onResolve({ filter: /^\.\.?\/(\.\.?\/)?(services\/)?ai\.service$/ }, (args) => ({
      path: args.path,
      namespace: 'ai-service-stub'
    }))
    b.onLoad({ filter: /.*/, namespace: 'ai-service-stub' }, () => ({
      loader: 'js',
      contents: [
        '// 与消费方实际使用的导出保持一致：少一个导出，全量测试就在打包阶段失败',
        'export function aiConfigured() {',
        '  const impl = globalThis.__flowpilotAiConfigured',
        '  return typeof impl === "function" ? impl() : true',
        '}',
        'export function broadcastAiNotice() {}',
        'export async function chatCompletion(messages, opts = {}) {',
        '  const impl = globalThis.__flowpilotAiChatMock',
        '  if (typeof impl !== "function") throw new Error("AI 服务未配置（测试环境未注入 __flowpilotAiChatMock）")',
        '  return impl(messages, opts)',
        '}'
      ].join('\n')
    }))
  }
}

/**
 * dao stub：ai-tools（P0 工具循环）把 workflow/run dao 拉进测试链，
 * 真 dao 依赖 better-sqlite3 单例库文件，纯 node 跑不了。测试用例经
 * globalThis.__flowpilotDaoMock 注入内存实现，每次调用现取（import 链
 * 先于测试顶层代码求值，不能在 stub 模块加载时缓存引用）。
 */
const stubDao = {
  name: 'stub-dao-for-tests',
  setup(b) {
    b.onResolve({ filter: /^\.\.?\/(\.\.?\/)?store\/dao\/(workflow|run|project)\.dao$/ }, (args) => {
      const kind = args.path.match(/(workflow|run|project)\.dao$/)[1]
      return { path: args.path, namespace: 'dao-stub-' + kind }
    })
    const contents = (kind) =>
      [
        '// 测试期内存 dao：每次调用从 globalThis.__flowpilotDaoMock 现取实现',
        'const mock = () => globalThis.__flowpilotDaoMock?.["' + kind + '"] ?? {}',
        kind === 'workflow'
          ? 'export const workflowDao = { summaries: (...a) => (mock().summaries ?? (() => []))(...a), get: (...a) => (mock().get ?? (() => null))(...a) }'
          : kind === 'run'
            ? 'export const runDao = { query: (...a) => (mock().query ?? (() => ({ items: [], total: 0 })))(...a), get: (...a) => (mock().get ?? (() => null))(...a), events: (...a) => (mock().events ?? (() => []))(...a) }'
            : 'export const projectDao = { all: (...a) => (mock().all ?? (() => []))(...a) }'
      ].join('\n')
    b.onLoad({ filter: /.*/, namespace: 'dao-stub-workflow' }, () => ({ loader: 'js', contents: contents('workflow') }))
    b.onLoad({ filter: /.*/, namespace: 'dao-stub-run' }, () => ({ loader: 'js', contents: contents('run') }))
    b.onLoad({ filter: /.*/, namespace: 'dao-stub-project' }, () => ({ loader: 'js', contents: contents('project') }))
  }
}

/**
 * 渲染层 `@/` 别名：tsconfig.web.json 的 paths 只在类型检查期生效，esbuild 不认。
 * 测试用例按相对路径 import 渲染层模块时，模块内部的 `@/lib/...` 仍需解析，
 * 这里把 `@/` 映射到 src/renderer/src 并补齐 .ts / .vue 扩展。
 */
const rendererRoot = fileURLToPath(new URL('../src/renderer/src/', import.meta.url))
const aliasRenderer = {
  name: 'alias-renderer-for-tests',
  setup(b) {
    b.onResolve({ filter: /^@\// }, (args) => {
      const base = join(rendererRoot, args.path.slice(2))
      for (const candidate of [base, `${base}.ts`, `${base}.vue`, join(base, 'index.ts')]) {
        if (existsSync(candidate)) return { path: candidate }
      }
      return { path: base }
    })
  }
}

await build({
  entryPoints: testEntries,
  bundle: true,
  platform: 'node',
  format: 'esm',
  outdir: 'out',
  outExtension: { '.js': '.mjs' },
  alias: { '@shared': './src/shared' },
  plugins: [aliasRenderer, stubBrowser, stubLogger, stubElectron, stubAiService, stubDao],
  // electron 不能留 external：留了就按原样 import，纯 node 下命名导出 SyntaxError
  // undici（sandbox/executors/http 的 fetch 实现）是纯 node cjs 包：external 走真包，
  // 打进 ESM bundle 会因 cjs 动态 require 直接崩（Dynamic require of node:assert）
  external: ['playwright-core', 'undici'],
  logLevel: 'warning'
})
