/**
 * 工作流环境变量（M5 P1：dev / staging / prod 域名切换）。
 *
 * 只固定在三个环境之间切换：多环境的价值在于「同一份请求定义在不同域名下复用」，
 * 而不是让每个用户发明一套环境命名。变量以键值对存储，运行时通过 `{{env.KEY}}` 引用。
 */

export type EnvName = 'dev' | 'staging' | 'prod'

export interface EnvVariable {
  key: string
  value: string
  /** 备注（可选）：说明这个变量指向什么 */
  note?: string
  /** 临时停用（与 Query / Header 行编辑器共用交互）：停用的变量不参与 `{{env.KEY}}` 解析 */
  enabled?: boolean
}

export interface WorkflowEnvironment {
  active: EnvName
  variables: Record<EnvName, EnvVariable[]>
}

export const ENV_NAMES: EnvName[] = ['dev', 'staging', 'prod']

export const ENV_LABEL: Record<EnvName, string> = {
  dev: '开发',
  staging: '预发',
  prod: '生产'
}

export function createDefaultEnvironment(): WorkflowEnvironment {
  return {
    active: 'dev',
    variables: { dev: [], staging: [], prod: [] }
  }
}

/** 兼容历史数据：不合法的结构（老版本没有该字段）一律退回默认值 */
export function normalizeEnvironment(raw: unknown): WorkflowEnvironment {
  const base = createDefaultEnvironment()
  if (!raw || typeof raw !== 'object') return base
  const value = raw as Partial<WorkflowEnvironment>
  const active = ENV_NAMES.includes(value.active as EnvName) ? (value.active as EnvName) : 'dev'
  const variables = { ...base.variables }
  for (const name of ENV_NAMES) {
    const list = value.variables?.[name]
    if (Array.isArray(list)) {
      variables[name] = list
        .filter((item): item is EnvVariable => Boolean(item) && typeof item === 'object')
        .map((item) => ({
          key: String(item.key ?? ''),
          value: String(item.value ?? ''),
          note: item.note ? String(item.note) : undefined,
          enabled: item.enabled === false ? false : undefined
        }))
        .filter((item) => item.key.trim())
    }
  }
  return { active, variables }
}

/** 当前环境生效的变量表（供引擎与模板解析使用） */
export function activeEnvVars(environment: WorkflowEnvironment | null | undefined): Record<string, string> {
  if (!environment) return {}
  const rows = environment.variables?.[environment.active] ?? []
  const out: Record<string, string> = {}
  for (const row of rows) {
    if (row.enabled === false) continue
    const key = row.key?.trim()
    if (key) out[key] = row.value ?? ''
  }
  return out
}
