import { defineStore } from 'pinia'
import type { RunPinRef } from '@shared/api'

/**
 * 项目画布「钉住输出」（方案 A）：把某个画布节点最近一次运行的输出钉住，
 * 之后的画布测试运行跳过该节点的真实执行、直接用钉住数据喂下游。
 *
 * 存储的是**引用**（runId + nodeKey）而不是数据本体：
 *  - 输出可能很大，引用持久化到 localStorage 毫无压力；
 *  - 真实数据一直在 run_record.context_json 里，主进程开跑前就地解析
 *    （engine/pinned），来源运行被删除时引用自然失效、开跑前会兜底丢弃；
 *  - 「上游数据」面板的「以此输出作为固定输入」天然就是钉某次历史运行的输出。
 */
export interface ProjectPin {
  /** 数据来源运行 ID */
  runId: string
  /** 钉住动作时间（展示「run_xxx @ 时间」用） */
  pinnedAt: string
}

const STORAGE_KEY = 'flowpilot.project-pins'

/** projectId → (nodeKey → pin) */
type PinTree = Record<string, Record<string, ProjectPin>>

function loadTree(): PinTree {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as PinTree
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

export const useProjectPinsStore = defineStore('projectPins', () => {
  const pins = ref<PinTree>(loadTree())

  function persist(): void {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(pins.value))
    } catch {
      // 持久化失败不致命：钉住是调试辅助，会话内仍可用
    }
  }

  function forProject(projectId: string | null | undefined): Record<string, ProjectPin> {
    return (projectId && pins.value[projectId]) || {}
  }

  function get(projectId: string | null | undefined, nodeKey: string): ProjectPin | null {
    return forProject(projectId)[nodeKey] ?? null
  }

  function isPinned(projectId: string | null | undefined, nodeKey: string): boolean {
    return get(projectId, nodeKey) !== null
  }

  function pin(projectId: string, nodeKey: string, runId: string): void {
    if (!pins.value[projectId]) pins.value[projectId] = {}
    pins.value[projectId][nodeKey] = { runId, pinnedAt: new Date().toISOString() }
    persist()
  }

  function unpin(projectId: string, nodeKey: string): void {
    const tree = pins.value[projectId]
    if (!tree || !tree[nodeKey]) return
    delete tree[nodeKey]
    if (!Object.keys(tree).length) delete pins.value[projectId]
    persist()
  }

  function toggle(projectId: string, nodeKey: string, runId: string): boolean {
    if (isPinned(projectId, nodeKey)) {
      unpin(projectId, nodeKey)
      return false
    }
    pin(projectId, nodeKey, runId)
    return true
  }

  /** 该项目全部钉住引用（画布测试运行 / 编辑器编排发送时随载荷带给主进程） */
  function refsOf(projectId: string | null | undefined): RunPinRef[] {
    return Object.entries(forProject(projectId)).map(([nodeKey, value]) => ({
      nodeKey,
      runId: value.runId
    }))
  }

  function clearProject(projectId: string): void {
    if (!pins.value[projectId]) return
    delete pins.value[projectId]
    persist()
  }

  return { pins, forProject, get, isPinned, pin, unpin, toggle, refsOf, clearProject }
})
