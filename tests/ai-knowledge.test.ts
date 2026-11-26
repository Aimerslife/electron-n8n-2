/**
 * AI 项目知识库（ai-knowledge）单测：纯函数直测，零依赖。
 * 关注：项目/画布/工作流的文本结构、业务说明注入、循环体递归引用、散装清单、体积截断。
 */
import assert from 'node:assert/strict'

import { buildProjectKnowledgeText, collectReferencedWorkflowIds, KNOWLEDGE_MAX_CHARS } from '../src/main/services/ai-knowledge'
import type { Project, ProjectCanvas, WorkflowGraph, WorkflowSummary } from '../shared/types'

const results: string[] = []
function check(name: string, ok: boolean, detail = ''): void {
  results.push(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' | ' + detail : ''}`)
}

/** 精简构造（缺省字段与本测试无关，断言绕过完整性检查） */
const asProject = (partial: Record<string, unknown>) => partial as unknown as Project
const asSummary = (partial: Record<string, unknown>) => partial as unknown as WorkflowSummary

function project(partial: Record<string, unknown>): Project {
  return asProject({
    id: 'proj_x',
    name: '项目',
    description: null,
    canvas: { nodes: [], edges: [] } as ProjectCanvas,
    triggerType: 'manual',
    cronExpr: null,
    timezone: null,
    resource: { maxMemoryMB: 1024, maxBrowsers: 2, maxPages: 4 },
    retryPolicy: { count: 0, intervalMs: 0 },
    failurePolicy: 'continue-independent',
    popupPolicy: { autoDismiss: true, closeSelectors: [] },
    minIntervalMs: 0,
    status: 'draft',
    lastTestRunId: null,
    nextRunAt: null,
    lastRunAt: null,
    scheduleArmed: false,
    createdAt: '',
    updatedAt: '',
    ...partial
  })
}

function summary(partial: Record<string, unknown>): WorkflowSummary {
  return asSummary({
    id: 'wf_x',
    name: '工作流',
    type: 'script',
    targetUrl: null,
    loginMode: 'none',
    tags: [],
    folder: null,
    archived: false,
    nodeCount: 1,
    card: null,
    createdAt: '',
    updatedAt: '',
    stat: { runs: 0, successRate: 0, avgDurationMs: 0, peakMemoryMb: 0 },
    lastRun: null,
    ...partial
  })
}

const draftOf = (draft: WorkflowGraph | null) => () => draft

try {
  // 1 空输入 → 空字符串（调用方跳过注入）
  check('空输入返回空串', buildProjectKnowledgeText({ projects: [], workflows: [], draftOf: () => null }) === '')

  // 2 项目编排：节点定义 + 连线 + 循环体内联
  const canvas: ProjectCanvas = {
    nodes: [
      { nodeKey: 'n1', kind: 'workflow', workflowId: 'wf_pull', projectId: null, versionId: null, position: { x: 0, y: 0 } },
      {
        nodeKey: 'n2',
        kind: 'control',
        workflowId: null,
        projectId: null,
        versionId: null,
        position: { x: 0, y: 0 },
        control: {
          type: 'for',
          items: 'input.result.order_list',
          body: {
            nodes: [
              { nodeKey: 'b1', kind: 'workflow', workflowId: 'wf_upload', projectId: null, versionId: null, position: { x: 0, y: 0 } },
              { nodeKey: 'b2', kind: 'workflow', workflowId: 'wf_confirm', projectId: null, versionId: null, position: { x: 0, y: 0 } }
            ],
            edges: [{ id: 'e1', source: 'b1', target: 'b2', sourceHandle: 'result', targetHandle: 'input', type: 'data' }]
          }
        }
      },
      { nodeKey: 'n3', kind: 'workflow', workflowId: 'wf_notify', projectId: null, versionId: null, position: { x: 0, y: 0 } }
    ],
    edges: [
      { id: 'e2', source: 'n1', target: 'n2', sourceHandle: 'result', targetHandle: 'input', type: 'data' },
      { id: 'e3', source: 'n2', target: 'n3', sourceHandle: 'done', targetHandle: 'input', type: 'data' }
    ]
  }
  const text = buildProjectKnowledgeText({
    projects: [project({ name: '亚马逊订单', description: '每天拉单并上传图片', status: 'published', triggerType: 'cron', cronExpr: '*/30 * * * *', scheduleArmed: true, canvas })],
    workflows: [
      summary({ id: 'wf_pull', name: '拉取订单', type: 'http', nodeCount: 5, card: { version: 1, goal: '拉取待上传订单', steps: [], docs: [] } as never }),
      summary({ id: 'wf_upload', name: '上传图片', nodeCount: 3 }),
      summary({ id: 'wf_confirm', name: '确认提交', nodeCount: 2 }),
      summary({ id: 'wf_notify', name: '发送通知', nodeCount: 1 })
    ],
    draftOf: (id) =>
      id === 'wf_pull' ? ({ nodes: [{ id: 'a', name: '读取列表', type: 'http.request', config: {} }, { id: 'b', name: '提取字段', type: 'script.js', config: {} }], edges: [{ id: 'e', source: 'a', target: 'b', sourceHandle: 'body', targetHandle: 'input', type: 'data' }] }) : null
  })
  check('项目名/状态/触发渲染', text.includes('亚马逊订单') && text.includes('已发布') && text.includes('定时 */30 * * * *'))
  check('业务说明注入', text.includes('业务说明：每天拉单并上传图片'))
  check('画布节点与连线渲染', text.includes('n1=「拉取订单」') && text.includes('n1→n2、n2→n3'))
  check('循环体表达式与内联', text.includes('循环 for（items=input.result.order_list）') && text.includes('b1=「上传图片」 → b2=「确认提交」'))
  check('引用工作流组成行', text.includes('● 拉取订单') && text.includes('组成：读取列表(http.request) → 提取字段(script.js)'))
  check('卡片目标注入', text.includes('目标：拉取待上传订单'))
  check('引用后不再进散装清单', !text.includes('未被项目引用，可直接编排进项目'))

  // 3 collectReferencedWorkflowIds 递归循环体
  const refs = collectReferencedWorkflowIds(canvas)
  check('引用收集含体内工作流', refs.has('wf_pull') && refs.has('wf_upload') && refs.has('wf_confirm') && refs.has('wf_notify') && refs.size === 4, `size=${refs.size}`)

  // 4 散装工作流与归档过滤
  const looseText = buildProjectKnowledgeText({
    projects: [],
    workflows: [summary({ id: 'wf_a', name: '散装A', tags: ['采集'] }), summary({ id: 'wf_b', name: '归档B', archived: true })],
    draftOf: () => null
  })
  check('散装清单含目标/标签', looseText.includes('- 散装A（脚本型 · 1 节点 · 标签：采集）'))
  check('归档工作流不出现', !looseText.includes('归档B'))

  // 5 体积截断
  const bigCanvas = { nodes: [], edges: [] } as ProjectCanvas
  let bigDesc = ''
  for (let i = 0; i < 2000; i++) bigDesc += '很长的业务说明。'
  const bigText = buildProjectKnowledgeText({
    projects: [project({ name: '巨型项目', description: bigDesc, canvas: bigCanvas })],
    workflows: [],
    draftOf: () => null
  })
  check('超长截断', bigText.length <= KNOWLEDGE_MAX_CHARS + 40 && bigText.endsWith('…（项目知识过长已截断）'), `len=${bigText.length}`)

  // 6 聚焦项目：置顶完整展开 + 头部显式标注「默认围绕它回答」；其余项目仅列名
  const canvasA: ProjectCanvas = {
    nodes: [{ nodeKey: 'a1', kind: 'workflow', workflowId: 'wf_pull', projectId: null, versionId: null, position: { x: 0, y: 0 } }],
    edges: []
  }
  const canvasB: ProjectCanvas = {
    nodes: [{ nodeKey: 'b1', kind: 'workflow', workflowId: 'wf_other', projectId: null, versionId: null, position: { x: 0, y: 0 } }],
    edges: []
  }
  const focusText = buildProjectKnowledgeText({
    projects: [
      project({ id: 'proj_b', name: '别家项目', description: '仅备查', canvas: canvasB }),
      project({ id: 'proj_a', name: '焦点项目', description: '主战场', canvas: canvasA })
    ],
    workflows: [summary({ id: 'wf_pull', name: '拉取订单' })],
    draftOf: () => null,
    focusProjectId: 'proj_a'
  })
  check('聚焦头部显式标注', focusText.includes('用户当前选中的项目是「焦点项目」'))
  check('聚焦项目置顶且画布展开', focusText.indexOf('焦点项目') < focusText.indexOf('别家项目') && focusText.includes('a1=「拉取订单」'))
  check('非聚焦项目不展开画布', !focusText.includes('b1=') && focusText.includes('业务说明：仅备查'))

  // 7 聚焦 id 无效（已删除/未关联）→ 回落全部平铺（旧行为）
  const fallbackText = buildProjectKnowledgeText({
    projects: [
      project({ id: 'proj_b', name: '别家项目', canvas: canvasB }),
      project({ id: 'proj_a', name: '焦点项目', canvas: canvasA })
    ],
    workflows: [],
    draftOf: () => null,
    focusProjectId: 'proj_missing'
  })
  check('聚焦失效回落平铺', fallbackText.includes('以下是当前全部项目与工作流库的实时结构') && fallbackText.includes('b1='))

  // 8 outputsOf 注入端口行：key:dataType 成为连线 sourceHandle / items 表达式的事实依据
  const portsText = buildProjectKnowledgeText({
    projects: [project({ name: '端口项目', canvas: canvasA })],
    workflows: [summary({ id: 'wf_pull', name: '拉取订单' })],
    draftOf: () => null,
    outputsOf: (id) => (id === 'wf_pull' ? [{ key: 'result', label: '结果', dataType: 'blob' }] : null)
  })
  check('端口行注入', portsText.includes('端口：输出 result:blob'))
  const noPortsText = buildProjectKnowledgeText({
    projects: [project({ name: '端口项目', canvas: canvasA })],
    workflows: [summary({ id: 'wf_pull', name: '拉取订单' })],
    draftOf: () => null
  })
  check('无端口不注入端口行', !noPortsText.includes('端口：输出'))

  // 9 http.request 节点带 URL（截 100 字符）：AI 判断「这一步访问了什么接口」
  const urlDraft: WorkflowGraph = {
    nodes: [{ id: 'a', name: '读取列表', type: 'http.request', config: { url: 'https://api.example.com/orders/list?page=1' } }, { id: 'b', name: '提取字段', type: 'script.js', config: {} }],
    edges: [{ id: 'e', source: 'a', target: 'b', sourceHandle: 'body', targetHandle: 'input', type: 'data' }]
  }
  const urlText = buildProjectKnowledgeText({
    projects: [project({ name: 'URL项目', canvas: canvasA })],
    workflows: [summary({ id: 'wf_pull', name: '拉取订单', type: 'http' })],
    draftOf: (id) => (id === 'wf_pull' ? urlDraft : null)
  })
  check('HTTP URL 注入组成行', urlText.includes('读取列表(http.request https://api.example.com/orders/list?page=1)'))

  // 10 聚焦模式预算翻倍（16000）：长描述平铺截断 / 聚焦不截断
  const hugeDesc = '很'.repeat(9900)
  const hugeCanvas = { nodes: [], edges: [] } as ProjectCanvas
  const flatHuge = buildProjectKnowledgeText({
    projects: [project({ name: '长文项目', description: hugeDesc, canvas: hugeCanvas })],
    workflows: [],
    draftOf: () => null
  })
  check('平铺 9900 字符截断', flatHuge.length <= KNOWLEDGE_MAX_CHARS + 40 && flatHuge.endsWith('…（项目知识过长已截断）'), `len=${flatHuge.length}`)
  const focusHuge = buildProjectKnowledgeText({
    projects: [project({ id: 'proj_huge', name: '长文项目', description: hugeDesc, canvas: hugeCanvas })],
    workflows: [],
    draftOf: () => null,
    focusProjectId: 'proj_huge'
  })
  check('聚焦预算翻倍不截断', focusHuge.length > KNOWLEDGE_MAX_CHARS && !focusHuge.includes('…（项目知识过长已截断）'), `len=${focusHuge.length}`)

  console.log(results.join('\n'))
  const pass = results.filter((r) => r.startsWith('PASS')).length
  console.log(`RESULT ${pass}/${results.length}`)
  assert.equal(results.filter((r) => r.startsWith('FAIL')).length, 0, '存在失败断言')
} finally {
  void 0
}
