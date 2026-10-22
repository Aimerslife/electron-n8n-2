/**
 * 冷启动计时（验收标准第 7 条：安装后冷启动 ≤3s）。
 *
 * 计时起点用**进程创建时刻**而不是模块加载时刻：
 *   Electron 自身引导（加载二进制、初始化 V8 / Chromium）在 JS 跑起来之前就已经花了时间，
 *   只从模块加载算起会把这段最不可控的开销漏掉，报出来的数字就没有意义。
 *   `process.uptime()` 从进程创建起算，相减即可还原进程创建时刻。
 *
 * 里程碑按顺序记录，日志里能直接看出时间花在哪一段（数据库？调度器？渲染层首屏？）。
 */
import { mainLog } from './logger'

const processStartedAt = Date.now() - Math.round(process.uptime() * 1000)
const lastMarkAt = { value: processStartedAt }

/** 记录一个启动里程碑：既给出距进程创建的累计耗时，也给出与上一个里程碑的间隔 */
export function bootMark(label: string): void {
  const now = Date.now()
  mainLog.info(`冷启动：${label}`, {
    累计毫秒: now - processStartedAt,
    本段毫秒: now - lastMarkAt.value
  })
  lastMarkAt.value = now
}
