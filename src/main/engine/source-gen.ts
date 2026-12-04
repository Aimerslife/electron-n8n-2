/**
 * 源码生成：把节点图翻译成可读的 Playwright TypeScript 脚本。
 * 用于 M4 编辑器的「源码」面板与「导出为脚本」（P1）。
 */
import type { Workflow, WorkflowGraph, WorkflowNode } from '@shared/types'
import { activeEnvVars } from '@shared/env'
import { urlPathOf } from '../utils/url-path'

function quote(value: unknown): string {
  return JSON.stringify(value ?? '')
}

/**
 * 选择器统一为 Playwright 选择器引擎语法（拾取器产出的就是这种形态）：
 *   [data-testid="x"] | role=button[name="搜索"] | #id | text="确定" | css 路径 | xpath=//...
 * 因此这里可以无条件走 locator()。
 *
 * `frameSelector` 非空时先 `page.frameLocator(...)` 进入 iframe：
 * Playwright 的 locator 不会穿透 iframe，导出的脚本必须保留这一层，
 * 否则「画布上能跑、导出后元素找不到」。
 */
function locatorExpr(node: WorkflowNode, selectorOverride?: string): string {
  const selector = selectorOverride ?? String(node.config.selector ?? '')
  // 链式语法 `#outer >> #inner` 对应逐层 frameLocator，与引擎的解析保持一致
  const chain = String(node.config.frameSelector ?? '')
    .split('>>')
    .map((item) => item.trim())
    .filter(Boolean)
  const root = chain.reduce((expr, frameSelector) => `${expr}.frameLocator(${quote(frameSelector)})`, 'page')
  if (!selector) return `${root}.locator(/* 未设置选择器 */)`
  return `${root}.locator(${quote(selector)})`
}

function nodeToLines(node: WorkflowNode, index: number): string[] {
  const label = `// ${index + 1}. ${node.name}`
  const config = node.config ?? {}
  const timeout = Number(config.timeoutMs ?? 0)
  const options = timeout > 0 ? `, { timeout: ${timeout} }` : ''

  switch (node.type) {
    case 'manual.confirm': {
      // 导出脚本无法还原人工交互：醒目占位，提示使用者自行补人工确认逻辑
      const minutes = Number(config.timeoutMinutes ?? 30)
      const timeoutNote = minutes > 0 ? `（等待上限 ${minutes} 分钟，超时应走兜底分支）` : '（不限时）'
      return [label, `// 人工介入${timeoutNote}：请在此处加入人工确认逻辑（如 waitPendingApproval()），确认后继续`]
    }
    case 'browser.goto': {
      const waitUntil = String(config.waitUntil ?? 'domcontentloaded')
      return [label, `await page.goto(${quote(config.url)}, { waitUntil: ${quote(waitUntil)} })`]
    }
    case 'browser.click': {
      const button = String(config.button ?? 'left')
      const clickCount = Number(config.clickCount ?? 1)
      const clickOptions = [
        button !== 'left' ? `button: ${quote(button)}` : null,
        clickCount > 1 ? `clickCount: ${clickCount}` : null,
        timeout > 0 ? `timeout: ${timeout}` : null
      ].filter(Boolean)
      const suffix = clickOptions.length ? `, { ${clickOptions.join(', ')} }` : ''
      return [label, `await ${locatorExpr(node)}.click(${suffix.slice(2)})`]
    }
    case 'browser.fill': {
      return [label, `await ${locatorExpr(node)}.fill(${quote(config.value)}${options})`]
    }
    case 'browser.hover': {
      return [label, `await ${locatorExpr(node)}.hover(${options.slice(2)})`]
    }
    case 'browser.wait': {
      if (String(config.mode) === 'timeout') {
        return [label, `await page.waitForTimeout(${Number(config.timeoutMs ?? 1000)})`]
      }
      return [
        label,
        `await ${locatorExpr(node)}.waitFor({ state: 'visible'${timeout > 0 ? `, timeout: ${timeout}` : ''} })`
      ]
    }
    case 'browser.check': {
      const mode = String(config.mode ?? 'visible')
      const value = String(config.value ?? '')
      // 导出的脚本里存成布尔：分支判断直接读这个字段
      const variable = `data.${sanitizeKey(node.name)}Ok`
      if (mode === 'cookie') {
        return [
          label,
          `${variable} = (await context.cookies()).some((c) => c.name.toLowerCase() === ${quote(value)}.toLowerCase())`
        ]
      }
      if (mode === 'url') {
        return [
          label,
          `${variable} = page.url().toLowerCase().includes(${quote(value)}.toLowerCase())`
        ]
      }
      if (mode === 'text') {
        return [
          label,
          `${variable} = (await ${locatorExpr(node)}.innerText().catch(() => '')).includes(${quote(value)})`
        ]
      }
      return [label, `${variable} = await ${locatorExpr(node)}.isVisible().catch(() => false)`]
    }
    case 'browser.exists': {
      const variable = `data.${sanitizeKey(node.name)}Exists`
      return [label, `${variable} = await ${locatorExpr(node)}.count().then((n) => n > 0).catch(() => false)`]
    }
    case 'browser.extract': {
      const variable = `data.${sanitizeKey(node.name)}`
      const mode = String(config.mode ?? 'text')
      const multiple = config.multiple === true
      const base = locatorExpr(node)
      const target = multiple ? `${base}.all()` : base
      if (mode === 'value') {
        return [
          label,
          multiple
            ? `// 多元素输入值提取需在脚本模式下自行遍历`
            : `${variable} = await ${target}.inputValue()`
        ]
      }
      if (mode === 'attribute') {
        const attr = String(config.attribute ?? '')
        return [
          label,
          multiple
            ? `${variable} = await Promise.all((await ${base}.all()).map((el) => el.getAttribute(${quote(attr)})))`
            : `${variable} = await ${target}.getAttribute(${quote(attr)})`
        ]
      }
      const method = mode === 'html' ? 'innerHTML' : 'textContent'
      return [
        label,
        multiple
          ? `${variable} = await Promise.all((await ${base}.all()).map((el) => el.${method}()))`
          : `${variable} = await ${target}.${method}()`
      ]
    }
    case 'browser.screenshot': {
      const selector = String(config.selector ?? '')
      const fullPage = config.fullPage === true
      const file = `screenshots/${sanitizeKey(node.name)}.png`
      if (selector) {
        return [label, `await ${locatorExpr(node)}.screenshot({ path: ${quote(file)} })`]
      }
      return [label, `await page.screenshot({ path: ${quote(file)}, fullPage: ${fullPage} })`]
    }
    case 'browser.download': {
      return [
        label,
        `const [download] = await Promise.all([`,
        `  page.waitForEvent('download'${timeout > 0 ? `, { timeout: ${timeout} }` : ''}),`,
        `  ${locatorExpr(node)}.click()`,
        `])`,
        `data.${sanitizeKey(node.name)} = await download.path()`
      ]
    }
    case 'browser.upload': {
      const paths = String(config.filePath ?? '')
        .split(/[\r\n,]+/)
        .map((item) => item.trim())
        .filter(Boolean)
      const target = paths.length > 1 ? `[${paths.map((item) => quote(item)).join(', ')}]` : quote(paths[0] ?? '')
      return [label, `await ${locatorExpr(node)}.setInputFiles(${target}${options})`]
    }
    case 'browser.auth': {
      const pattern = String(config.loginPathPattern ?? '').trim().toLowerCase()
      const selector = String(config.checkSelector ?? '').trim()
      const loginUrl = String(config.loginUrl ?? '').trim()
      const key = sanitizeKey(node.name)
      const lines = [
        label,
        `// 登录状态检测：导出脚本以内嵌 storage-state.json 为前提；需要在无凭证时自动登录，请在此处手工补登录流程`
      ]

      // 登录网址优先：最终落地页不是登录页 = 有凭证（与引擎同一套判定）
      if (loginUrl) {
        const loginPath = urlPathOf(loginUrl)
        const canJudge = Boolean(pattern) || Boolean(loginPath && loginPath !== '/')
        if (canJudge) {
          const conditions: string[] = []
          // 未登录时会被 302 踢到登录页：路径变了不代表登录态有效，必须认特征片段
          if (pattern) {
            conditions.push(`${key}FinalUrl.toLowerCase().includes(${quote(pattern)})`)
          }
          if (loginPath && loginPath !== '/') {
            conditions.push(
              `new URL(${key}FinalUrl).pathname.replace(/\\/+$/, '') === ${quote(loginPath)}`
            )
          }
          lines.push(
            `await page.goto(${quote(loginUrl)}, { waitUntil: 'domcontentloaded' })`,
            `// 等重定向链落地：只读一次 URL 会把「302 踢到 /auth/login」误判成「登录成功」`,
            `const ${key}FinalUrl = await (async () => {`,
            `  let current = page.url()`,
            `  for (let i = 0; i < 40; i++) {`,
            `    await new Promise((resolve) => setTimeout(resolve, 120))`,
            `    const next = page.url()`,
            `    if (next === current) return next`,
            `    current = next`,
            `  }`,
            `  return page.url()`,
            `})()`,
            `const ${key}StillOnLogin = ${conditions.join(' || ')}`
          )
          if (selector) {
            lines.push(
              `const ${key}MarkVisible = await ${locatorExpr(node, selector)}.first().isVisible().catch(() => false)`,
              `// 登录标记元素存在时以它为准：SPA 可能停在 /login 但已渲染应用`,
              `const ${key}Authed = ${key}MarkVisible`
            )
          } else {
            lines.push(`const ${key}Authed = !${key}StillOnLogin`)
          }
          return lines
        }
      }

      lines.push(
        ...(pattern
          ? [`const ${key}UrlOk = !page.url().toLowerCase().includes(${quote(pattern)})`]
          : [`const ${key}UrlOk = true`])
      )
      if (selector) {
        lines.push(
          `const ${key}Authed = ${key}UrlOk && (await ${locatorExpr(node, selector)}.first().isVisible().catch(() => false))`
        )
      } else {
        lines.push(`const ${key}Authed = ${key}UrlOk`)
      }
      return lines
    }
    case 'flow.branch': {
      const expression = String(config.expression ?? '')
      return [
        label,
        `// 条件分支：导出脚本按线性执行，不含分支调度；需要分支时请在此处手工改写`,
        `const ${sanitizeKey(node.name)}Matched = Boolean(${expression})`
      ]
    }
    case 'flow.loop': {
      const expression = String(config.items ?? 'input')
      return [
        label,
        `// 循环节点：导出脚本按线性执行，不含子图迭代；需要循环时请在此处手工展开`,
        `const ${sanitizeKey(node.name)}Items = (${expression}) as unknown[]`
      ]
    }
    case 'flow.vars': {
      /**
       * 导出脚本里没有「运行变量表」：降级成空的局部对象 + 原配置注释。
       * 不尝试把 payload 解析成真实对象 —— 值里全是 `{{...}}` 模板，导出后
       * 必然要人工换成脚本里的变量，生成一个假精确的对象反而误导。
       */
      const preview = String(config.payload ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)
      return [
        label,
        `// 设置变量：变量表只在运行时存在，导出脚本请改写为普通对象。原配置：${preview || '（空）'}`,
        `const ${sanitizeKey(node.name)}Vars: Record<string, unknown> = {}`
      ]
    }
    case 'script.js': {
      const hasSource = String(config.dataSourceId ?? '').trim()
      return [
        label,
        `// 以下来自「JS 数据加工」节点，请在脚本模式下完善上下文`,
        ...(hasSource
          ? [`// 该节点内置数据源读取（${hasSource}）：导出脚本不含读库逻辑，请自行补齐 source`]
          : []),
        `data.${sanitizeKey(node.name)} = await (async (run: unknown) => {`,
        ...indent(String(config.code ?? '').split('\n'), 2),
        `})(data.${sanitizeKey(node.name)})`
      ]
    }
    case 'http.request': {
      return [
        label,
        `const ${sanitizeKey(node.name)}Res = await context.request.fetch(${quote(config.url)}, { method: ${quote(String(config.method ?? 'GET'))} })`,
        `data.${sanitizeKey(node.name)} = await ${sanitizeKey(node.name)}Res.json()`
      ]
    }
    default:
      return [label, `// 暂不支持的节点类型：${node.type}`]
  }
}

function sanitizeKey(name: string): string {
  const key = name.replace(/[^a-zA-Z0-9_$]/g, '_').replace(/^(\d)/, '_$1')
  return key || 'value'
}

function indent(lines: string[], level: number): string[] {
  const pad = '  '.repeat(level)
  return lines.map((line) => (line.trim() ? `${pad}${line}` : ''))
}

export function generatePlaywrightSource(
  workflow: Pick<Workflow, 'name' | 'targetUrl' | 'loginMode' | 'environment'>,
  graph: WorkflowGraph
): string {
  const sorted = [...graph.nodes].sort((a, b) => a.position.y - b.position.y)
  const lines: string[] = [
    `/**`,
    ` * ${workflow.name}`,
    ` * 由 FlowPilot 自动生成（只读参考）。`,
    ` */`,
    `import { chromium } from 'playwright-core'`,
    ``,
    `export async function run(): Promise<Record<string, unknown>> {`,
    `  const browser = await chromium.launch({ headless: true })`,
    `  const context = await browser.newContext({`,
    `    storageState: ${quote(workflow.loginMode === 'authed' ? 'storage-state.json' : undefined)}`,
    `  })`,
    `  const page = await context.newPage()`,
    `  const data: Record<string, unknown> = {}`,
    ``
  ]

  const hasGoto = sorted.some((n) => n.type === 'browser.goto')
  if (!hasGoto && workflow.targetUrl) {
    lines.push(`  await page.goto(${quote(workflow.targetUrl)})`, ``)
  }

  sorted.forEach((node, index) => {
    lines.push(...indent(nodeToLines(node, index), 1), ``)
  })

  lines.push(
    `  await browser.close()`,
    `  return data`,
    `}`,
    ``,
    `if (import.meta.url === \`file://\${process.argv[1]}\`) {`,
    `  run().then((data) => console.log(JSON.stringify(data, null, 2)))`,
    `}`,
    ``
  )

  /**
   * 环境变量在导出时**就地替换**：导出的脚本是给人在本机跑的，
   * 带着 `{{env.API_BASE}}` 出去只会多一步手工替换，而且容易被误解为脚本支持模板。
   * 数据引用 `{{run.x}}`（上游）/ `{{input.x}}`（工作流入参）保持原样（依赖运行时数据，无法静态求值）。
   */
  const env = activeEnvVars(workflow.environment)
  return lines
    .join('\n')
    .replace(/\{\{\s*env\.([A-Za-z0-9_]+)\s*\}\}/g, (match, key: string) => env[key] ?? match)
}
