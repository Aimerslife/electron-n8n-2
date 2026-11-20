/**
 * 共享秒级时钟：多个组件需要「每秒刷新一次」的当前时间（如运行卡片的
 * 已耗时展示），各自起 setInterval 会造成 N 卡 = N 个定时器 + 每秒 N 次
 * 响应式写。这里收敛为模块级单例时钟，引用计数归零后自动停表。
 */
import { ref } from 'vue'

const now = ref(Date.now())
let timer: number | undefined
let users = 0

function tick(): void {
  now.value = Date.now()
}

export function useSharedNow(): { now: typeof now; release: () => void } {
  users += 1
  if (timer === undefined) {
    timer = window.setInterval(tick, 1000)
    tick()
  }
  return {
    now,
    release() {
      users -= 1
      if (users <= 0 && timer !== undefined) {
        window.clearInterval(timer)
        timer = undefined
      }
    }
  }
}
