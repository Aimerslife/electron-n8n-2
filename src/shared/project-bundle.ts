/**
 * 项目导出包（bundle）：「项目 + 它引用的全部工作流 + 发布快照」的自包含快照，
 * JSON / Markdown 两种载体共用同一份数据契约。
 *
 * 设计要点：
 *  - `projects[0]` 一定是被导出的主项目；嵌套子项目按依赖顺序跟在后面（导入时先建被依赖者）；
 *  - `workflows` 是去重后的全集（主项目与子项目共享），`id` 保留导出时的旧 id ——
 *    它是画布引用重映射的 key，导入后所有引用都会指到新建的工作流；
 *  - `versions` 只收录画布（含循环体）引用到的发布快照，`id` 同样保留旧 id 供重映射；
 *  - Markdown 载体 = 人读的步骤文档 + `<details>` 内嵌完整 JSON（导入时优先解析，
 *    没有 JSON 块的纯文档走骨架导入：按步骤类型生成默认配置的可编辑实例）。
 */
import { z } from 'zod'
import {
  zLoginMode,
  zPopupPolicy,
  zProjectCanvas,
  zTrigger,
  zWorkflowEnvironment,
  zWorkflowGraph,
  zWorkflowType
} from './schemas'

export const BUNDLE_KIND = 'flowpilot-project-bundle'
export const BUNDLE_VERSION = 1

export const zBundleWorkflow = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  type: zWorkflowType,
  description: z.string().nullable(),
  tags: z.array(z.string()),
  folder: z.string().nullable(),
  draft: zWorkflowGraph,
  targetUrl: z.string().nullable(),
  loginMode: zLoginMode,
  credentialId: z.string().nullable(),
  environment: zWorkflowEnvironment.nullish(),
  popupPolicy: zPopupPolicy.nullish(),
  versions: z.array(
    z.object({
      id: z.string().min(1),
      snapshot: zWorkflowGraph,
      publishedAt: z.string().nullable()
    })
  )
})

export const zBundleProject = z.object({
  /** 导出时的项目 id：画布里 kind='project' 节点的 projectId 靠它重映射 */
  refId: z.string().min(1),
  name: z.string().min(1),
  description: z.string().nullable(),
  canvas: zProjectCanvas,
  triggerType: zTrigger,
  cronExpr: z.string().nullable(),
  timezone: z.string().nullable(),
  resource: z.object({
    maxMemoryMB: z.number(),
    maxBrowsers: z.number(),
    maxPages: z.number()
  }),
  retryPolicy: z.object({ count: z.number(), intervalMs: z.number() }),
  failurePolicy: z.enum(['continue-independent', 'fail-fast']),
  popupPolicy: zPopupPolicy.nullish(),
  minIntervalMs: z.number()
})

export const zProjectBundle = z.object({
  kind: z.literal(BUNDLE_KIND),
  version: z.literal(BUNDLE_VERSION),
  exportedAt: z.string(),
  /** 生成该文件时的应用版本，仅作溯源展示 */
  app: z.string().optional(),
  projects: z.array(zBundleProject).min(1),
  workflows: z.array(zBundleWorkflow)
})

export type BundleWorkflow = z.infer<typeof zBundleWorkflow>
export type BundleProject = z.infer<typeof zBundleProject>
export type ProjectBundle = z.infer<typeof zProjectBundle>

/** project:export 的入参：format 决定落盘载体（json = 全量保真，md = 文档 + 内嵌 JSON）。
 * targetPath 直传时跳过保存对话框（自动化 / CLI 场景）；UI 调用不传。 */
export const zProjectExport = z.object({
  id: z.string().min(1),
  format: z.enum(['json', 'md']),
  targetPath: z.string().optional()
})

/** project:import 的返回：导入方式 + 新项目，渲染层据此提示与跳转 */
export interface ProjectImportResult {
  projectId: string
  name: string
  /** full = 按导出数据完整重建；skeleton = 按 Markdown 步骤描述生成的骨架实例 */
  mode: 'full' | 'skeleton'
  /** 骨架导入时无法解析的连线端点（同名工作流不存在等），只提示不阻断 */
  warnings: string[]
}
