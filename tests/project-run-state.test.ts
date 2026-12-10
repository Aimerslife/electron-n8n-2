import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  isProjectScheduled,
  resolveProjectRunState
} from '../src/renderer/src/lib/project-run-state'
import zhCN from '../src/renderer/src/i18n/zh-CN'
import enUS from '../src/renderer/src/i18n/en-US'
import type { Project, RunInstance, RunStatus } from '../src/shared/types'

/** 只填判定用到的字段：其余字段与运行态无关，用最小桩避免测试跟着 schema 漂移 */
function project(patch: Partial<Project> = {}): Project {
  return {
    id: 'p1',
    name: '项目一',
    status: 'published',
    triggerType: 'cron',
    cronExpr: '0 9 * * *',
    scheduleArmed: true,
    ...patch
  } as Project
}

function instance(status: RunStatus, patch: Partial<RunInstance> = {}): RunInstance {
  return {
    runId: `run-${status}`,
    projectId: 'p1',
    projectName: '项目一',
    status,
    isTest: false,
    ...patch
  } as RunInstance
}

test('isProjectScheduled 与主进程 isSchedulable 同口径：published + cron + armed + cronExpr', () => {
  assert.equal(isProjectScheduled(project()), true)
  assert.equal(isProjectScheduled(project({ status: 'draft' })), false)
  assert.equal(isProjectScheduled(project({ triggerType: 'manual' })), false)
  assert.equal(isProjectScheduled(project({ scheduleArmed: false })), false)
  assert.equal(isProjectScheduled(project({ cronExpr: null })), false)
  // 空白表达式不算有效排期
  assert.equal(isProjectScheduled(project({ cronExpr: '   ' })), false)
})

test('草稿项目即使保留 armed 也只是挂起标记：判为 draft，不是运行中 / 排期中', () => {
  const draft = project({ status: 'draft', scheduleArmed: true })
  assert.equal(resolveProjectRunState(draft, []), 'draft')
  // 草稿项目的排期开关只是「发布后恢复排期」的残留，调度器不会触发
  assert.equal(isProjectScheduled(draft), false)
})

test('已发布 + 排期启用 → scheduled；未启用排期 → standby', () => {
  assert.equal(resolveProjectRunState(project(), []), 'scheduled')
  assert.equal(resolveProjectRunState(project({ scheduleArmed: false }), []), 'standby')
  assert.equal(resolveProjectRunState(project({ triggerType: 'manual' }), []), 'standby')
})

test('有正式活动实例时实例优先：运行中 / 已暂停压过排期状态', () => {
  assert.equal(resolveProjectRunState(project(), [instance('running')]), 'running')
  assert.equal(resolveProjectRunState(project(), [instance('queued')]), 'running')
  assert.equal(resolveProjectRunState(project(), [instance('paused')]), 'paused')
  // 排期已熄灭但实例还在跑：仍然是运行中
  assert.equal(resolveProjectRunState(project({ scheduleArmed: false }), [instance('running')]), 'running')
})

test('测试运行与其它项目的实例不参与判定；已结束的实例也不算运行中', () => {
  assert.equal(resolveProjectRunState(project(), [instance('running', { isTest: true })]), 'scheduled')
  assert.equal(
    resolveProjectRunState(project(), [instance('running', { projectId: 'other' })]),
    'scheduled'
  )
  for (const status of ['success', 'failed', 'stopped'] as RunStatus[]) {
    assert.equal(resolveProjectRunState(project(), [instance(status)]), 'scheduled')
  }
})

test('两个面板共用的状态词条在中英词表里都存在（缺键会退回显示原始 key）', () => {
  const states = ['running', 'paused', 'scheduled', 'standby', 'draft'] as const
  for (const messages of [zhCN, enUS]) {
    const dict = messages.common.projectState as Record<string, string>
    for (const state of states) {
      assert.equal(typeof dict[state], 'string', `common.projectState.${state} 缺失`)
      assert.ok(dict[state].length > 0)
    }
  }
  // 运行面板的刷新失败提示：刷新按钮已扩展为「实例 + 项目 + 统计」三路重拉
  assert.equal(typeof zhCN.dashboard.refreshFailed, 'string')
  assert.equal(typeof enUS.dashboard.refreshFailed, 'string')
})
