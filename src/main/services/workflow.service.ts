import type { CreateWorkflowPayload, PreviewScriptResult, UpdateWorkflowPayload } from '@shared/api'
import type { Workflow, WorkflowGraph, WorkflowSummary, WorkflowType, WorkflowVersion } from '@shared/types'
import { createNodeFromSpec } from '@shared/node-spec'
import { createDefaultEnvironment } from '@shared/env'
import { workflowDao } from '../store/dao/workflow.dao'
import { runDao } from '../store/dao/run.dao'
import { generatePlaywrightSource } from '../engine/source-gen'
import { browserPool } from '../playwright/pool'
import { removeStorageState } from '../playwright/storage-state'
import { getSettings } from './config.service'

/**
 * 标签归一化（M3）：去空白、去重、单条截断 32 字、最多 20 个。
 * undefined 表示「不修改」——与 update 的字段缺省语义保持一致。
 */
/** 目录归一（M3）：去空白、截断 60 字，空串 → null（未分类） */
function normalizeFolder(raw: string | null | undefined): string | null {
  const text = (raw ?? '').trim().slice(0, 60)
  return text || null
}

function normalizeTags(raw: string[] | undefined): string[] | undefined {
  if (!raw) return undefined
  const out: string[] = []
  for (const item of raw) {
    const tag = item.trim().slice(0, 32)
    if (tag && !out.includes(tag)) out.push(tag)
    if (out.length >= 20) break
  }
  return out
}

/** 新建工作流时给一个可立即运行的最小图，避免用户面对空画布 */
const STARTER_GRAPH: Record<WorkflowType, () => WorkflowGraph> = {
  script: () => ({ nodes: [createNodeFromSpec('script.js', { x: 60, y: 60 })], edges: [] }),
  http: () => ({ nodes: [createNodeFromSpec('http.request', { x: 60, y: 60 })], edges: [] }),
  page: () => ({ nodes: [createNodeFromSpec('browser.goto', { x: 60, y: 60 })], edges: [] })
}

export const workflowService = {
  list(payload: { includeArchived?: boolean; type?: WorkflowType | 'all' } = {}): WorkflowSummary[] {
    const summaries = workflowDao.summaries(payload.includeArchived ?? false, payload.type ?? 'all')
    const lastRuns = runDao.lastRunsByWorkflow()
    return summaries.map((summary) => {
      const runId = lastRuns.get(summary.id)
      return { ...summary, lastRun: runId ? runDao.get(runId) : null }
    })
  },

  get(id: string): Workflow | null {
    return workflowDao.get(id)
  },

  create(payload: CreateWorkflowPayload): Workflow {
    const name = payload.name.trim() || '未命名工作流'
    return workflowDao.insert({
      name,
      type: payload.type,
      description: payload.description ?? null,
      tags: normalizeTags(payload.tags),
      folder: normalizeFolder(payload.folder),
      // AI 卡片场景草稿给空图：卡片语义是「还没生成实现」；
      // 普通新建保持默认模板（打开就能看到示例节点）
      draft: payload.card ? { nodes: [], edges: [] } : STARTER_GRAPH[payload.type](),
      targetUrl: payload.targetUrl ?? null,
      loginMode: payload.loginMode ?? 'guest',
      credentialId: payload.credentialId ?? null,
      environment: createDefaultEnvironment(),
      card: payload.card ?? null
    })
  },

  async update(payload: UpdateWorkflowPayload): Promise<Workflow> {
    const before = workflowDao.get(payload.id)
    const next = workflowDao.update(payload.id, {
      name: payload.name,
      type: payload.type,
      description: payload.description,
      tags: normalizeTags(payload.tags),
      draft: payload.draft,
      targetUrl: payload.targetUrl,
      loginMode: payload.loginMode,
      credentialId: payload.credentialId,
      environment: payload.environment,
      popupPolicy: payload.popupPolicy,
      card: payload.card,
      archived: payload.archived
    })
    if (!next) throw new Error('工作流不存在')

    /**
     * 换绑 / 解绑凭证：清掉「按工作流 id 存」的登录态。
     *
     * 那个快照属于旧凭证（或绑定凭证之前的手动登录），留在磁盘上会被
     * `loadStorage()` 在凭证快照缺失时回退命中 —— 表现就是
     * 「删除了凭证 / 换了凭证，登录状态检测还说有凭证」。
     * 会话也必须先关：关闭时它们会把当前 Cookie 写回同一个文件。
     */
    const credentialChanged =
      Boolean(before) &&
      payload.credentialId !== undefined &&
      (before?.credentialId ?? null) !== (payload.credentialId ?? null)
    if (credentialChanged) {
      await browserPool.closeForWorkflows([next.id]).catch(() => 0)
      removeStorageState(getSettings().workspaceDir, next.id)
    }
    return next
  },

  saveGraph(id: string, graph: WorkflowGraph): Workflow {
    const next = workflowDao.update(id, { draft: graph })
    if (!next) throw new Error('工作流不存在')
    return next
  },

  duplicate(id: string): Workflow {
    const source = workflowDao.get(id)
    if (!source) throw new Error('工作流不存在')
    const cloned: WorkflowGraph = {
      nodes: source.draft.nodes.map((node) => ({
        ...node,
        id: `${node.id}_copy_${Math.random().toString(36).slice(2, 7)}`,
        config: structuredClone(node.config)
      })),
      edges: []
    }
    // 重新映射连线到新节点 id
    const idMap = new Map<string, string>()
    source.draft.nodes.forEach((node, index) => idMap.set(node.id, cloned.nodes[index].id))
    cloned.edges = source.draft.edges
      .filter((edge) => idMap.has(edge.source) && idMap.has(edge.target))
      .map((edge, index) => ({
        ...edge,
        id: `e_copy_${index}_${Math.random().toString(36).slice(2, 7)}`,
        source: idMap.get(edge.source)!,
        target: idMap.get(edge.target)!
      }))

    return workflowDao.insert({
      name: `${source.name} 副本`,
      type: source.type,
      description: source.description,
      draft: cloned,
      targetUrl: source.targetUrl,
      loginMode: source.loginMode,
      credentialId: source.credentialId,
      // 副本沿用环境变量：多环境域名切换是「这份请求定义」的一部分，复制时不该丢掉
      environment: structuredClone(source.environment)
    })
  },

  archive(id: string, archived: boolean): Workflow {
    // 归档与删除同一条防线：被项目实例引用的工作流不允许归档，否则实例会静默失效
    if (archived) {
      const blockedBy = workflowDao.referencingProjects(id)
      if (blockedBy.length) {
        throw new Error(`被项目实例引用，无法归档：${blockedBy.join('、')}`)
      }
    }
    const next = workflowDao.update(id, { archived })
    if (!next) throw new Error('工作流不存在')
    return next
  },

  remove(id: string): { removed: boolean; blockedBy: string[] } {
    const blockedBy = workflowDao.referencingProjects(id)
    if (blockedBy.length) return { removed: false, blockedBy }
    workflowDao.remove(id)
    return { removed: true, blockedBy: [] }
  },

  publish(id: string): WorkflowVersion {
    return workflowDao.publish(id)
  },

  versions(id: string): WorkflowVersion[] {
    return workflowDao.versions(id)
  },

  previewScript(id: string): PreviewScriptResult {
    const workflow = workflowDao.get(id)
    if (!workflow) throw new Error('工作流不存在')
    return {
      code: generatePlaywrightSource(workflow, workflow.draft),
      language: 'typescript'
    }
  }
}
