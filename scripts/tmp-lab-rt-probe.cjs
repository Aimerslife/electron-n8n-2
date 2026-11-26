/* 临时探针：验证 RunTimeline「运行中实例始终有泳道」（LabView）
 * 场景：published + cron + armed 项目正式运行 → 泳道出现（is-run 标记）
 *       运行结束 → 泳道消失，回「待命 · 将在 xx 自动触发」
 */
const fs = require('fs')
const path = require('path')
const http = require('http')
const { spawn, execSync } = require('child_process')

const PORT = 9466
const ROOT = 'd:/project/electron-n8n-2'
const UD = path.join(process.env.TEMP, `flowpilot-verify-lab-${PORT}`)
const WS_DIR = path.join(UD, 'workspace')
const LOG = path.join(UD, 'probe.log')
const ELECTRON = path.join(ROOT, 'node_modules/electron/dist/electron.exe')

const results = []
const say = (line) => {
  results.push(line)
  fs.appendFileSync(LOG, line + '\n')
}
const pass = (name) => say(`PASS ${name}`)
const fail = (name, detail) => say(`FAIL ${name} :: ${detail}`)

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }

function getJSON(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let buf = ''
      res.on('data', (c) => (buf += c))
      res.on('end', () => { try { resolve(JSON.parse(buf)) } catch (e) { reject(e) } })
    }).on('error', reject)
  })
}

async function main() {
  fs.mkdirSync(WS_DIR, { recursive: true })
  fs.writeFileSync(path.join(UD, 'config.json'), JSON.stringify({ workspaceDir: WS_DIR }), 'utf8')

  const proc = spawn(ELECTRON, ['.', `--remote-debugging-port=${PORT}`, `--user-data-dir=${UD}`], {
    cwd: ROOT, stdio: 'ignore'
  })

  try {
    // 等 CDP 就绪
    let ready = false
    for (let i = 0; i < 60 && !ready; i++) {
      await sleep(1000)
      try { await getJSON(`http://127.0.0.1:${PORT}/json/version`); ready = true } catch {}
    }
    if (!ready) throw new Error('CDP not ready')
    say('OK cdp-ready')

    // 挑主窗口 page，直连 webSocketDebuggerUrl
    const list = await getJSON(`http://127.0.0.1:${PORT}/json/list`)
    const page = list.find((t) => t.type === 'page')
    if (!page) throw new Error('no page target')
    const ws = new WebSocket(page.webSocketDebuggerUrl)
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j })
    let seq = 0
    const pending = new Map()
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data)
      if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id) }
    }
    const send = (method, params) => new Promise((resolve, reject) => {
      const id = ++seq
      pending.set(id, (m) => m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m))
      ws.send(JSON.stringify({ id, method, params }))
    })
    const evalJS = async (expression) => {
      const m = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
      if (m.result.exceptionDetails) throw new Error('page exception: ' + JSON.stringify(m.result.exceptionDetails).slice(0, 300))
      return m.result.result.value
    }
    const waitReady = async () => {
      for (let i = 0; i < 60; i++) {
        const st = await evalJS(`({rs: document.readyState, ipc: typeof window.__ipc, hash: location.hash})`)
        if (st.rs === 'complete' && st.ipc === 'object') return st
        await sleep(1000)
      }
      throw new Error('page not ready')
    }
    const st = await waitReady()
    say(`OK page-ready hash=${st.hash}`)

    // IPC 调用（解包 + ok:false 折叠错误）
    const invoke = async (ch, payload) => {
      const expr = `(window.__ipc.invoke(${JSON.stringify(ch)}, ${JSON.stringify(payload || {})}))`
      const r = await evalJS(expr)
      if (r && typeof r === 'object' && r.ok === false) throw new Error(`${ch} -> ${r.error}`)
      return r && typeof r === 'object' && 'data' in r ? r.data : r
    }

    // 1. 建长跑工作流（22s 忙等）
    const wf = await invoke('workflow:create', { name: 'PROBE-RT流', type: 'script' })
    const BUSY = 'const t0 = Date.now()\nwhile (Date.now() - t0 < 22000) {}\nreturn { done: true }'
    await invoke('workflow:saveGraph', {
      id: wf.id,
      graph: {
        nodes: [{
          id: 's1', type: 'script.js', name: '长跑', position: { x: 120, y: 80 },
          inputs: [], outputs: [{ key: 'result', label: '结果', dataType: 'any' }],
          config: { code: BUSY }
        }],
        edges: []
      }
    })
    const ver = await invoke('workflow:publish', { id: wf.id })
    say(`OK workflow ${wf.id} version ${ver.id}`)

    // 2. 项目：cron + 画布 + 发布
    const proj = await invoke('project:create', { name: 'PROBE-RT项目' })
    await invoke('project:update', { id: proj.id, triggerType: 'cron', cronExpr: '0 3 * * *' })
    await invoke('project:saveCanvas', {
      id: proj.id,
      canvas: {
        nodes: [{ nodeKey: 'n1', kind: 'workflow', workflowId: wf.id, projectId: null, versionId: ver.id, position: { x: 80, y: 60 } }],
        edges: []
      }
    })
    await invoke('project:publish', { id: proj.id })
    const pj = await invoke('project:get', { id: proj.id })
    say(`OK project ${proj.id} status=${pj.status} trigger=${pj.triggerType}`)

    // 3. 正式运行（isTest:false → 点亮 armed）
    const startRes = await invoke('run:start', { projectId: proj.id, isTest: false, headless: true, trigger: 'manual' })
    const runId = startRes.runId || startRes.id || (typeof startRes === 'string' ? startRes : null)
    say(`OK run-started runId=${runId}`)

    // 4. 回 LabView，等泳道出现（is-run 标记）
    await evalJS(`location.hash = '#/lab'; 'ok'`)
    let laneOK = null
    for (let i = 0; i < 20 && !laneOK; i++) {
      await sleep(1500)
      laneOK = await evalJS(`(() => {
        const run = document.querySelector('button.is-run')
        const header = document.body.innerText
        return {
          hasRun: !!run,
          title: run ? run.getAttribute('title') : '',
          laneHit: header.includes('PROBE-RT项目'),
          headerHit: header.includes('1 个运行中的定时实例')
        }
      })()`)
    }
    if (!laneOK) return fail('lane-visible-while-running', 'button.is-run never appeared')
    laneOK.hasRun ? pass('A1 泳道出现（button.is-run）') : fail('A1 泳道出现', 'missing')
    ;(laneOK.title || '').includes('正在运行') && (laneOK.title || '').includes('PROBE-RT项目')
      ? pass(`A2 横条悬浮说明含项目名与「正在运行」 | ${laneOK.title}`)
      : fail('A2 横条悬浮说明', laneOK.title)
    laneOK.laneHit ? pass('A3 泳道标签含项目名') : fail('A3 泳道标签', 'name missing')
    laneOK.headerHit ? pass('A4 头部「1 个运行中的定时实例」') : fail('A4 头部计数', 'not found')

    // 5. 等运行结束（22s 忙等 + 收尾）
    let finished = false
    for (let i = 0; i < 60 && !finished; i++) {
      await sleep(2000)
      try {
        const det = await invoke('log:detail', { runId })
        if (det && det.record && det.record.status !== 'running' && det.record.status !== 'queued') {
          finished = true
          say(`OK run-finished status=${det.record.status}`)
        }
      } catch {}
    }
    finished ? pass('B0 运行结束（success）') : fail('B0 运行结束', 'timeout')

    // 6. 泳道消失 → 回待命文案
    let gone = null
    for (let i = 0; i < 15; i++) {
      await sleep(1500)
      gone = await evalJS(`(() => {
        const t = document.body.innerText
        return {
          runGone: !document.querySelector('button.is-run'),
          standby: t.includes('当前没有实例在运行') && t.includes('自动触发') && t.includes('PROBE-RT项目')
        }
      })()`)
      if (gone && gone.runGone && gone.standby) break
    }
    gone && gone.runGone ? pass('B1 运行结束泳道消失') : fail('B1 泳道消失', JSON.stringify(gone))
    gone && gone.standby ? pass('B2 待命文案（PROBE-RT项目 · 自动触发）') : fail('B2 待命文案', JSON.stringify(gone))

    // 清理
    try { await invoke('project:remove', { id: proj.id }) } catch { try { await invoke('project:delete', { id: proj.id }) } catch {} }
    try { await invoke('workflow:remove', { id: wf.id }) } catch {}
  } catch (e) {
    fail('fatal', e.message)
  } finally {
    try { execSync(`taskkill /pid ${proc.pid} /T /F`, { stdio: 'ignore' }) } catch {}
  }
  say('DONE')
  const fails = results.filter((l) => l.startsWith('FAIL')).length
  const passes = results.filter((l) => l.startsWith('PASS')).length
  console.log(`RESULT pass=${passes} fail=${fails}`)
}

main().then(() => process.exit(0)).catch((e) => { console.error('FATAL', e); process.exit(1) })
