import { ref } from 'vue'
import { defineStore } from 'pinia'
import type { CustomNodeDef } from '@shared/node-spec'
import { registerCustomNodeSpecs } from '@shared/node-spec'
import { api } from '@/lib/api'

/**
 * 自定义节点（P2 开放）：持久化定义在主进程 SQLite，渲染层缓存一份并
 * 同步进 @shared/node-spec 的动态注册表 —— palette、NodeConfigPanel
 * 走 getNodeSpec/allNodeSpecs 就能拿到自定义节点，无需感知存储。
 */
export const useCustomNodesStore = defineStore('customNodes', () => {
  const defs = ref<CustomNodeDef[]>([])
  const loaded = ref(false)

  function syncSpecs(): void {
    registerCustomNodeSpecs(defs.value)
  }

  /** 启动/首次使用时拉取；幂等，失败时下次再试 */
  async function ensureLoaded(): Promise<void> {
    if (loaded.value) return
    loaded.value = true
    try {
      defs.value = await api.customNode.list()
    } catch (error) {
      loaded.value = false
      throw error
    } finally {
      syncSpecs()
    }
  }

  async function save(def: CustomNodeDef): Promise<CustomNodeDef> {
    const saved = await api.customNode.save({ def })
    const index = defs.value.findIndex((d) => d.id === saved.id)
    if (index >= 0) defs.value.splice(index, 1, saved)
    else defs.value.unshift(saved)
    syncSpecs()
    return saved
  }

  async function remove(id: string): Promise<void> {
    await api.customNode.remove(id)
    defs.value = defs.value.filter((d) => d.id !== id)
    syncSpecs()
  }

  return { defs, loaded, ensureLoaded, save, remove }
})
