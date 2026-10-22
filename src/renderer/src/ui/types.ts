/** L1 原子组件的公共类型（script setup 内不可 export，故独立成文件） */

export interface SegmentItem {
  value: string
  label: string
  icon?: string
  count?: number
  disabled?: boolean
}

export interface SelectOption {
  value: string
  label: string
  hint?: string
  disabled?: boolean
}

export type Tone =
  | 'neutral'
  | 'inverse'
  | 'running'
  | 'success'
  | 'warning'
  | 'danger'
  | 'muted'

export type StatusKey =
  | 'running'
  | 'queued'
  | 'paused'
  | 'success'
  | 'failed'
  | 'stopped'
  | 'pending'
  | 'skipped'
  | 'idle'
  | 'warning'
