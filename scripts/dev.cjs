#!/usr/bin/env node
/**
 * dev 启动器：带自定义堆参数拉起 electron-vite dev。
 *
 * 背景一：默认堆（semi-space 很小）扛不住本项目的 dev 编译（monaco 7MB /
 * echarts 1.7MB 等大依赖常驻 vite 图），多项目 dev 栈并存时触顶即
 * `Scavenger: semi-space copy Allocation failed - JavaScript heap out of
 * memory`（exit 134）。
 *
 * 背景二（2026-12-09 定案）：堆参数**不能**通过 NODE_OPTIONS 传。
 * NODE_OPTIONS 会被 electron-vite 拉起的所有子进程原样继承：
 *   - Electron main 进程忽略这两个 flag（heap_size_limit 仍 4192MB）；
 *   - utility/worker 进程会继承并**覆盖 new Worker() 的 resourceLimits**
 *     —— 实测 maxOldGenerationSizeMb:2048 的 worker，在只有
 *     `--max-semi-space-size=256` 时上限被抬到 2816MB，两个 flag 全给时
 *     4864MB，tabular-client.ts / db-maintenance.service.ts 的 OOM 护栏被
 *     静默废掉；且单独的 `--max-semi-space-size=256` 会让看板加载路径必崩
 *     （A/B/C 对照：无 flag 存活、仅 semi 3/3 exit 134、仅 old 存活）。
 * 故这里只把 flag 挂在 compiler 进程自己的命令行上（node 的 execArgv 不会
 * 传给子进程），并顺手把 NODE_OPTIONS 里的同类 flag 清掉，确保下游干净。
 */
/* eslint-disable @typescript-eslint/no-require-imports -- 启动器是 CJS（package.json 为 type: module） */
const { spawn } = require('node:child_process')
const path = require('node:path')

// 8GB 老生代 + 256MB semi-space：按本项目 dev 峰值留足余量。
// semi 128MB 仍出过 FATAL（2026-12-09：renderer 冷启动幸存者风暴，semi-space
// copy 时 committed 已被 OS 卡死）——256MB 是虚拟地址预留，平时不实际占用 commit，
// 只在冷启动峰值窗口多留翻页余量。
const HEAP_FLAGS = ['--max-old-space-size=8192', '--max-semi-space-size=256']

// 清掉 NODE_OPTIONS 里可能残留的堆参数（避免泄漏给 worker / electron 子进程）
const cleanedNodeOptions = (process.env.NODE_OPTIONS || '')
  .split(/\s+/)
  .filter((flag) => !/^--max-(old-space|semi-space)-size=/.test(flag))
  .join(' ')
  .trim()

const env = { ...process.env }
if (cleanedNodeOptions) env.NODE_OPTIONS = cleanedNodeOptions
else delete env.NODE_OPTIONS

const bin = path.resolve(__dirname, '..', 'node_modules', 'electron-vite', 'bin', 'electron-vite.js')
const child = spawn(process.execPath, [...HEAP_FLAGS, bin, 'dev'], { env, stdio: 'inherit' })
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)))
