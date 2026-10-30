/**
 * 机器人电源与灯光的跨页面共享状态。
 *
 * 机器人本体和 LAUNCH 开关都在 Lab 页，但状态必须全局化：
 *  - `powerOn`：电源开关（唯一事实源）。Lab 页的按钮 / 机器人本体读写它，
 *    开 → 机器人唤醒，关 → 休眠——其它页面的橙色背光随之亮起 / 消失；
 *  - `light`：芯核灯光强度 0~1，由 Lab 页机器人动画逐帧同步，
 *    其它页面的背光透明度直接消费它，所以亮度渐变与机器人动画同节奏。
 */
import { defineStore } from 'pinia'
import { ref } from 'vue'

export const useRobotStore = defineStore('robot', () => {
  /** 机器人电源开关：开 = 照射中（其它页面显示橙色背光） */
  const powerOn = ref(false)

  /** 芯核灯光强度 0~1（与 Lab 页机器人动画同源、逐帧同步） */
  const light = ref(0)

  function setPower(on: boolean): void {
    powerOn.value = on
    if (!on) {
      // 兜底：Lab 页可能在休眠动画结束前被卸载（灯光逐帧同步会中断），
      // 2.5 秒后强制归零，保证「关闭后其它页面背光一定消失」。
      window.setTimeout(() => {
        if (!powerOn.value) light.value = 0
      }, 2500)
    }
  }

  function setLight(value: number): void {
    light.value = value
  }

  return { powerOn, light, setPower, setLight }
})
