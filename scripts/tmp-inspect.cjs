/* 查看现有 page 工作流 graph 格式 + log:detail 结构 */
const { chromium } = require('d:/project/electron-n8n-2/node_modules/playwright-core')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
;(async () => {
  const browser = await chromium.connectOverCDP('http://127.0.0.1:9334')
  const page = browser.contexts()[0].pages()[0]
  const call = (ch, payload) =>
    page.evaluate(({ ch, payload }) => window.__ipc.invoke(ch, payload), { ch, payload }).then((r) => (r && r.data !== undefined ? r.data : r))
  const wfs = await call('workflow:list')
  const wf = wfs.find((w) => w.type === 'page' && !w.archived)
  const full = await call('workflow:get', { id: wf.id })
  const g = full.draft ?? full.graph
  console.log('graph nodes:', JSON.stringify(g.nodes.map((n) => ({ id: n.id, type: n.type, cfg: n.config }))))
  console.log('graph edges:', JSON.stringify(g.edges))
  console.log('node keys:', Object.keys(g.nodes[0]))
  process.exit(0)
})().catch((e) => { console.error('FAILED:', e.message); process.exit(1) })
