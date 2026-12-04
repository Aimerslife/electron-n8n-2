/**
 * 机器人电源与灯光的跨页面共享状态。
 *
 * 机器人本体和 LAUNCH 开关都在 Lab 页，但状态必须全局化：
 *  - `powerOn`：电源开关（唯一事实源）。Lab 页的按钮 / 机器人本体读写它，
 *    侧边栏的「开关灯」按钮也翻转它；开 → 机器人唤醒，关 → 休眠——
 *    其它页面的橙色背光随之亮起 / 消失；
 *  - `light`：芯核灯光强度 0~1。Lab 页在位时由页面动画逐帧同步（节奏以页面为准），
 *    其它页面的背光透明度直接消费它；Lab 页不在位（从未挂载 / KeepAlive 被挤出）时
 *    由这里的兜底渐变接管，保证侧边开关灯在任何页面都有渐亮渐暗。
 */
import { defineStore } from 'pinia'
import { ref } from 'vue'

export const useRobotStore = defineStore('robot', () => {
  /** 机器人电源开关：开 = 照射中（其它页面显示橙色背光） */
  const powerOn = ref(false)

  /** 芯核灯光强度 0~1（Lab 页动画逐帧同步；无 Lab 动画时走兜底渐变） */
  const light = ref(0)

  /** Lab 页动画进行中：兜底渐变必须让位（页面逐帧写 light，节奏以页面为准） */
  let labAnimating = false
  let fallbackRaf = 0
  let forceZeroTimer = 0

  /** Lab 页在动画开始 / 结束（含卸载中断）时调用 */
  function setLabAnimating(on: boolean): void {
    labAnimating = on
    if (on) {
      stopFallback()
      return
    }
    // 动画结束或页面卸载：按电源目标接续兜底（数值已到位时 runFallback 自动空转）
    runFallback(powerOn.value ? 1 : 0)
  }

  function stopFallback(): void {
    if (fallbackRaf) {
      cancelAnimationFrame(fallbackRaf)
      fallbackRaf = 0
    }
  }

  function clearForceZero(): void {
    if (forceZeroTimer) {
      window.clearTimeout(forceZeroTimer)
      forceZeroTimer = 0
    }
  }

  /**
   * 兜底灯光渐变（Lab 页动画不在位时的侧边开关灯体验）：
   * light 从当前值缓动到目标值——渐亮慢（贴近唤醒节奏），渐暗快。
   */
  function runFallback(target: number): void {
    stopFallback()
    const from = light.value
    if (Math.abs(target - from) <= 0.001) {
      light.value = target
      return
    }
    const t0 = performance.now()
    const duration = target > from ? 2800 : 900
    const tick = (now: number): void => {
      if (labAnimating) {
        // Lab 页动画接管，兜底立即让位
        fallbackRaf = 0
        return
      }
      const k = Math.min(1, (now - t0) / duration)
      light.value = from + (target - from) * (1 - (1 - k) ** 3)
      if (k < 1) {
        fallbackRaf = requestAnimationFrame(tick)
      } else {
        fallbackRaf = 0
      }
    }
    fallbackRaf = requestAnimationFrame(tick)
  }

  function setPower(on: boolean): void {
    powerOn.value = on
    if (on) {
      clearForceZero()
      // Lab 动画不在位时补一段渐亮（侧边栏开关灯）；
      // Lab 唤醒动画收尾走到这里时 light 已是 1，不会重复触发。
      if (!labAnimating) runFallback(1)
      return
    }
    // 兜底：Lab 页可能在休眠动画结束前被卸载（灯光逐帧同步会中断），
    // 2.5 秒后强制归零，保证「关闭后其它页面背光一定消失」。
    clearForceZero()
    forceZeroTimer = window.setTimeout(() => {
      forceZeroTimer = 0
      if (!powerOn.value && !labAnimating) light.value = 0
    }, 2500)
    if (!labAnimating) runFallback(0)
  }

  function setLight(value: number): void {
    light.value = value
  }

  return { powerOn, light, setPower, setLight, setLabAnimating }
})
