import { defineStore } from 'pinia'
import type { NodeStatus, RunEvent, RunInstance, RunNodeShot } from '@shared/types'
import type { StartRunPayload } from '@shared/api'
import { api, onEvent, ev } from '@/lib/api'
import { useUiStore } from './ui'

/** 运行域状态：Dashboard 卡片、节点实时着色、引擎状态栏共用同一份数据 */
export const useRunStore = defineStore('run', () => {
  const instances = ref<RunInstance[]>([])
  const timeline = ref<RunEvent[]>([])
  /** `${runId}:${nodeKey}` → NodeStatus，供流程图实时着色 */
  const nodeStatus = reactive<Record<string, NodeStatus>>({})
  const currentNodes = reactive<Record<string, string>>({})

  /**
   * 节点过程快照（测试运行）。
   * 每张是 base64 JPEG，条数必须设上限：长流程（几十个页面节点）不做裁剪会一直涨，
   * 编辑器开着一下午就是几百 MB。
   */
  const MAX_SHOTS = 60
  const shots = ref<RunNodeShot[]>([])
  function pushShot(shot: RunNodeShot): void {
    shots.value = [...shots.value.slice(-(MAX_SHOTS - 1)), shot]
  }

  const runningCount = computed(() => instances.value.filter((i) => i.status === 'running').length)
  const queuedCount = computed(() => instances.value.filter((i) => i.status === 'queued').length)
  const pausedCount = computed(() => instances.value.filter((i) => i.status === 'paused').length)
  const totalMemoryMb = computed(() =>
    instances.value.reduce((sum, i) => sum + (i.metric?.memoryMb ?? 0), 0)
  )
  const browserCount = computed(() =>
    instances.value.reduce((max, i) => Math.max(max, i.metric?.browserCount ?? 0), 0)
  )

  function statusOf(runId: string, nodeKey: string): NodeStatus {
    return nodeStatus[`${runId}:${nodeKey}`] ?? 'pending'
  }

  function resetRunNodeStates(runId: string): void {
    Object.keys(nodeStatus)
      .filter((key) => key.startsWith(`${runId}:`))
      .forEach((key) => delete nodeStatus[key])
    shots.value = shots.value.filter((shot) => shot.runId !== runId)
  }

  /**
   * 资源告警提示（M1）。
   * 每次运行只提示一次：实例数组每 1.5s 广播一次，不去重会变成刷屏。
   */
  const warnedQuota = new Set<string>()
  const warnedGlobal = new Set<string>()

  function notifyResourceWarnings(next: RunInstance[]): void {
    const ui = useUiStore()
    for (const instance of next) {
      const label = instance.projectName || instance.workflowName || instance.runId
      if (instance.overQuota && !warnedQuota.has(instance.runId)) {
        warnedQuota.add(instance.runId)
        ui.toast(`「${label}」内存超出项目配额`, 'warning', '可在项目检查器调高配额，或排查页面是否泄漏内存')
      }
      if (instance.memoryWarned && !warnedGlobal.has(instance.runId)) {
        warnedGlobal.add(instance.runId)
        ui.toast(`「${label}」触及全局内存水位`, 'warning', '已按设置中的内存策略处理，可在设置页调整上限')
      }
    }
  }

  async function refresh(): Promise<void> {
    instances.value = await api.run.instances()
    notifyResourceWarnings(instances.value)
  }

  async function start(payload: StartRunPayload): Promise<string> {
    const { runId } = await api.run.start(payload)
    resetRunNodeStates(runId)
    await refresh()
    return runId
  }

  async function stop(runId: string): Promise<void> {
    await api.run.stop(runId)
    await refresh()
  }

  async function pause(runId: string): Promise<void> {
    await api.run.pause(runId)
    await refresh()
  }

  async function resume(runId: string): Promise<void> {
    await api.run.resume(runId)
    await refresh()
  }

  const NODE_EVENT_TYPES: RunEvent['type'][] = ['node:start', 'node:success', 'node:failed']

  function pushEvent(event: RunEvent): void {
    if (event.nodeKey && event.status && NODE_EVENT_TYPES.includes(event.type)) {
      nodeStatus[`${event.runId}:${event.nodeKey}`] = event.status as NodeStatus
    }
    if (event.type === 'node:start' && event.nodeKey) {
      currentNodes[event.runId] = event.nodeName ?? event.nodeKey
    }
    timeline.value = [...timeline.value.slice(-299), event]
  }

  function bindEvents(): () => void {
    const offEvent = onEvent(ev.runEvent, (event) => {
      pushEvent(event)
      if (event.type === 'run:start' || event.type === 'run:end') void refresh()
    })
    const offInstances = onEvent(ev.runInstances, (next) => {
      instances.value = next
      notifyResourceWarnings(next)
    })
    const offShot = onEvent(ev.runShot, (shot) => pushShot(shot as RunNodeShot))
    return () => {
      offEvent()
      offInstances()
      offShot()
    }
  }

  return {
    instances,
    timeline,
    shots,
    nodeStatus,
    currentNodes,
    runningCount,
    queuedCount,
    pausedCount,
    totalMemoryMb,
    browserCount,
    statusOf,
    resetRunNodeStates,
    refresh,
    start,
    stop,
    pause,
    resume,
    bindEvents
  }
})
