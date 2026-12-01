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
   * 成功后常驻的运行卡片。
   *
   * 语义：点过运行、正常跑完（success）的实例会一直留在「运行实例」墙里；
   * 只有三种情况会离开：人为停止、发生异常（failed/stopped），或该项目又跑了一次。
   * 与下方「发布的实例」列表不是互斥关系——列表是项目管理视图，墙是运行状态视图。
   */
  const finished = ref<RunInstance[]>([])

  /**
   * 正在启动中的 runId。
   *
   * 一次运行往往不到 1 秒，而实例列表（activeRuns 投影）是按采样节拍广播的：
   * 很可能「开始了」还没广播出实例、「结束了」的 run:end 就已经到了。
   * 这段空窗期里 UI 会显示成「已完成」（因为墙上有常驻卡片），但用户体验上它就是在跑。
   * 用事件流补上这个窗口：run:start 记上、run:end 摘掉。
   */
  const pendingRuns = ref<string[]>([])
  /** runId → projectId：实例广播还没到达时，用事件流补住「启动中」这一段 */
  const pendingProjects = new Map<string, string | null>()

  const pendingCount = computed(() => pendingRuns.value.length)

  /**
   * 某个项目此刻是否正在运行/排队/暂停（正式运行）。
   *
   * 测试运行不进入运行墙，由画布页自己的 activeRunId 管；这里只服务实例入口的
   * 防重入：实例列表按采样节拍刷新，刚点运行的几百毫秒里列表还是空的，
   * 所以要同时看 pendingRuns 里记下的 projectId。
   */
  function isProjectBusy(projectId: string | null | undefined): boolean {
    if (!projectId) return false
    for (const runId of pendingRuns.value) {
      if (pendingProjects.get(runId) === projectId) return true
    }
    return instances.value.some(
      (item) =>
        item.projectId === projectId &&
        !item.isTest &&
        (item.status === 'running' || item.status === 'queued' || item.status === 'paused')
    )
  }

  /**
   * 刚结束运行的余晖（工作区类型徽标绿光用）。
   *
   * 快速工作流（单工作流测试运行往往 <3s）跑完时，用户多半还没切到工作区页，
   * 只按「实例还在运行」亮灯的话绿光永远看不见。run:end 时把该 run 涉及的
   * 工作流记在这里（结束时刻），视图层据此在余晖窗口内继续闪烁。
   */
  const GLOW_AFTERGLOW_MS = 12_000
  const recentGlow = reactive<Record<string, number>>({})
  /** runId → 该 run 涉及的工作流 id（run:start 记下，run:end 写入余晖） */
  const runWorkflows: Record<string, string[]> = {}

  function trackRunWorkflows(runId: string, projectId: string | null, workflowId: string | null): void {
    const ids = new Set<string>()
    if (workflowId) ids.add(workflowId)
    // 项目运行：实例投影可能尚未广播（采样节拍），拿得到就把编排引用一起记上
    const live = instances.value.find((item) => item.runId === runId)
    if (live?.workflowId) ids.add(live.workflowId)
    for (const ref of live?.orchestrated ?? []) ids.add(ref.workflowId)
    if (ids.size) runWorkflows[runId] = [...ids]
    void projectId
  }

  /** 余晖是否仍然有效（视图的时钟跳动的驱动下查询） */
  function inGlowAfterglow(workflowId: string, now: number): boolean {
    const endedAt = recentGlow[workflowId]
    return endedAt !== undefined && now - endedAt < GLOW_AFTERGLOW_MS
  }

  function cardKey(instance: RunInstance): string {
    return instance.projectId ?? instance.runId
  }

  function upsertFinished(instance: RunInstance): void {
    const key = cardKey(instance)
    finished.value = [...finished.value.filter((item) => cardKey(item) !== key), instance]
  }

  function dropFinished(projectId: string | null, runId?: string): void {
    finished.value = finished.value.filter((item) => {
      if (runId && item.runId === runId) return false
      return !projectId || item.projectId !== projectId
    })
  }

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

  /** 操作后刷新投影：失败不打断 UI（宁可留旧数据，也不能让按钮抛错卡住） */
  async function refreshQuiet(): Promise<void> {
    await refresh().catch(() => undefined)
  }

  /**
   * 启动运行并返回完整的启动结果（含主进程开跑前丢弃的钉住引用）。
   * 画布「钉住输出」（方案 A）需要 droppedPins 做失效提示，普通调用方用 start 即可。
   *
   * 实例投影刷新不等待：runId 必须在收到启动应答后立即交还调用方（画布同步绑定
   * activeRunId），否则快速失败的 run:end 会在刷新等待的 IPC 空窗里到达、被画布的
   * runId 过滤丢弃，输出面板永远停在「运行中」转圈。
   */
  async function startFull(payload: StartRunPayload) {
    const result = await api.run.start(payload)
    resetRunNodeStates(result.runId)
    void refreshQuiet()
    return result
  }

  async function start(payload: StartRunPayload): Promise<string> {
    const { runId } = await startFull(payload)
    return runId
  }

  /**
   * 停止运行。返回 false 表示主进程里没有这条运行（残留的「运行中」卡片），
   * 调用方据此提示「已结束」而不是假报「停止成功」。
   */
  async function stop(runId: string): Promise<boolean> {
    const result = await api.run.stop(runId)
    await refreshQuiet()
    // 乐观兜底：主进程已经结束的实例立即从投影摘掉，避免幽灵卡片等下一拍广播
    if (result && result.ok === false) instances.value = instances.value.filter((item) => item.runId !== runId)
    return !result || result.ok !== false
  }

  async function pause(runId: string): Promise<boolean> {
    const result = await api.run.pause(runId)
    await refreshQuiet()
    return !result || result.ok !== false
  }

  async function resume(runId: string): Promise<boolean> {
    const result = await api.run.resume(runId)
    await refreshQuiet()
    return !result || result.ok !== false
  }

  /** 人工介入响应（manual.confirm）：主进程校验（requireNote 等）失败会抛错 */
  async function respond(
    runId: string,
    payload: { nodeKey: string; action: 'confirm' | 'reject'; note?: string }
  ): Promise<void> {
    await api.run.respond(runId, payload)
    await refresh()
  }

  const NODE_EVENT_TYPES: RunEvent['type'][] = ['node:start', 'node:waiting', 'node:success', 'node:failed']

  function pushEvent(event: RunEvent): void {
    if (event.nodeKey && event.status && NODE_EVENT_TYPES.includes(event.type)) {
      nodeStatus[`${event.runId}:${event.nodeKey}`] = event.status as NodeStatus
    }
    if (event.type === 'node:start' && event.nodeKey) {
      currentNodes[event.runId] = event.nodeName ?? event.nodeKey
    }
    /**
     * 常驻逻辑：
     *  - 新一轮开始：清掉该项目上一次的结束态卡片（实时卡片接手）；
     *  - 成功结束：留一张终态卡片常驻；
     *  - 停止 / 失败：不留卡片，项目回到「发布的实例」。
     */
    if (event.type === 'run:start') {
      // 测试运行不上运行面板：状态灯「启动中」瞬态也不为它点亮
      if (event.isTest) {
        trackRunWorkflows(event.runId, event.projectId, event.workflowId)
        return
      }
      if (!pendingRuns.value.includes(event.runId)) {
        pendingRuns.value = [...pendingRuns.value, event.runId]
        pendingProjects.set(event.runId, event.projectId ?? null)
        // 兜底：万一 run:end 丢失（进程崩溃等），60s 后自动摘掉，避免状态灯永远停在「运行中」
        window.setTimeout(() => {
          pendingRuns.value = pendingRuns.value.filter((id) => id !== event.runId)
          pendingProjects.delete(event.runId)
        }, 60_000)
      }
      trackRunWorkflows(event.runId, event.projectId, event.workflowId)
      const live = instances.value.find((item) => item.runId === event.runId)
      dropFinished(live?.projectId ?? event.projectId)
    }
    if (event.type === 'run:end') {
      pendingRuns.value = pendingRuns.value.filter((id) => id !== event.runId)
      pendingProjects.delete(event.runId)
      const snapshot = instances.value.find((item) => item.runId === event.runId)
      // 余晖：该 run 涉及的工作流在结束后一小段时间内继续亮（快速运行也看得见）
      const glowIds = new Set(runWorkflows[event.runId] ?? [])
      delete runWorkflows[event.runId]
      if (snapshot?.workflowId) glowIds.add(snapshot.workflowId)
      for (const ref of snapshot?.orchestrated ?? []) glowIds.add(ref.workflowId)
      if (!glowIds.size && event.workflowId) glowIds.add(event.workflowId)
      const endedAt = Date.now()
      for (const id of glowIds) recentGlow[id] = endedAt
      if (snapshot && event.status === 'success') {
        /**
         * 正式运行成功后一律常驻运行墙（manual / cron / upstream 同等对待）：
         * 定时触发的运行跑完同样留在「运行中的实例」区域展示结果，
         * 不再落回「发布的实例」待命区（用户视角里跑完一轮是运行结果，必须可回看）。
         * 常驻卡片按项目去重（cardKey）；新一轮 run:start 清掉上轮卡片由实时卡片接手。
         */
        upsertFinished({
          ...snapshot,
          status: 'success',
          elapsedMs: event.durationMs ?? snapshot.elapsedMs
        })
      } else if (snapshot) {
        dropFinished(snapshot.projectId, snapshot.runId)
      }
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
    finished,
    pendingCount,
    nodeStatus,
    currentNodes,
    recentGlow,
    inGlowAfterglow,
    isProjectBusy,
    runningCount,
    queuedCount,
    pausedCount,
    totalMemoryMb,
    browserCount,
    statusOf,
    respond,
    resetRunNodeStates,
    refresh,
    start,
    startFull,
    stop,
    pause,
    resume,
    bindEvents
  }
})
