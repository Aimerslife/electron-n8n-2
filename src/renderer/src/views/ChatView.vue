<template>
  <div class="flex min-h-0 flex-1 flex-col">
    <!-- 顶部 tab：工作流助手 / 数据分析 Agent（两个助手共用聊天入口，各自独立会话） -->
    <div class="flex flex-none items-center gap-1 border-b border-hairline px-6 pt-2">
      <button
        class="agent-tab focus-ring"
        :class="{ 'agent-tab--on': activeTab === 'workflow' }"
        type="button"
        @click="activeTab = 'workflow'"
      >
        <UiIcon name="sparkles" size="12" />
        <span>{{ t('aiWorkflow.tabWorkflow') }}</span>
      </button>
      <button
        class="agent-tab focus-ring"
        :class="{ 'agent-tab--on': activeTab === 'data' }"
        type="button"
        @click="activeTab = 'data'"
      >
        <UiIcon name="database" size="12" />
        <span>{{ t('aiWorkflow.tabDataAgent') }}</span>
      </button>
    </div>
    <DataAgentChat v-if="activeTab === 'data'" class="min-h-0 flex-1" />
    <div v-else class="flex min-h-0 flex-1">
    <!-- 左侧：历史任务栏（可收起；每个任务 = 一段独立对话，互不影响） -->
    <aside v-if="historyOpen" class="flex w-[252px] flex-none flex-col border-r border-hairline bg-surface">
      <div class="flex flex-none items-center justify-between pl-4 pr-2 pt-3">
        <span class="text-2 text-[12px] font-600">{{ t('aiWorkflow.historyTitle') }}</span>
        <UiIconButton
          icon="chevron-left"
          size="sm"
          :aria-label="t('aiWorkflow.historyCollapse')"
          @click="toggleHistory"
        />
      </div>
      <div class="flex-none px-2 pt-2">
        <button class="session-new" :disabled="pending" type="button" @click="newSession">
          <UiIcon name="plus" size="13" />
          <span>{{ t('aiWorkflow.taskNew') }}</span>
        </button>
      </div>
      <div class="mt-1 min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        <div class="session-group">{{ t('aiWorkflow.historyRecent') }}</div>
        <div
          v-for="s in sortedSessions"
          :key="s.id"
          class="session-item focus-ring"
          :class="{ 'session-item--on': s.id === activeId }"
          role="button"
          tabindex="0"
          @click="switchSession(s.id)"
          @keydown.enter="switchSession(s.id)"
        >
          <span class="min-w-0 flex-1 truncate">{{ s.title }}</span>
          <span class="session-item__time flex-none">{{ sessionTime(s.updatedAt) }}</span>
          <span
            class="session-item__x flex-none"
            role="button"
            tabindex="0"
            :title="t('aiWorkflow.taskRemove')"
            @click.stop="removeSession(s.id)"
            @keydown.enter.stop="removeSession(s.id)"
          >
            <UiIcon name="times" size="11" />
          </span>
        </div>
      </div>
    </aside>
    <div class="flex min-w-0 flex-1 flex-col">
    <!-- 顶栏：轻量化（标题居左 + 动作居右，不压消息区） -->
    <header class="flex flex-none items-center gap-3 px-6 py-3" :title="t('aiWorkflow.description')">
      <UiIconButton
        v-if="!historyOpen"
        icon="chevron-right"
        size="sm"
        :aria-label="t('aiWorkflow.historyExpand')"
        @click="toggleHistory"
      />
      <h1 class="text-1 m-0 text-[15px] font-600">{{ t('aiWorkflow.title') }}</h1>
      <div class="min-w-0 flex-1" />
      <!-- 关联项目：选中后 AI 构建的工作流自动追加进项目画布并串行连线 -->
      <div class="relative">
        <button
          class="project-chip"
          :class="{ 'project-chip--on': linkedProject }"
          type="button"
          :title="linkedProject ? t('aiWorkflow.linkedHint', { name: linkedProject.name }) : t('aiWorkflow.linkProject')"
          @click="toggleProjectMenu"
        >
          <UiIcon name="folder-open" size="12" />
          <span class="max-w-[180px] truncate">
            {{ linkedProject ? linkedProject.name : t('aiWorkflow.linkProject') }}
          </span>
          <span
            v-if="linkedProject"
            class="project-chip__x"
            role="button"
            :title="t('aiWorkflow.unlinkProject')"
            @click.stop="unlinkProject"
          >
            <UiIcon name="times" size="11" />
          </span>
        </button>
        <div v-if="projectMenuOpen" class="skill-menu-mask" @click="projectMenuOpen = false" />
        <div v-if="projectMenuOpen" class="project-menu">
          <p class="skill-menu__title m-0">{{ t('aiWorkflow.linkProjectTitle') }}</p>
          <div class="project-menu__list">
            <button
              v-for="p in projects"
              :key="p.id"
              class="skill-menu__item focus-ring"
              :class="{ 'skill-menu__item--on': p.id === linkedProjectId }"
              type="button"
              @click="linkProject(p)"
            >
              <span class="skill-menu__icon flex-none"><UiIcon name="folder-open" size="13" /></span>
              <span class="min-w-0 flex-1 truncate text-xs font-500">{{ p.name }}</span>
              <UiIcon
                v-if="p.id === linkedProjectId"
                name="check"
                size="12"
                class="skill-menu__check flex-none"
              />
            </button>
            <p v-if="!projects.length" class="project-menu__empty m-0">{{ t('aiWorkflow.noProjects') }}</p>
          </div>
          <div class="project-menu__new">
            <input
              v-if="projectCreating"
              v-model="newProjectName"
              class="project-menu__input"
              type="text"
              :placeholder="t('aiWorkflow.newProjectPlaceholder')"
              :disabled="projectBusy"
              autofocus
              @keydown.enter.prevent="createProjectFromChat"
              @keydown.esc="projectCreating = false"
            />
            <button v-else class="skill-menu__item focus-ring" type="button" @click="projectCreating = true">
              <span class="skill-menu__icon flex-none"><UiIcon name="plus" size="13" /></span>
              <span class="text-xs font-500">{{ t('aiWorkflow.newProject') }}</span>
            </button>
          </div>
        </div>
      </div>
      <UiButton
        v-if="turns.length"
        variant="secondary"
        size="sm"
        icon="trash"
        :disabled="pending"
        @click="clearConfirmOpen = true"
      >
        {{ t('aiWorkflow.clearChat') }}
      </UiButton>
      <!-- 独立窗口：主窗口里弹出独立聊天窗口；独立窗口里则关闭自己回到主窗口 -->
      <UiButton
        variant="secondary"
        size="sm"
        :icon="detached ? 'clone' : 'external-link'"
        :title="detached ? t('aiWorkflow.detachBack') : t('aiWorkflow.detach')"
        :aria-label="detached ? t('aiWorkflow.detachBack') : t('aiWorkflow.detach')"
        @click="detached ? closeDetached() : detachWindow()"
      >
        {{ detached ? t('aiWorkflow.detachBack') : t('aiWorkflow.detach') }}
      </UiButton>
    </header>

    <!-- 卡片栏：archify 风格节点卡 = 类型图标 + 名称（仅名称，状态信息收进 tooltip），
         类型定色（page 青 / http 蓝 / script 紫 / 控制流琥珀），卡片间箭头连线示意流向；
         工作流卡 hover 显示编辑/重命名/打开/删除、双击重命名，选中后聊天上下文即这张卡片；
         控制流卡（循环/条件）仅展示，点击跳项目画布编辑 -->
    <div class="flex-none border-b border-hairline px-6 py-2">
      <!-- 外壳：「+」按钮是普通 flex 项固定在左侧，不随卡片滚动；
           内层 .card-rail 才是横向滚动容器，卡片只在按钮右侧滚进滚出——结构上保证二者永不重叠 -->
      <div class="mx-auto flex w-full items-center gap-2">
        <button class="card-new flex-none focus-ring" :disabled="pending" :title="t('aiCard.new')" @click="openCreateCard">
          <UiIcon name="plus" size="14" />
        </button>
        <div ref="railRef" class="card-rail min-w-0 flex-1 flex items-center gap-2" @wheel="onRailWheel">
          <template v-for="(item, index) in visibleCards" :key="item.key">
            <!-- 连线：卡片之间细线+箭头，纯示意（顺序即画布编排顺序/列表顺序） -->
            <span v-if="index > 0" class="card-link flex-none" aria-hidden="true">
              <span class="card-link__line" />
              <UiIcon name="arrow-right" size="10" />
            </span>
            <!-- 控制流卡：循环节点/条件节点，点击进项目画布 -->
            <div
              v-if="item.kind === 'control'"
              class="flow-card flow-card--control flex-none focus-ring"
              role="button"
              tabindex="0"
              :title="controlCardTitle(item)"
              @click="router.push(`/project/${linkedProject?.id}`)"
              @keydown.enter="router.push(`/project/${linkedProject?.id}`)"
            >
              <span class="flow-card__icon">
                <UiIcon :name="item.controlType === 'for' ? 'sync' : 'share-alt'" size="12" />
              </span>
              <span class="flow-card__name">{{ item.controlType === 'for' ? t('aiCard.controlLoop') : t('aiCard.controlIf') }}</span>
            </div>
            <!-- 工作流卡：类型图标 + 名称；可拖拽到下方聊天输入框（@提及 + 选中上下文） -->
            <div
              v-else
              class="flow-card focus-ring"
              :class="[`flow-card--${item.card.type}`, { 'flow-card--active': item.card.id === selectedCardId, 'flow-card--empty': item.card.nodeCount === 0 }]"
              role="button"
              tabindex="0"
              draggable="true"
              :title="cardStatusText(item.card)"
              @click="selectedCardId = selectedCardId === item.card.id ? null : item.card.id"
              @keydown.enter="selectedCardId = selectedCardId === item.card.id ? null : item.card.id"
              @dblclick.stop="startRename(item.card)"
              @dragstart="onCardDragStart($event, item.card.id)"
              @dragend="onCardDragEnd"
            >
              <span class="flow-card__icon"><UiIcon :name="typeIcon(item.card.type)" size="12" /></span>
              <input
                v-if="renamingId === item.card.id"
                :ref="focusRenameInput"
                v-model="renameDraft"
                class="flow-card__rename"
                title=""
                @click.stop
                @keydown.enter.prevent="commitRename(item.card)"
                @keydown.esc="cancelRename"
                @blur="commitRename(item.card)"
              />
              <span v-else class="flow-card__name">{{ item.card.name }}</span>
              <span class="chip-actions flex-none" @click.stop>
                <UiIconButton icon="pencil" size="xs" :title="t('aiCard.edit')" @click="openEditCard(item.card)" />
                <UiIconButton
                  icon="external-link"
                  size="xs"
                  :title="t('aiCard.openWorkflow')"
                  @click="openWorkflow(item.card.id)"
                />
                <UiIconButton
                  icon="trash"
                  size="xs"
                  :title="t('aiCard.remove')"
                  @click="removeConfirmId = item.card.id"
                />
              </span>
            </div>
          </template>
          <p v-if="linkedProject && !visibleCards.length" class="card-rail__empty m-0 flex-none">
            {{ t('aiCard.projectEmpty', { name: linkedProject.name }) }}
          </p>
        </div>
      </div>
    </div>

    <!-- 未配置 AI：引导去设置页，而不是留一个必然报错的输入框 -->
    <div
      v-if="configured === false"
      class="mx-auto mt-4 flex w-full max-w-[780px] items-center justify-between gap-3 rounded-[var(--r-card)] border border-hairline bg-subtle px-4 py-2.5"
    >
      <div class="min-w-0">
        <p class="text-1 m-0 text-xs font-500">{{ t('aiWorkflow.notConfigured') }}</p>
        <p class="text-2 m-0 mt-0.5 text-[11px] leading-relaxed">{{ t('aiWorkflow.notConfiguredHint') }}</p>
      </div>
      <UiButton variant="primary" size="sm" @click="goSettings">{{ t('aiWorkflow.goToSettings') }}</UiButton>
    </div>

    <!-- 消息流（chat-msg-area：正文可框选复制，见样式区） -->
    <div ref="bodyRef" class="chat-msg-area min-h-0 flex-1 overflow-y-auto">
      <div class="mx-auto flex w-full max-w-[780px] flex-col gap-6 px-6 py-6">
        <!-- 空态：居中大标题（ChatGPT 式开场） -->
        <div v-if="!turns.length && configured !== false" class="flex flex-col items-center gap-2 pt-[14vh] text-center">
          <div
            class="flex h-[56px] w-[56px] items-center justify-center rounded-2xl border border-hairline bg-subtle text-[22px] text-2"
          >
            <UiIcon name="sparkles" size="24" />
          </div>
          <p class="text-1 m-0 mt-3 text-[19px] font-600">{{ t('aiWorkflow.emptyTitle') }}</p>
          <p class="text-2 m-0 max-w-[420px] text-[13px] leading-relaxed">{{ t('aiWorkflow.emptyHint') }}</p>
        </div>

        <template v-for="(turn, index) in turns" :key="turn.id ?? `idx${index}`">
          <!-- 用户指令：右侧无边框浅灰气泡（右上角收口）；hover 操作条（复制/编辑/重发） -->
          <div v-if="turn.role === 'user'" class="group flex max-w-[72%] flex-col items-end self-end">
            <div
              v-if="editing?.index === index"
              class="w-full min-w-[280px] rounded-[var(--r-feature)] border border-[var(--ring-border)] bg-surface px-4 py-3"
            >
              <textarea
                :ref="setEditRef"
                v-model="editing.text"
                class="text-1 block max-h-[220px] w-full resize-y border-none bg-transparent p-0 text-[13px] leading-relaxed outline-none"
                rows="3"
                @keydown.enter.exact.prevent="submitEdit"
                @keydown.esc="cancelEdit"
              />
              <div class="mt-2 flex items-center justify-end gap-1">
                <button class="turn-action" type="button" @click="cancelEdit">
                  {{ t('aiWorkflow.turnEditCancel') }}
                </button>
                <button class="turn-action turn-action--primary" type="button" @click="submitEdit">
                  {{ t('aiWorkflow.turnEditSend') }}
                </button>
              </div>
            </div>
            <template v-else>
              <div
                class="text-1 w-fit rounded-[var(--r-feature)] rounded-tr-[var(--r-chip)] bg-[var(--surface-chip)] px-4 py-2.5 text-[13px] leading-relaxed whitespace-pre-wrap"
              >
                <div v-if="turn.attachments?.length" class="mb-1.5 flex flex-wrap justify-end gap-1.5">
                  <template v-for="(att, attIdx) in turn.attachments" :key="attIdx">
                    <img
                      v-if="att.kind === 'image' && att.dataUrl"
                      :src="att.dataUrl"
                      :alt="att.name"
                      class="attach-thumb"
                    />
                    <span v-else-if="att.kind === 'image'" class="attach-chip">
                      <UiIcon name="image" size="11" class="flex-none" />
                      <span class="min-w-0 truncate">{{ att.name }}</span>
                      <span class="text-2 flex-none text-[11px]">{{ t('aiWorkflow.attachImageDropped') }}</span>
                    </span>
                    <span v-else class="attach-chip">
                      <UiIcon name="file" size="11" class="flex-none" />
                      <span class="min-w-0 truncate">{{ att.name }}</span>
                    </span>
                  </template>
                </div>
                <span v-if="turn.content">{{ turn.content }}</span>
              </div>
              <div class="turn-actions">
                <button
                  class="turn-action"
                  :disabled="pending"
                  type="button"
                  @click="copyTurn(turn.content, `u${index}`)"
                >
                  {{ copiedKey === `u${index}` ? t('aiWorkflow.turnCopied') : t('aiWorkflow.turnCopy') }}
                </button>
                <button class="turn-action" :disabled="pending" type="button" @click="startEdit(turn, index)">
                  {{ t('aiWorkflow.turnEdit') }}
                </button>
                <button
                  class="turn-action"
                  :disabled="pending"
                  type="button"
                  @click="resendFrom(index, turn.content)"
                >
                  {{ t('aiWorkflow.turnResend') }}
                </button>
              </div>
            </template>
          </div>

          <!-- AI 回复：无气泡平铺排版（Markdown 渲染）；工作流结果 = 说明平铺 + 轻量工作流条 -->
          <div v-else class="group min-w-0 max-w-full self-start">
            <template v-if="turn.result">
              <!-- 工具查询轨迹：本轮生成前模型查了库内数据（只读工具），透明展示来源依据 -->
              <div v-if="turn.toolCalls?.length" class="tool-steps tool-steps--history">
                <span class="tool-steps__title">{{ t('aiWorkflow.toolLookup') }}</span>
                <div v-for="(step, i) in turn.toolCalls" :key="i" class="tool-steps__item">
                  <UiIcon name="search" size="11" class="flex-none" />
                  <span class="min-w-0 flex-1 truncate">{{ step.name }} · {{ step.summary }}</span>
                </div>
              </div>
              <!-- 直答轮：模型判断无需生成流程（纯提问/闲聊），直接渲染文本回答 -->
              <div v-if="turn.result.reply" class="ai-prose" v-html="renderMarkdown(turn.result.reply)" />
              <div v-else class="ai-prose" v-html="renderMarkdown(turn.result.summary)" />
              <div class="wf-line">
                <template v-if="!turn.result.reply">
                  <span class="wf-line__name">{{ turn.result.name }}</span>
                  <span class="wf-line__type">{{ turn.result.type }}</span>
                  <span v-if="turn.result.steps?.length" class="wf-line__meta">{{
                    t('aiCard.stepCount', { n: turn.result.steps.length })
                  }}</span>
                  <span v-else class="wf-line__meta">{{
                    t('aiWorkflow.nodeCount', { count: turn.result.graph.nodes.length })
                  }}</span>
                </template>
                <!-- 单轮 token 明细：输入/生成为必显，缓存命中仅中转返回 cached_tokens 时追加 -->
                <span
                  v-if="turn.stats?.promptTokens != null && turn.stats.completionTokens != null"
                  class="wf-line__meta"
                >
                  {{ t('aiWorkflow.turnStats', { p: turn.stats.promptTokens.toLocaleString(), c: turn.stats.completionTokens.toLocaleString() }) }}<template v-if="turn.stats.cachedTokens"> · {{ t('aiWorkflow.turnStatsCached', { n: turn.stats.cachedTokens.toLocaleString() }) }}</template>
                </span>
              </div>
              <!-- 抽象步骤（业务语言）：模型给出 steps 时替代节点名单，对用户隐藏技术细节 -->
              <ol v-if="!turn.result.reply && turn.result.steps?.length" class="m-0 mt-1 flex list-none flex-col p-0">
                <li
                  v-for="(step, stepIndex) in turn.result.steps"
                  :key="step.id"
                  class="flex items-start gap-2 py-[3px]"
                >
                  <span class="result-step-no">{{ stepIndex + 1 }}</span>
                  <span class="min-w-0">
                    <span class="text-1 text-[13px] font-500">{{ step.title }}</span>
                    <span v-if="step.detail" class="text-2 mt-0.5 block text-xs leading-relaxed">{{
                      step.detail
                    }}</span>
                  </span>
                </li>
              </ol>
              <p v-else-if="!turn.result.reply" class="text-2 m-0 mt-1 text-xs leading-relaxed">
                {{ turn.result.graph.nodes.map((n) => n.name).join(' → ') }}
              </p>
              <!-- 必填参数：创建后需要用户到编辑器补填的字段 -->
              <div
                v-if="requiredParamsOf(turn.result).length"
                class="mt-2 rounded-xl bg-[var(--surface-chip)] px-3 py-2.5"
              >
                <p class="m-0 text-xs font-600 text-2">
                  {{ t('aiWorkflow.requiredParams', { n: requiredParamsOf(turn.result).length }) }}
                </p>
                <ul class="m-0 mt-1 flex list-none flex-col p-0">
                  <li
                    v-for="(param, paramIndex) in requiredParamsOf(turn.result)"
                    :key="paramIndex"
                    class="py-[2px] text-xs leading-relaxed"
                  >
                    <span class="text-1 font-500">{{ param.nodeName }}</span>
                    <span class="text-2"> · {{ param.fieldLabel }}</span>
                  </li>
                </ul>
              </div>
              <UiButton
                v-if="!turn.result.reply"
                class="mt-3"
                variant="primary"
                size="sm"
                icon="plus"
                :disabled="turn.applied || applying"
                @click="createWorkflow(turn)"
              >
                {{
                  turn.applied
                    ? t('aiWorkflow.createdToast')
                    : applying
                      ? t('aiWorkflow.creating')
                      : turn.targetCardId
                        ? t('aiCard.applyUpdate')
                        : t('aiWorkflow.apply')
                }}
              </UiButton>
              <!-- 创建成功后的试运行：真实跑一遍，结果内嵌在回复里 -->
              <div v-if="turn.applied && turn.workflowId" class="mt-2 flex flex-wrap items-center gap-2">
                <UiButton
                  variant="secondary"
                  size="sm"
                  icon="play"
                  :loading="probeMatches(turn, index) && runProbe?.status === 'running'"
                  :disabled="probing && !probeMatches(turn, index)"
                  @click="testRun(turn, index)"
                >
                  {{ t('aiWorkflow.testRun') }}
                </UiButton>
                <UiButton
                  v-if="runProbe && probeMatches(turn, index) && runProbe.status === 'running'"
                  variant="ghost"
                  size="sm"
                  icon="stop"
                  @click="stopProbe"
                >
                  {{ t('aiWorkflow.runStop') }}
                </UiButton>
                <!-- 撤销本次 AI 修改：仅持有快照的轮（全会话最近一次应用）可见 -->
                <UiButton
                  v-if="turn.undo"
                  variant="ghost"
                  size="sm"
                  icon="undo"
                  :disabled="applying"
                  @click="undoTurn(turn)"
                >
                  {{ t('aiWorkflow.undoApply') }}
                </UiButton>
              </div>
              <!-- 试运行内嵌结果：状态行 + 输出预览 / 失败原因 + AI 诊断入口 -->
              <div v-if="runProbe && probeMatches(turn, index)" class="run-probe mt-2" :data-status="runProbe.status">
                <div class="run-probe__head">
                  <UiIcon :name="runProbeIcon" size="14" :class="{ spin: runProbe.status === 'running' }" />
                  <span>{{ runProbeLabel }}</span>
                </div>
                <p v-if="runProbe.error" class="run-probe__error">{{ runProbe.error }}</p>
                <template v-if="runProbe.status === 'success'">
                  <p class="run-probe__label">{{ t('aiWorkflow.runOutput') }}</p>
                  <pre v-if="runProbe.output" class="run-probe__output">{{ runProbe.output }}</pre>
                  <p v-else class="run-probe__empty">{{ t('aiWorkflow.runNoOutput') }}</p>
                </template>
                <UiButton
                  v-if="runProbe.status === 'failed' && turn.workflowId"
                  class="mt-2"
                  variant="ghost"
                  size="sm"
                  icon="sparkles"
                  :loading="diagnosing"
                  @click="diagnoseTurn(turn)"
                >
                  {{ diagnosing ? t('aiWorkflow.diagnosing') : t('aiWorkflow.diagnose') }}
                </UiButton>
                <UiButton
                  v-if="runProbe.status === 'failed' && turn.workflowId"
                  class="mt-2"
                  variant="ghost"
                  size="sm"
                  icon="refresh"
                  :loading="repairing"
                  @click="repairTurn(turn, index)"
                >
                  {{ repairing ? t('aiWorkflow.repairing') : t('aiWorkflow.repair') }}
                </UiButton>
              </div>
            </template>
            <!-- 编排画布回复：说明 + 画布条 + 查看变更入口（diff 确认后落到项目画布） -->
            <template v-else-if="turn.canvasResult">
              <div class="ai-prose" v-html="renderMarkdown(turn.content)" />
              <div class="wf-line">
                <span class="wf-line__name">{{ projectLabel(turn.targetProjectId) }}</span>
                <span class="wf-line__type">{{ t('aiWorkflow.canvasBadge') }}</span>
                <span class="wf-line__meta">{{
                  t('aiWorkflow.canvasNodeCount', { n: turn.canvasResult.canvas.nodes.length })
                }}</span>
              </div>
              <UiButton
                class="mt-3"
                variant="primary"
                size="sm"
                icon="sitemap"
                :disabled="turn.appliedCanvas || applying"
                @click="openCanvasDiff(turn)"
              >
                {{ turn.appliedCanvas ? t('aiWorkflow.canvasApplied') : t('aiWorkflow.canvasApply') }}
              </UiButton>
              <UiButton
                v-if="turn.appliedCanvas && turn.undo"
                variant="ghost"
                size="sm"
                icon="undo"
                :disabled="applying"
                @click="undoTurn(turn)"
              >
                {{ t('aiWorkflow.undoApply') }}
              </UiButton>
            </template>
            <div
              v-else
              class="ai-prose"
              :class="{ 'ai-prose--failed': turn.failed }"
              v-html="renderMarkdown(turn.content)"
            />
            <div class="turn-actions">
              <button class="turn-action" type="button" @click="copyTurn(turn.content, `a${index}`)">
                {{ copiedKey === `a${index}` ? t('aiWorkflow.turnCopied') : t('aiWorkflow.turnCopy') }}
              </button>
            </div>
          </div>
        </template>

        <!-- 思考过程面板：流式增量实时追加；reasoning 为空时显示轻量「正在思考」 -->
        <div v-if="pending" class="min-w-0 max-w-full self-start">
          <div class="thinking-card">
            <button class="thinking-head focus-ring" type="button" @click="thinkingOpen = !thinkingOpen">
              <UiIcon name="sparkles" size="12" class="animate-pulse flex-none" />
              <span class="min-w-0 flex-1 text-left">{{
                streamingReasoning ? t('aiWorkflow.thinkingProcess') : t('aiWorkflow.thinking')
              }}</span>
              <UiIcon
                v-if="streamingReasoning"
                :name="thinkingOpen ? 'chevron-down' : 'chevron-up'"
                size="12"
                class="flex-none opacity-60"
              />
            </button>
            <div v-if="thinkingOpen && streamingReasoning" ref="reasoningRef" class="thinking-body">
              {{ streamingReasoning }}
            </div>
          </div>
          <!-- 工具步骤：生成前模型请求的只读工具已执行（查询工作流库/运行历史），逐条展示 -->
          <div v-if="streaming?.toolCalls?.length" class="tool-steps">
            <span class="tool-steps__title">{{ t('aiWorkflow.toolLookup') }}</span>
            <div v-for="(step, i) in streaming.toolCalls" :key="i" class="tool-steps__item">
              <UiIcon name="search" size="11" class="flex-none" />
              <span class="min-w-0 flex-1 truncate">{{ step.name }} · {{ step.summary }}</span>
            </div>
          </div>
          <!-- 正文流式预览：正文增量到达后显示（模型输出的工作流 JSON 逐字滚出） -->
          <div v-if="streamingContent" class="stream-card">
            <div class="stream-head">
              <UiIcon name="circle" size="10" class="animate-pulse flex-none" />
              <span class="min-w-0 flex-1 text-left">{{ t('aiWorkflow.generatingStream') }}</span>
              <span class="stream-count">{{ t('aiWorkflow.streamChars', { n: streamingContent.length }) }}</span>
            </div>
            <pre ref="contentRef" class="stream-body">{{ streamingTail }}</pre>
          </div>
        </div>
      </div>
    </div>

    <!-- 对话运行统计：本次会话累计（积分暂无数据源恒 0；Tokens 与耗时随每轮生成累计） -->
    <div v-if="chatStats" class="mx-auto mb-1 flex w-full max-w-[780px] flex-none items-center gap-2">
      <span class="chat-stat">
        <UiIcon name="circle" size="10" />
        {{ t('aiWorkflow.statsCredits') }}: 0
      </span>
      <span class="chat-stat">
        <UiIcon name="microchip" size="10" />
        Tokens: {{ chatStats.tokens.toLocaleString() }}
      </span>
      <!-- 缓存命中：合计 cachedTokens > 0 时才显示（中转支持前缀缓存的观测信号） -->
      <span v-if="chatStats.cached" class="chat-stat">
        <UiIcon name="bolt" size="10" />
        {{ t('aiWorkflow.statsCached', { n: chatStats.cached.toLocaleString() }) }}
      </span>
      <span class="chat-stat">
        <UiIcon name="clock" size="10" />
        {{ t('aiWorkflow.statsElapsed') }}: {{ formatDuration(chatStats.ms) }}
      </span>
      <span class="text-2 text-[11px]">{{ t('aiWorkflow.statsRounds', { n: chatStats.rounds }) }}</span>
    </div>
    <!-- 输入区：Enter 发送、Shift+Enter 换行；中文输入法选词不误触；
         文字区与底部工具行分离（ChatGPT 式）：输入自动增高，按钮不遮挡文字。
         整个输入壳是功能流卡的放置目标：拖卡进来高亮，松手插入 @提及 并选中该卡 -->
    <div class="flex-none px-6 py-4">
      <div
        class="composer-shell mx-auto w-full max-w-[780px]"
        :class="{ 'composer-shell--drop': composerDragOver }"
        @dragover="onComposerDragOver"
        @dragleave="onComposerDragLeave"
        @drop="onComposerDrop"
      >
        <!-- 已选技能：发送时把技能指令注入给模型，气泡仍显示用户原文 -->
        <div v-if="activeSkill" class="skill-chip">
          <UiIcon name="bolt" size="11" class="flex-none" />
          <span class="min-w-0 truncate">{{ t(activeSkill.titleKey) }}</span>
          <button
            class="skill-chip__x"
            type="button"
            :aria-label="t('aiWorkflow.skillRemove')"
            :title="t('aiWorkflow.skillRemove')"
            @click="activeSkill = null"
          >
            <UiIcon name="times" size="10" />
          </button>
        </div>
        <!-- 待发附件：图片缩略图与文件 chip，× 移除 -->
        <div v-if="pendingFiles.length" class="flex flex-wrap gap-1.5 px-3 pt-3">
          <span v-for="(file, fileIdx) in pendingFiles" :key="`${file.name}-${fileIdx}`" class="skill-chip">
            <img
              v-if="file.kind === 'image' && file.dataUrl"
              :src="file.dataUrl"
              :alt="file.name"
              class="h-[26px] w-[26px] flex-none rounded-[var(--r-chip)] object-cover"
            />
            <UiIcon v-else :name="file.kind === 'image' ? 'image' : 'file'" size="11" class="flex-none" />
            <span class="min-w-0 max-w-[160px] truncate">{{ file.name }}</span>
            <button
              class="skill-chip__x"
              type="button"
              :aria-label="t('aiWorkflow.attachRemove')"
              :title="t('aiWorkflow.attachRemove')"
              @click="pendingFiles.splice(fileIdx, 1)"
            >
              <UiIcon name="times" size="10" />
            </button>
          </span>
        </div>
        <textarea
          ref="inputRef"
          v-model="input"
          rows="1"
          class="text-1 placeholder:text-2 composer-input min-w-0 w-full resize-none bg-transparent text-[13px] leading-relaxed outline-none"
          :placeholder="canvasMode ? t('aiWorkflow.canvasPlaceholder') : selectedCard ? t('aiCard.chatPlaceholder') : t('aiWorkflow.placeholder')"
          :disabled="pending"
          @compositionstart="composing = true"
          @compositionend="composing = false"
          @keydown.enter.exact.prevent="send()"
          @paste="onPasteFiles"
        />
        <!-- 底部工具行：左侧附件 + 技能选择（点面板外关闭），右侧发送 / 停止 -->
        <div class="flex items-center justify-between px-2 pb-2">
          <div class="flex items-center gap-1">
            <!-- 附件：图片（vision 多模态）与文本文件；粘贴截图同样进入待发附件 -->
            <button
              class="composer-btn"
              type="button"
              :aria-label="t('aiWorkflow.attach')"
              :title="t('aiWorkflow.attach')"
              :disabled="pending"
              @click="pickFiles"
            >
              <UiIcon name="paperclip" size="14" />
            </button>
            <div class="relative">
            <button
              class="composer-btn composer-btn--skill"
              :class="{ 'composer-btn--on': activeSkill }"
              type="button"
              :aria-label="t('aiWorkflow.skill')"
              :title="t('aiWorkflow.skill')"
              :disabled="pending"
              @click="skillMenuOpen = !skillMenuOpen"
            >
              <UiIcon name="bolt" size="14" />
            </button>
            <div v-if="skillMenuOpen" class="skill-menu-mask" @click="skillMenuOpen = false" />
            <div v-if="skillMenuOpen" class="skill-menu" role="listbox">
              <p class="skill-menu__title m-0">{{ t('aiWorkflow.skillTitle') }}</p>
              <button
                v-for="s in SKILLS"
                :key="s.id"
                class="skill-menu__item focus-ring"
                :class="{ 'skill-menu__item--on': activeSkill?.id === s.id }"
                type="button"
                role="option"
                :aria-selected="activeSkill?.id === s.id"
                @click="pickSkill(s)"
              >
                <span class="skill-menu__icon flex-none"><UiIcon :name="s.icon" size="13" /></span>
                <span class="min-w-0">
                  <span class="block text-xs font-500">{{ t(s.titleKey) }}</span>
                  <span class="text-2 mt-0.5 block text-[11px] leading-snug">{{ t(s.descKey) }}</span>
                </span>
                <UiIcon
                  v-if="activeSkill?.id === s.id"
                  name="check"
                  size="12"
                  class="skill-menu__check flex-none"
                />
              </button>
            </div>
          </div>
            <!-- 模型选择：胶囊显示当前模型，点开菜单（点面板外关闭）；置于技能旁 -->
            <div class="relative">
              <button
                class="composer-btn composer-btn--model"
                :class="{ 'composer-btn--on': chatModelId }"
                type="button"
                :aria-label="t('aiWorkflow.modelTitle')"
                :title="t('aiWorkflow.modelTitle')"
                :disabled="pending"
                @click="modelMenuOpen = !modelMenuOpen"
              >
                <UiIcon name="microchip" size="13" />
                <span class="composer-btn__model-text">{{ chatModelLabel }}</span>
              </button>
              <div v-if="modelMenuOpen" class="skill-menu-mask" @click="modelMenuOpen = false" />
              <div v-if="modelMenuOpen" class="skill-menu" role="listbox">
                <p class="skill-menu__title m-0">{{ t('aiWorkflow.modelTitle') }}</p>
                <button
                  v-for="m in chatModelItems"
                  :key="m.id || '__default'"
                  class="skill-menu__item focus-ring"
                  :class="{ 'skill-menu__item--on': chatModelId === m.id }"
                  type="button"
                  role="option"
                  :aria-selected="chatModelId === m.id"
                  @click="pickChatModel(m.id)"
                >
                  <span class="skill-menu__icon flex-none"><UiIcon :name="m.id ? 'microchip' : 'sliders-h'" size="13" /></span>
                  <span class="min-w-0">
                    <span class="block text-xs font-500">{{ m.label }}</span>
                    <span v-if="m.sub" class="text-2 mt-0.5 block text-[11px] leading-snug">{{ m.sub }}</span>
                  </span>
                  <UiIcon
                    v-if="chatModelId === m.id"
                    name="check"
                    size="12"
                    class="skill-menu__check flex-none"
                  />
                </button>
                <button
                  class="skill-menu__item focus-ring"
                  type="button"
                  @click="router.push('/settings')"
                >
                  <span class="skill-menu__icon flex-none"><UiIcon name="sliders-h" size="13" /></span>
                  <span class="min-w-0">
                    <span class="block text-xs font-500">{{ t('aiWorkflow.modelManage') }}</span>
                  </span>
                </button>
              </div>
            </div>
          </div>
          <div class="flex items-center gap-1">
            <!-- 编排画布：关联项目后 AI 直接修改画布编排（节点增删/控制节点/连线），diff 确认后应用 -->
            <button
              v-if="linkedProject"
              class="composer-btn composer-btn--model"
              :class="{ 'composer-btn--on': canvasMode }"
              type="button"
              :aria-label="t('aiWorkflow.canvasMode')"
              :title="canvasMode ? t('aiWorkflow.canvasModeOn') : t('aiWorkflow.canvasMode')"
              :disabled="pending"
              @click="canvasMode = !canvasMode"
            >
              <UiIcon name="sitemap" size="13" />
              <span class="composer-btn__model-text">{{ t('aiWorkflow.canvasMode') }}</span>
            </button>
            <!-- 增强提示词：把简短想法交给 AI 扩写成完整工作流描述，回填输入框 -->
            <button
              class="composer-btn composer-btn--enhance"
              :class="{ 'composer-btn--enhancing': enhancing }"
              type="button"
              :aria-label="t('aiWorkflow.enhance')"
              :title="t('aiWorkflow.enhance')"
              :disabled="pending || enhancing || !input.trim()"
              @click="enhanceInput()"
            >
              <UiIcon :name="enhancing ? 'spinner' : 'sparkles'" size="14" />
            </button>
            <!-- 纯图标按钮（文字收进 aria-label）：pending 时发送切换为停止 -->
            <button
              v-if="pending"
              class="composer-btn composer-btn--stop"
              type="button"
              :aria-label="t('aiWorkflow.stopGenerating')"
              :title="t('aiWorkflow.stopGenerating')"
              @click="stopGeneration"
            >
              <UiIcon name="stop" size="13" />
            </button>
            <button
              v-else
              class="composer-btn composer-btn--send"
              type="button"
              :aria-label="t('aiWorkflow.send')"
              :title="t('aiWorkflow.send')"
              :disabled="!input.trim() && !pendingFiles.length"
              @click="send()"
            >
              <UiIcon name="send" size="14" />
            </button>
          </div>
        </div>
        <!-- 隐藏文件选择器：图片（vision 多模态）与文本附件 -->
        <input
          ref="fileInputRef"
          type="file"
          class="hidden"
          multiple
          accept="image/*,.txt,.md,.json,.csv,.log,.xml,.yml,.yaml,.html,.css,.js,.ts,.py,.sql"
          @change="onFilesChosen"
        />
      </div>
    </div>

    <!-- 卡片编辑器（目标 / 抽象步骤 / 参考文档） -->
    <CardEditorDialog
      :open="cardEditorOpen"
      :card="editingCard?.card ?? null"
      @close="cardEditorOpen = false"
      @save="onCardSave"
    />

    <!-- 清空会话确认 -->
    <ConfirmDialog
      :open="clearConfirmOpen"
      :title="t('aiWorkflow.clearChat')"
      :description="t('aiWorkflow.clearChatDesc')"
      :confirm-text="t('aiWorkflow.clearChat')"
      danger
      @cancel="clearConfirmOpen = false"
      @confirm="clearChat"
    />

    <!-- 删除卡片确认：卡片与工作流 1:1，连带删除 -->
    <ConfirmDialog
      :open="removeConfirmId !== null"
      :title="t('aiCard.remove')"
      :description="t('aiCard.removeConfirmDesc')"
      :confirm-text="t('aiCard.remove')"
      danger
      @cancel="removeConfirmId = null"
      @confirm="onCardRemove"
    />

    <!-- 被项目画布引用：确认后连带移除画布引用节点再删除工作流 -->
    <ConfirmDialog
      :open="forceRemoveId !== null"
      :title="t('aiCard.forceRemoveTitle')"
      :description="t('aiCard.forceRemoveDesc', { names: forceRemoveNames })"
      :confirm-text="t('aiCard.forceRemoveConfirm')"
      :busy="forceRemoveBusy"
      danger
      @cancel="forceRemoveId = null"
      @confirm="confirmForceRemove"
    />

    <!-- 延续修改差异预览：确认后才覆盖草稿 -->
    <ConfirmDialog
      :open="!!pendingDiff"
      :title="t('aiCard.diffTitle')"
      :description="t('aiCard.diffDesc', { name: pendingDiff?.target.card?.goal || pendingDiff?.target.name })"
      :confirm-text="t('aiCard.diffApply')"
      :cancel-text="t('aiCard.diffCancel')"
      :busy="applying"
      @confirm="confirmDiff"
      @cancel="pendingDiff = null"
    >
      <div v-if="pendingDiff" class="text-[11px]">
        <div class="flex flex-wrap items-center gap-1.5">
          <span v-if="pendingDiff.diff.added.length" class="text-[var(--state-success)]">
            {{ t('aiWorkflow.diffAdded', { count: pendingDiff.diff.added.length }) }}
          </span>
          <span v-if="pendingDiff.diff.modified.length" class="text-[var(--state-warning)]">
            {{ t('aiWorkflow.diffModified', { count: pendingDiff.diff.modified.length }) }}
          </span>
          <span v-if="pendingDiff.diff.removed.length" class="text-[var(--state-danger)]">
            {{ t('aiWorkflow.diffRemoved', { count: pendingDiff.diff.removed.length }) }}
          </span>
          <span v-if="pendingDiff.diff.keptCount" class="text-2">
            {{ t('aiWorkflow.diffKept', { count: pendingDiff.diff.keptCount }) }}
          </span>
          <span v-if="pendingDiff.diff.edgeChanged" class="text-2">{{ t('aiWorkflow.diffEdges') }}</span>
        </div>
        <ul class="m-0 mt-1 list-inside list-disc pl-1 leading-relaxed">
          <li v-for="name in pendingDiff.diff.added.slice(0, 6)" :key="`a-${name}`">+ {{ name }}</li>
          <li v-for="name in pendingDiff.diff.modified.slice(0, 6)" :key="`m-${name}`">~ {{ name }}</li>
          <li v-for="name in pendingDiff.diff.removed.slice(0, 6)" :key="`r-${name}`">- {{ name }}</li>
        </ul>
      </div>
    </ConfirmDialog>

    <!-- 失败自愈差异预览：AI 修复草稿，确认后覆盖并自动重跑验证 -->
    <ConfirmDialog
      :open="!!pendingRepair"
      :title="t('aiWorkflow.repairTitle')"
      :description="t('aiWorkflow.repairDesc')"
      :confirm-text="t('aiWorkflow.repairApply')"
      :cancel-text="t('aiCard.diffCancel')"
      :busy="applying"
      @confirm="confirmRepair"
      @cancel="pendingRepair = null"
    >
      <div v-if="pendingRepair" class="text-[11px]">
        <div class="flex flex-wrap items-center gap-1.5">
          <span v-if="pendingRepair.diff.added.length" class="text-[var(--state-success)]">
            {{ t('aiWorkflow.diffAdded', { count: pendingRepair.diff.added.length }) }}
          </span>
          <span v-if="pendingRepair.diff.modified.length" class="text-[var(--state-warning)]">
            {{ t('aiWorkflow.diffModified', { count: pendingRepair.diff.modified.length }) }}
          </span>
          <span v-if="pendingRepair.diff.removed.length" class="text-[var(--state-danger)]">
            {{ t('aiWorkflow.diffRemoved', { count: pendingRepair.diff.removed.length }) }}
          </span>
          <span v-if="pendingRepair.diff.keptCount" class="text-2">
            {{ t('aiWorkflow.diffKept', { count: pendingRepair.diff.keptCount }) }}
          </span>
          <span v-if="pendingRepair.diff.edgeChanged" class="text-2">{{ t('aiWorkflow.diffEdges') }}</span>
        </div>
        <ul class="m-0 mt-1 list-inside list-disc pl-1 leading-relaxed">
          <li v-for="name in pendingRepair.diff.added.slice(0, 6)" :key="`ra-${name}`">+ {{ name }}</li>
          <li v-for="name in pendingRepair.diff.modified.slice(0, 6)" :key="`rm-${name}`">~ {{ name }}</li>
          <li v-for="name in pendingRepair.diff.removed.slice(0, 6)" :key="`rr-${name}`">- {{ name }}</li>
        </ul>
      </div>
    </ConfirmDialog>

    <!-- 编排画布差异预览：确认后 project.saveCanvas（运行读草稿，下次运行即生效） -->
    <ConfirmDialog
      :open="!!pendingCanvas"
      :title="t('aiWorkflow.canvasDiffTitle')"
      :description="t('aiWorkflow.canvasDiffDesc', { name: projectLabel(pendingCanvas?.turn.targetProjectId) })"
      :confirm-text="t('aiWorkflow.canvasDiffApply')"
      :cancel-text="t('aiCard.diffCancel')"
      :busy="applying"
      @confirm="confirmCanvasApply"
      @cancel="pendingCanvas = null"
    >
      <div v-if="pendingCanvas" class="text-[11px]">
        <div class="flex flex-wrap items-center gap-1.5">
          <span v-if="pendingCanvas.diff.added.length" class="text-[var(--state-success)]">
            {{ t('aiWorkflow.diffAdded', { count: pendingCanvas.diff.added.length }) }}
          </span>
          <span v-if="pendingCanvas.diff.modified.length" class="text-[var(--state-warning)]">
            {{ t('aiWorkflow.diffModified', { count: pendingCanvas.diff.modified.length }) }}
          </span>
          <span v-if="pendingCanvas.diff.removed.length" class="text-[var(--state-danger)]">
            {{ t('aiWorkflow.diffRemoved', { count: pendingCanvas.diff.removed.length }) }}
          </span>
          <span v-if="pendingCanvas.diff.edgeChanged" class="text-2">{{ t('aiWorkflow.diffEdges') }}</span>
        </div>
        <ul class="m-0 mt-1 list-inside list-disc pl-1 leading-relaxed">
          <li v-for="name in pendingCanvas.diff.added.slice(0, 6)" :key="`ca-${name}`">+ {{ name }}</li>
          <li v-for="name in pendingCanvas.diff.modified.slice(0, 6)" :key="`cm-${name}`">~ {{ name }}</li>
          <li v-for="name in pendingCanvas.diff.removed.slice(0, 6)" :key="`cr-${name}`">- {{ name }}</li>
        </ul>
      </div>
    </ConfirmDialog>
    </div>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * AI 聊天独立页（/chat）：自然语言构建整个流程的常驻入口。
 *
 * - AppRail 聊天按钮跳转到这里；KeepAlive 按路由缓存实例，切走再回来会话还在；
 * - 顶部「工作流卡片栏」：卡片 = 挂在工作流上的业务说明书（抽象步骤，不含技术细节）。
 *   选中卡片后聊天上下文即该卡片：用户描述步骤/贴文档 → AI 生成实际工作流，
 *   并把真实实现反推成抽象步骤回填修正卡片（一次生成同时完成两件事）；
 * - 生成/规范化/校验全部在主进程（信任边界与编辑器侧栏一致），页面只做对话编排与「确认创建」；
 * - 自由聊天（无选中卡片）创建的工作流也自动生成说明书卡片。
 */
import { computed, nextTick, onActivated, onDeactivated, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import type { AiCanvasModifyResult, AiChatAttachment, AiWorkflowResult, AiWorkflowTurn, AiGenerateWorkflowPayload } from '@shared/api'
import type { ProjectCanvas } from '@shared/types'
import type { RunNodeEvent, WorkflowCardSpec, WorkflowSummary, Project, ProjectCanvasNode } from '@shared/types'
import { getNodeSpec } from '@shared/node-spec'
import { deriveWorkflowPorts } from '@shared/port'
import { api } from '@/lib/api'
import { formatDuration } from '@/lib/format'
import { sortSummariesByCardActivity } from '@/lib/workflow-order'
import { buildHistory, splitOverflow, toIpcMessage, turnToProtocolTurn } from '@/lib/ai-chat'
import type { HistoryTurn } from '@/lib/ai-chat'
import { diffGraphs, graphDiffHasChanges, diffCanvases, canvasDiffHasChanges, type GraphDiff, type CanvasDiff } from '@/lib/ai-diff'
import { renderMarkdown } from '@/lib/simple-md'
import { unwrapJsonForDisplay } from '@/lib/preview'
import { createFreshnessGate } from '@/lib/freshness'
import { classifyError, httpStatusOf } from '@/lib/error-friendly'
import { useUiStore } from '@/stores/ui'
import { useWorkflowStore } from '@/stores/workflow'
import type { IconName } from '@/ui/icons'
import UiButton from '@/ui/UiButton.vue'
import UiIcon from '@/ui/UiIcon.vue'
import UiIconButton from '@/ui/UiIconButton.vue'
import ConfirmDialog from '@/components/common/ConfirmDialog.vue'
import CardEditorDialog from '@/components/workflow/CardEditorDialog.vue'
import DataAgentChat from '@/components/chat/DataAgentChat.vue'
import { useAiChatStream, type ToolStepLite } from '@/composables/use-ai-chat-stream'

/**
 * 顶部 tab：workflow = 工作流助手（本页主体），data = 数据分析 Agent（独立组件）。
 * 切换只换主体，不影响各自的会话与进行中的生成。
 */
const TAB_STORAGE_KEY = 'flowpilot.ai.chat.tab'
const activeTab = ref<'workflow' | 'data'>(
  localStorage.getItem(TAB_STORAGE_KEY) === 'data' ? 'data' : 'workflow'
)
watch(activeTab, (tab) => localStorage.setItem(TAB_STORAGE_KEY, tab))

/** 消息稳定 id：旧会话存档没有该字段，渲染时用 `turn.id ?? index` 兜底 */
let turnIdSeq = 0
function newTurnId(): string {
  turnIdSeq += 1
  return `t_${Date.now().toString(36)}_${turnIdSeq.toString(36)}`
}

interface ChatTurn {
  /** 稳定标识：重发/清空后 Vue 按下标复用 DOM 会让编辑态串到别的消息上 */
  id?: string
  role: 'user' | 'assistant'
  kind: 'text' | 'result' | 'canvas'
  content: string
  result?: AiWorkflowResult
  /** 编排画布修改结果（kind='canvas'）：完整画布 + summary，等待用户 diff 确认 */
  canvasResult?: AiCanvasModifyResult
  /** 画布链路：这条消息关联的项目 id（user 指令与 assistant canvas 都带） */
  targetProjectId?: string
  /** 该轮画布修改已应用到项目（按钮禁用态） */
  appliedCanvas?: boolean
  /** 该轮已创建为工作流（按钮禁用态） */
  applied?: boolean
  /** 该轮创建（或更新）的工作流 id：试运行与 AI 诊断都围绕它 */
  workflowId?: string
  /** 本次 AI 修改应用前的快照（撤销入口）：全会话只保留最近一次，新应用会作废旧快照 */
  undo?: AiUndoSnapshot
  /** 失败回复：仅展示，不进后续 history */
  failed?: boolean
  /** 该轮消息所属的卡片工作流 id（user 消息与 assistant result 都带；自由聊天历史过滤依据） */
  targetCardId?: string
  /** 发送这条消息时选中的技能（存档用，气泡仍显示原文） */
  skillId?: string
  /** 随本轮发送的附件（图片 dataUrl / 文本文件内容）；持久化时图片 dataUrl 会被剥掉 */
  attachments?: AiChatAttachment[]
  /** 本轮生成前模型的工具查询轨迹（list_workflows 等）：结果卡上方展示 */
  toolCalls?: ToolStepLite[]
  /** 本轮生成用量（成功回复才有）：统计条累计展示；明细字段缺省时单轮小字只显合计 */
  stats?: {
    totalTokens: number
    elapsedMs: number
    promptTokens?: number
    completionTokens?: number
    cachedTokens?: number
  }
}

/** AI 修改撤销快照：应用前的完整草稿/画布，undoTurn 用它原样回写（安全网：AI 改坏了可一键回退） */
type AiUndoSnapshot =
  | { kind: 'workflow'; workflowId: string; graph: AiWorkflowResult['graph']; steps?: AiWorkflowResult['steps'] }
  | { kind: 'canvas'; projectId: string; canvas: ProjectCanvas }

/** 内置技能：发送时把技能指令拼在该条消息前注入模型（名称/描述/指令文案走 i18n，prompt 存词条键） */
interface ChatSkill {
  id: string
  icon: IconName
  titleKey: string
  descKey: string
  promptKey: string
}

const SKILLS: ChatSkill[] = [
  {
    id: 'diagnose',
    icon: 'exclamation-triangle',
    titleKey: 'aiWorkflow.skillDiagnose',
    descKey: 'aiWorkflow.skillDiagnoseDesc',
    promptKey: 'chat.skillPromptDiagnose'
  },
  {
    id: 'plan',
    icon: 'list-tree',
    titleKey: 'aiWorkflow.skillPlan',
    descKey: 'aiWorkflow.skillPlanDesc',
    promptKey: 'chat.skillPromptPlan'
  },
  {
    id: 'web',
    icon: 'globe',
    titleKey: 'aiWorkflow.skillWeb',
    descKey: 'aiWorkflow.skillWebDesc',
    promptKey: 'chat.skillPromptWeb'
  },
  {
    id: 'data',
    icon: 'database',
    titleKey: 'aiWorkflow.skillData',
    descKey: 'aiWorkflow.skillDataDesc',
    promptKey: 'chat.skillPromptData'
  }
]

/** 历史任务（多会话持久化）：每个会话独立保存/切换/删除；只存最近若干轮，防止超大结果撑爆 localStorage */
const HISTORY_KEY = 'flowpilot.ai.chat.turns.v1'
const SESSIONS_KEY = 'flowpilot.ai.chat.sessions.v1'
const ACTIVE_KEY = 'flowpilot.ai.chat.activeSession.v1'
const OPEN_KEY = 'flowpilot.ai.chat.historyOpen.v1'
const HISTORY_MAX_TURNS = 60
const SESSIONS_MAX = 30

// ---- 滚动摘要（P1-1）：buildHistory 只保留最近 29 轮，被裁掉的早期轮次由
// ---- 摘要压缩承载。按会话存 localStorage（{sessionId:{text,upto}}），低频增量刷新。
const DIGEST_KEY = 'flowpilot.ai.chat.digest.v1'
/** 触发门槛：溢出（被窗口裁掉）轮次达到该数量才值得第一次摘要 */
const DIGEST_MIN_OVERFLOW = 8
/** 增量刷新：新增溢出轮次达到该数量才重算（避免每轮都付一次摘要请求） */
const DIGEST_STEP = 4
/** 摘要单次请求的轮次上限（协议 zAiSummarizeHistory max(40) 内再留余量） */
const DIGEST_MAX_TURNS = 32

interface ChatSession {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  turns: ChatTurn[]
  /** 正文是否已加载（SQLite 瘦列只给元数据，切换到该会话时才懒加载 turns） */
  loaded?: boolean
}

function sanitizeTurns(value: unknown): ChatTurn[] {
  if (!Array.isArray(value)) return []
  return value
    .filter(
      (t): t is ChatTurn =>
        !!t &&
        typeof t === 'object' &&
        (t.role === 'user' || t.role === 'assistant') &&
        typeof t.content === 'string'
    )
    // 旧存档没有 id：水合时统一补发稳定 id，渲染层不再退化到 index key
    // （index key 在 resendFrom splice 截断时会让截断点后的消息整段重渲染）
    .map((t) => (t.id ? t : { ...t, id: newTurnId() }))
    .slice(-HISTORY_MAX_TURNS)
}

function genSessionId(): string {
  return `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
}

/** 一次性导入：读 localStorage 旧数据（sessions.v1 多会话 / turns.v1 单会话），只在 SQLite 空库时调用 */
function readLegacySessions(): ChatSession[] {
  try {
    const raw = localStorage.getItem(SESSIONS_KEY)
    if (raw) {
      const parsed: unknown = JSON.parse(raw)
      if (Array.isArray(parsed)) {
        return parsed
          .filter(
            (s): s is ChatSession =>
              !!s && typeof s === 'object' && typeof s.id === 'string' && typeof s.title === 'string'
          )
          .slice(0, SESSIONS_MAX)
          .map((s) => ({
            id: s.id.slice(0, 80),
            title: String(s.title).slice(0, 200),
            createdAt: typeof s.createdAt === 'number' ? s.createdAt : Date.now(),
            updatedAt: typeof s.updatedAt === 'number' ? s.updatedAt : Date.now(),
            turns: sanitizeTurns(s.turns),
            loaded: true
          }))
      }
    }
    // 旧版单会话（turns.v1）迁移为首个历史任务
    const legacy = localStorage.getItem(HISTORY_KEY)
    if (!legacy) return []
    const legacyTurns = sanitizeTurns(JSON.parse(legacy))
    if (!legacyTurns.length) return []
    return [
      {
        id: genSessionId(),
        title: '',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        turns: legacyTurns,
        loaded: true
      }
    ]
  } catch {
    return []
  }
}

/** 全新空任务（自动落库，保证列表非空） */
function makeBlankSession(): ChatSession {
  return {
    id: genSessionId(),
    title: t('aiWorkflow.taskUntitled'),
    createdAt: Date.now(),
    updatedAt: Date.now(),
    turns: [],
    loaded: true
  }
}

const { t } = useI18n()
const route = useRoute()
const router = useRouter()
const ui = useUiStore()
const workflowStore = useWorkflowStore()

/** 独立窗口模式：hash 带 ?detached=1（主进程开独立聊天窗口时直落此 hash） */
const detached = computed(() => route.query.detached === '1')

/**
 * 外部「AI 修复」入口（Dashboard/日志页带 ?aiFixRun=<runId> 进入）：
 * 拉该次运行详情，把人话摘要 + 原始错误拼成一条消息自动发送。
 * 单工作流失败直接选中对应卡片（AI 可增量改图）；项目运行只做诊断问答。
 * 处理完清掉 query，防止切页回来重复发送。
 */
let aiFixConsumed = false
async function consumeAiFixQuery(): Promise<void> {
  const runId = typeof route.query.aiFixRun === 'string' ? route.query.aiFixRun : ''
  if (!runId || aiFixConsumed) return
  aiFixConsumed = true
  const detail = await api.log.detail(runId).catch(() => null)
  router.replace({ query: { ...route.query, aiFixRun: undefined } })
  const record = detail?.record
  if (!record) {
    ui.toast(t('aiWorkflow.aiDiagnoseSent'), 'neutral')
    return
  }
  const raw = record.error?.message ?? t('dashboard.status.stopped')
  const kind = classifyError(raw)
  const code = httpStatusOf(raw)
  const summary = t(`errors.${kind}.title`, { code: code ?? '' })
  const target = record.workflowId
  const fix = record.status === 'failed' && target
  const text = t(fix ? 'aiWorkflow.aiFixPrompt' : 'aiWorkflow.aiDiagnosePrompt', {
    summary,
    raw: raw.length > 400 ? `${raw.slice(0, 400)}…` : raw
  })
  // 单工作流失败：先选中它的卡片，AI 回复自动带上当前草稿做增量修复
  if (target) selectedCardId.value = target
  input.value = text
  await nextTick()
  await send(input.value)
}

const sessions = ref<ChatSession[]>([])
const activeId = ref('')
const activeSession = computed(() => sessions.value.find((s) => s.id === activeId.value) ?? null)
/** 列表按最近更新倒序 */
const sortedSessions = computed(() => [...sessions.value].sort((a, b) => b.updatedAt - a.updatedAt))
/** 消息流渲染的唯一事实源：与活跃会话的 turns 同引用（push/splice 直接反映进会话） */
const turns = ref<ChatTurn[]>([])
/** 会话库就绪：SQLite 列表 + 活跃会话正文加载完成后才允许持久化（防止启动空态覆盖库） */
const hydrated = ref(false)
/** 迁移/懒加载期间抑制 watch 触发的落库（换会话读库不该反向写库） */
let suppressPersist = false

// ---- 滚动摘要状态（P1-1）：digest=当前会话摘要文本；digestUpto=摘要已覆盖的溢出轮数。
// ---- 按会话存 localStorage（DIGEST_KEY），切换会话载入、清理时同步删键。
const digest = ref('')
const digestUpto = ref(0)
/** 摘要刷新进行中（并发守卫；失败静默，下轮按 upto 重新触发） */
let digestRefreshing = false

/** 读指定会话的滚动摘要（无记录/损坏返回空态） */
function loadDigestOf(sessionId: string): { text: string; upto: number } {
  try {
    const all = JSON.parse(localStorage.getItem(DIGEST_KEY) ?? '{}') as Record<
      string,
      { text: string; upto: number }
    >
    const entry = all[sessionId]
    return entry && typeof entry.text === 'string' && Number.isFinite(entry.upto)
      ? { text: entry.text, upto: entry.upto }
      : { text: '', upto: 0 }
  } catch {
    return { text: '', upto: 0 }
  }
}

/** 覆盖写会话摘要；entry=null 删除该会话记录（摘要属优化项，存储失败静默） */
function saveDigest(sessionId: string, entry: { text: string; upto: number } | null): void {
  try {
    const raw = localStorage.getItem(DIGEST_KEY)
    const all = raw ? (JSON.parse(raw) as Record<string, { text: string; upto: number }>) : {}
    if (entry) all[sessionId] = entry
    else delete all[sessionId]
    localStorage.setItem(DIGEST_KEY, JSON.stringify(all))
  } catch {
    /* ignore */
  }
}

/**
 * 后台增量刷新滚动摘要（fire-and-forget）：把「上次摘要之后新增的溢出轮次」喂给主进程压缩。
 * 失败静默（digestUpto 不动，下轮 send 按原进度重新触发），成功后本轮请求可能已在飞，
 * 新摘要从下一轮开始生效 —— 摘要永远滞后发送一步，不阻塞、不重试风暴。
 */
function refreshDigestAsync(overflowTurns: HistoryTurn[]): void {
  const upto = Math.min(digestUpto.value, overflowTurns.length)
  if (digestRefreshing) return
  if (overflowTurns.length < DIGEST_MIN_OVERFLOW) return
  if (overflowTurns.length - upto < DIGEST_STEP) return
  let fresh = overflowTurns.slice(upto)
  if (fresh.length > DIGEST_MAX_TURNS) fresh = fresh.slice(fresh.length - DIGEST_MAX_TURNS)
  // 请求在飞时用户可能切换会话：回调用发起时的 id 校验，避免把 A 的摘要写进 B
  const requestedId = activeId.value
  const previousDigest = digest.value
  const model = chatModelId.value
  digestRefreshing = true
  void api.ai
    .summarizeHistory({
      turns: fresh.map(turnToProtocolTurn),
      ...(previousDigest ? { previousDigest } : {}),
      ...(model ? { model } : {})
    })
    .then((text) => {
      const trimmed = text.trim()
      if (!trimmed) return
      if (requestedId !== activeId.value) return
      digest.value = trimmed
      digestUpto.value = overflowTurns.length
      if (requestedId) saveDigest(requestedId, { text: trimmed, upto: digestUpto.value })
    })
    .catch(() => {
      /* 摘要失败静默：不影响发送 */
    })
    .finally(() => {
      digestRefreshing = false
    })
}

/** 会话切换（含新建/删除后的迁移）统一载入对应摘要 */
watch(activeId, (id) => {
  const entry = loadDigestOf(id)
  digest.value = entry.text
  digestUpto.value = entry.upto
})
/** 独立窗口画布窄，历史侧栏默认收起（主窗口的展开偏好不受影响）；手动展开后照常持久化 */
const historyOpen = ref(!detached.value && localStorage.getItem(OPEN_KEY) !== '0')
const input = ref('')
const pending = ref(false)
/** 待发送附件（发送后清空）：图片 ≤5MB、文本 ≤200KB、一次最多 6 个 */
const pendingFiles = ref<AiChatAttachment[]>([])
const fileInputRef = ref<HTMLInputElement>()
const applying = ref(false)
/** null = 还没查过设置 */
const configured = ref<boolean | null>(null)
const composing = ref(false)
const clearConfirmOpen = ref(false)
/** 聊天页临时选择的模型（localStorage 持久化）；空串 = 跟随设置页默认 */
const MODEL_STORAGE_KEY = 'flowpilot.ai.chat.model.v1'
const chatModelId = ref(localStorage.getItem(MODEL_STORAGE_KEY) ?? '')
const modelMenuOpen = ref(false)
/** 设置页 AI 配置镜像：默认模型 + 候选清单（胶囊显示与菜单项来源） */
const aiModels = ref<{ current: string; list: string[] }>({ current: '', list: [] })
const bodyRef = ref<HTMLElement>()
/** 输入框元素：自动增高（单行起步，多行撑开，封顶后内部滚动） */
const inputRef = ref<HTMLTextAreaElement>()

function autoGrowInput(): void {
  const el = inputRef.value
  if (!el) return
  el.style.height = 'auto'
  el.style.height = `${Math.min(el.scrollHeight, 180)}px`
}

watch(input, () => nextTick(autoGrowInput))

/** 选中的技能（发送时注入指令）；null = 不用技能 */
const activeSkill = ref<ChatSkill | null>(null)
const skillMenuOpen = ref(false)

function pickSkill(skill: ChatSkill): void {
  activeSkill.value = activeSkill.value?.id === skill.id ? null : skill
  skillMenuOpen.value = false
}

/** 读设置页 AI 模型配置：默认模型 + 候选清单（胶囊显示与菜单项来源） */
async function refreshModels(): Promise<void> {
  try {
    const settings = await api.setting.get()
    aiModels.value = {
      current: settings.ai?.model?.trim() ?? '',
      list: (settings.ai?.models ?? []).map((m) => m.trim()).filter(Boolean)
    }
  } catch {
    /* 读不到设置时保持现状 */
  }
}

/** 菜单项：首项 = 跟随设置默认（副文本显示当前默认模型名），其后为候选清单（去重默认项） */
const chatModelItems = computed(() => [
  { id: '', label: t('aiWorkflow.modelDefault'), sub: aiModels.value.current },
  ...aiModels.value.list
    .filter((m) => m !== aiModels.value.current)
    .map((m) => ({ id: m, label: m, sub: '' }))
])

/** 胶囊文案：选中模型名优先；未选时显示当前默认模型名，都没有则「默认」 */
const chatModelLabel = computed(() => chatModelId.value || aiModels.value.current || t('aiWorkflow.modelDefault'))

function pickChatModel(id: string): void {
  chatModelId.value = id
  if (id) localStorage.setItem(MODEL_STORAGE_KEY, id)
  else localStorage.removeItem(MODEL_STORAGE_KEY)
  modelMenuOpen.value = false
}

/* ------------------------------------------------------------------ */
/* 关联项目：选中后每轮「创建为工作流」都会把工作流发布成版本并追加为      */
/* 项目画布节点，与上一个工作流节点串行连线 —— AI 连续构建的流程自动成链。 */
/* ------------------------------------------------------------------ */

const PROJECT_STORAGE_KEY = 'flowpilot.ai.chat.projectId.v1'
const linkedProjectId = ref<string | null>(localStorage.getItem(PROJECT_STORAGE_KEY))
const linkedProject = ref<Project | null>(null)
const projects = ref<Project[]>([])
const projectMenuOpen = ref(false)
const projectCreating = ref(false)
const newProjectName = ref('')
const projectBusy = ref(false)

/** 刷新项目列表并校验持久化的关联仍然存在（被删则自动解除） */
async function refreshProjects(): Promise<void> {
  projects.value = await api.project.list()
  if (linkedProjectId.value) {
    linkedProject.value = projects.value.find((p) => p.id === linkedProjectId.value) ?? null
    if (!linkedProject.value) unlinkProject()
  }
}

async function toggleProjectMenu(): Promise<void> {
  projectMenuOpen.value = !projectMenuOpen.value
  if (projectMenuOpen.value) await refreshProjects().catch(() => undefined)
}

function linkProject(project: Project): void {
  linkedProjectId.value = project.id
  linkedProject.value = project
  localStorage.setItem(PROJECT_STORAGE_KEY, project.id)
  projectMenuOpen.value = false
}

function unlinkProject(): void {
  linkedProjectId.value = null
  linkedProject.value = null
  localStorage.removeItem(PROJECT_STORAGE_KEY)
  canvasMode.value = false
}

/* ------------------------------------------------------------------ */
/* AI 编排画布：关联项目开启后，消息走 modifyCanvas 链路——AI 直接修改   */
/* 画布编排（节点增删 / 控制节点 / 连线），diff 预览确认后 project.saveCanvas */
/* ------------------------------------------------------------------ */

const canvasMode = ref(false)
/** 待确认的画布编排：diff 弹窗数据 + 发起该轮的 assistant turn（应用后标记） */
const pendingCanvas = ref<{
  turn: ChatTurn
  canvas: ProjectCanvas
  diff: CanvasDiff
  /** 应用前的画布快照（撤销用）：项目画布理论上不会为空，null 仅防御 */
  baseCanvas: ProjectCanvas | null
} | null>(null)

/** 画布节点的可读名（diff 明细用）：工作流名 / 控制节点名 */
function canvasNodeName(node: ProjectCanvasNode): string {
  if (node.kind === 'workflow') {
    const wf = workflowStore.summaries.find((item) => item.id === node.workflowId)
    return wf?.name ?? node.workflowId ?? node.nodeKey
  }
  if (node.kind === 'control' && node.control) {
    const label =
      node.control.name?.trim() ||
      t(node.control.type === 'for' ? 'aiWorkflow.canvasControlLoop' : 'aiWorkflow.canvasControlIf')
    return `${label} ${node.nodeKey}`
  }
  return node.nodeKey
}

/** 编排画布链路：push 指令 → modifyCanvas → assistant 轮带完整画布（等待用户 diff 确认） */
async function canvasEditSend(instruction: string, projectId: string): Promise<void> {
  turns.value.push({ id: newTurnId(), role: 'user', kind: 'text', content: instruction, targetProjectId: projectId })
  input.value = ''
  pending.value = true
  try {
    const reply = await api.ai.modifyCanvas({
      projectId,
      instruction,
      ...(chatModelId.value ? { model: chatModelId.value } : {})
    })
    const turn: ChatTurn = {
      id: newTurnId(),
      role: 'assistant',
      kind: 'canvas',
      content: reply.summary,
      canvasResult: reply,
      targetProjectId: projectId
    }
    turns.value.push(turn)
    touchSession()
  } catch (error) {
    turns.value.push({ id: newTurnId(), role: 'assistant', kind: 'text', content: toIpcMessage(error), failed: true })
  } finally {
    pending.value = false
  }
}

/** 打开画布 diff 确认弹窗（无实际变更直接标记已应用） */
function openCanvasDiff(turn: ChatTurn): void {
  const result = turn.canvasResult
  if (!result || !turn.targetProjectId || applying.value) return
  const base = projects.value.find((p) => p.id === turn.targetProjectId)?.canvas ?? null
  const diff = diffCanvases(base, result.canvas, canvasNodeName)
  if (!canvasDiffHasChanges(diff)) {
    turn.appliedCanvas = true
    ui.toast(t('aiWorkflow.canvasNoChange'), 'neutral')
    return
  }
  pendingCanvas.value = { turn, canvas: result.canvas, diff, baseCanvas: base }
}

/** 应用画布编排：saveCanvas 落库并刷新关联项目（运行读草稿，下次运行即生效） */
async function confirmCanvasApply(): Promise<void> {
  const state = pendingCanvas.value
  if (!state?.turn.targetProjectId || applying.value) return
  applying.value = true
  const projectId: string = state.turn.targetProjectId
  try {
    await api.project.saveCanvas(projectId, state.canvas)
    state.turn.appliedCanvas = true
    if (state.baseCanvas) {
      setTurnUndo(state.turn, { kind: 'canvas', projectId, canvas: state.baseCanvas })
    }
    await refreshProjects()
    ui.toast(t('aiWorkflow.canvasApplied'), 'success')
    pendingCanvas.value = null
  } catch (error) {
    ui.toast(t('aiWorkflow.canvasApplyFailed'), 'danger', toIpcMessage(error))
  } finally {
    applying.value = false
  }
}

/** 记录撤销快照：全会话只保留最近一次应用，新应用把旧快照作废（体积与语义都收敛） */
function setTurnUndo(turn: ChatTurn, undo: AiUndoSnapshot): void {
  for (const other of turns.value) {
    if (other !== turn) other.undo = undefined
  }
  turn.undo = undo
}

/** 撤销最近一次 AI 修改：把应用前的草稿/画布原样回写（连带恢复卡片步骤同步点） */
async function undoTurn(turn: ChatTurn): Promise<void> {
  const undo = turn.undo
  if (!undo || applying.value) return
  applying.value = true
  try {
    if (undo.kind === 'workflow') {
      await api.workflow.saveGraph(undo.workflowId, undo.graph)
      const card = workflowStore.summaries.find((s) => s.id === undo.workflowId)?.card
      if (card) {
        await api.workflow.update({
          id: undo.workflowId,
          card: { ...card, steps: undo.steps ?? card.steps, syncedAt: new Date().toISOString() }
        })
      }
      await workflowStore.refresh()
    } else {
      await api.project.saveCanvas(undo.projectId, undo.canvas)
      await refreshProjects()
    }
    turn.undo = undefined
    ui.toast(t('aiWorkflow.undoDone'), 'success')
  } catch (error) {
    ui.toast(t('aiWorkflow.undoFailed'), 'danger', toIpcMessage(error))
  } finally {
    applying.value = false
  }
}

/** 目标项目显示名（画布编排回复卡的标题） */
function projectLabel(projectId: string | undefined): string {
  if (!projectId) return ''
  return projects.value.find((p) => p.id === projectId)?.name ?? projectId
}

/** 卡片栏条目：工作流卡（可编辑/重命名）+ 控制流卡（循环/条件，仅展示，点击进画布） */
type RailItem =
  | { kind: 'workflow'; key: string; card: WorkflowSummary }
  | { kind: 'control'; key: string; controlType: 'for' | 'if'; summary: string }

/** 关联项目后卡片栏按画布节点顺序显示工作流卡与控制流卡（循环/条件）；
 * 没建过 AI 卡片的工作流也带出来（降级显示工作流名），否则画布里的存量流程永远不出现在聊天页 */
const visibleCards = computed<RailItem[]>(() => {
  if (!linkedProject.value) {
    // 未关联项目：带出全部未归档工作流——未建 AI 卡的也显示，与关联项目模式口径一致
    return sortSummariesByCardActivity(workflowStore.summaries.filter((s) => !s.archived)).map(
      (card) => ({ kind: 'workflow' as const, key: card.id, card })
    )
  }
  const byId = new Map(workflowStore.summaries.filter((s) => !s.archived).map((s) => [s.id, s]))
  const items: RailItem[] = []
  const seenWorkflow = new Set<string>()
  // 按画布节点顺序（流程搭建顺序）排列，而不是 summaries 的最近修改倒序
  linkedProject.value.canvas.nodes.forEach((node) => {
    if (node.kind === 'control' && node.control) {
      const control = node.control
      items.push({
        kind: 'control',
        key: node.nodeKey,
        controlType: control.type === 'if' ? 'if' : 'for',
        // 摘要口径与画布 ProjectNodeCard 一致：条件=表达式，循环=items（缺省 input）
        summary:
          control.type === 'if'
            ? control.expression?.trim() || t('chat.controlNoExpr')
            : control.items?.trim() || 'input'
      })
    } else if (node.kind === 'workflow' && node.workflowId && !seenWorkflow.has(node.workflowId)) {
      const card = byId.get(node.workflowId)
      if (card) {
        seenWorkflow.add(node.workflowId)
        items.push({ kind: 'workflow', key: node.workflowId, card })
      }
    }
  })
  return items
})

/** 控制流卡 tooltip：类型 + 表达式摘要 + 画布编辑入口提示 */
function controlCardTitle(item: Extract<RailItem, { kind: 'control' }>): string {
  const label = item.controlType === 'for' ? t('aiCard.controlLoop') : t('aiCard.controlIf')
  return `${label} · ${item.summary}（${t('aiCard.controlCanvasHint')}）`
}

/** 顶栏新建项目：回车创建并直接关联 */
async function createProjectFromChat(): Promise<void> {
  const name = newProjectName.value.trim()
  if (!name || projectBusy.value) return
  projectBusy.value = true
  try {
    const created = await api.project.create(name)
    newProjectName.value = ''
    projectCreating.value = false
    projectMenuOpen.value = false
    linkProject(created)
    ui.toast(t('aiWorkflow.projectCreatedToast', { name: created.name }), 'success')
  } catch (error) {
    ui.toast(toIpcMessage(error), 'warning')
  } finally {
    projectBusy.value = false
  }
}

/** 画布节点 key 不冲突：n1、n2… 跳过已占用的序号 */
function uniqueCanvasKey(nodes: Array<{ nodeKey: string }>): string {
  const taken = new Set(nodes.map((node) => node.nodeKey))
  let i = nodes.length + 1
  while (taken.has(`n${i}`)) i++
  return `n${i}`
}

/**
 * 把刚创建的工作流追加进项目画布：发布版本锁定快照 → 新节点 →
 * 与画布上最后一个工作流节点串行连线（sourceHandle 取其首个输出端口）。
 * 返回追加后的节点总数（toast 报「第 N 个节点」）。
 */
async function attachWorkflowToProject(projectId: string, workflowId: string): Promise<number> {
  const project = await api.project.get(projectId)
  if (!project) throw new Error(t('chat.projectMissing'))
  const canvas = {
    nodes: project.canvas.nodes.map((node) => ({ ...node })),
    edges: project.canvas.edges.map((edge) => ({ ...edge }))
  }
  const version = await api.workflow.publish(workflowId)
  const nodeKey = uniqueCanvasKey(canvas.nodes)
  canvas.nodes.push({
    nodeKey,
    kind: 'workflow',
    workflowId,
    projectId: null,
    versionId: version.id,
    position: { x: 80 + canvas.nodes.length * 300, y: 60 }
  } satisfies ProjectCanvasNode)
  const prev = canvas.nodes
    .slice(0, -1)
    .reverse()
    .find((node) => node.kind === 'workflow' && node.workflowId)
  if (prev?.workflowId) {
    const prevWorkflow = await api.workflow.get(prev.workflowId)
    const outKey = deriveWorkflowPorts(prevWorkflow).outputs[0]?.key ?? 'result'
    canvas.edges.push({
      id: `edge-${prev.nodeKey}-${nodeKey}`,
      source: prev.nodeKey,
      sourceHandle: outKey,
      target: nodeKey,
      targetHandle: 'input'
    })
  }
  await api.project.saveCanvas(projectId, canvas)
  return canvas.nodes.length
}

// 对话历史持久化（SQLite）：轮次任何变化（含清空/换引用）都回接活跃会话并防抖落库。
// 不用整表 deep watch——每次变更都深遍历全部轮次（几十轮×每轮含 result JSON）是纯浪费。
// 拆两个源：①长度/引用，覆盖 push、splice、清空、切会话整表替换；②末轮 deep，
// 覆盖对最后一轮的原地变更（流式回填类），只遍历 1 轮而不是全部历史。
function onTurnsChanged(): void {
  if (!hydrated.value || suppressPersist) return
  touchSession()
  schedulePersist()
}
watch([() => turns.value.length, () => turns.value], onTurnsChanged)
watch(() => turns.value[turns.value.length - 1], onTurnsChanged, { deep: true })

/** 把当前 turns 接回活跃会话（引用可能被 clearChat 等替换），并刷新标题与时间 */
function touchSession(): void {
  const s = activeSession.value
  if (!s) return
  s.turns = turns.value
  const first = turns.value.find((x) => x.role === 'user')
  s.title = first ? first.content.trim().slice(0, 24) : t('aiWorkflow.taskUntitled')
  s.updatedAt = Date.now()
}

/**
 * 持久化前的附件瘦身：图片 dataUrl 剥掉（base64 会把单会话 JSON 顶破落库上限，
 * 刷新后气泡里显示「图片未保留」占位）、文本内容截断。当前会话内存里仍是全量。
 */
function stripAttachmentsForPersist(turns: ChatTurn[]): ChatTurn[] {
  // 撤销快照只保留最近一条落库（快照是完整草稿/画布 JSON，全量保留会把 turns_json 撑爆；
  // 内存态由 setTurnUndo 保证全会话只有一条，这里再兜底防御历史数据）
  let lastUndo = -1
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].undo) {
      lastUndo = i
      break
    }
  }
  return turns.map((turn, i) => {
    if (turn.undo && i !== lastUndo) turn = { ...turn, undo: undefined }
    if (!turn.attachments?.length) return turn
    return {
      ...turn,
      attachments: turn.attachments.map((a) =>
        a.kind === 'image'
          ? { name: a.name, kind: 'image' as const }
          : { name: a.name, kind: 'text' as const, text: a.text?.slice(0, 2000) }
      )
    }
  })
}

let persistTimer: ReturnType<typeof setTimeout> | undefined

/** 防抖落库：流式生成期间 watch 高频触发，静默 400ms 后才整会话 upsert 一次 */
function schedulePersist(): void {
  if (persistTimer) clearTimeout(persistTimer)
  persistTimer = setTimeout(() => {
    persistTimer = undefined
    void persistActiveSession()
  }, 400)
}

/** 活跃会话整条 upsert 到 SQLite（渲染层是唯一事实源）；写库失败放弃持久化，不影响聊天 */
async function persistActiveSession(): Promise<void> {
  const s = activeSession.value
  if (!s || !hydrated.value) return
  try {
    await api.ai.chatSession.save({
      id: s.id,
      title: s.title,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      turnsJson: JSON.stringify(stripAttachmentsForPersist(s.turns.slice(-HISTORY_MAX_TURNS)))
    })
  } catch {
    // 写库失败时放弃持久化，不影响聊天本身
  }
}

/** 立即冲刷待落库的活跃会话（切会话/页面隐藏/卸载前调用，防 KeepAlive 下丢尾差） */
function flushPersist(): void {
  if (!persistTimer) return
  clearTimeout(persistTimer)
  persistTimer = undefined
  void persistActiveSession()
}

function toggleHistory(): void {
  historyOpen.value = !historyOpen.value
  localStorage.setItem(OPEN_KEY, historyOpen.value ? '1' : '0')
}

/** 激活某个会话：正文未加载过才读库（懒加载），期间抑制落库 */
async function showSession(target: ChatSession): Promise<void> {
  if (!target.loaded) {
    suppressPersist = true
    try {
      const full = await api.ai.chatSession.get(target.id)
      target.turns = full ? sanitizeTurns(JSON.parse(full.turnsJson)) : []
    } catch {
      target.turns = []
    }
    target.loaded = true
    turns.value = target.turns
    await nextTick()
    suppressPersist = false
    return
  }
  turns.value = target.turns
}

/** 切换历史任务：冲刷并收尾当前会话 → 换活跃 id（正在生成时禁止） */
async function switchSession(id: string): Promise<void> {
  if (pending.value || id === activeId.value || !hydrated.value) return
  const target = sessions.value.find((s) => s.id === id)
  if (!target) return
  touchSession()
  flushPersist()
  activeId.value = id
  localStorage.setItem(ACTIVE_KEY, id)
  // 探针/diff/修复预览都锚定旧会话的数组下标，换会话必须一起清掉
  runProbe.value = null
  pendingDiff.value = null
  pendingRepair.value = null
  pendingCanvas.value = null
  editing.value = null
  await showSession(target)
}

/** 新任务：当前已是空任务则不重复建；超出上限时裁掉最老的（本地 + 库同步删） */
function newSession(): void {
  if (pending.value || !hydrated.value) return
  const current = activeSession.value
  if (current && current.turns.length === 0) return
  const blank = makeBlankSession()
  sessions.value = [blank, ...sessions.value]
  activeId.value = blank.id
  localStorage.setItem(ACTIVE_KEY, blank.id)
  turns.value = blank.turns
  runProbe.value = null
  pendingDiff.value = null
  pendingRepair.value = null
  pendingCanvas.value = null
  const overflow = sessions.value.splice(SESSIONS_MAX)
  for (const s of overflow) {
    saveDigest(s.id, null)
    void api.ai.chatSession.remove(s.id).catch(() => undefined)
  }
  void persistActiveSession()
  input.value = ''
  editing.value = null
}

/** 删除历史任务：删到活跃会话时切相邻的，全删光则回空任务 */
function removeSession(id: string): void {
  if (pending.value || !hydrated.value) return
  const idx = sessions.value.findIndex((s) => s.id === id)
  if (idx < 0) return
  sessions.value.splice(idx, 1)
  void api.ai.chatSession.remove(id).catch(() => undefined)
  saveDigest(id, null)
  if (id === activeId.value) {
    const next = sessions.value[Math.max(0, idx - 1)]
    if (next) {
      activeId.value = next.id
      localStorage.setItem(ACTIVE_KEY, next.id)
      runProbe.value = null
      pendingDiff.value = null
      pendingRepair.value = null
      pendingCanvas.value = null
      void showSession(next)
    } else {
      newSession()
    }
  }
}

/** 列表时间徽标：刚刚 / N分钟前 / N小时前 / 昨天 / N天前 / 月日 */
function sessionTime(ts: number): string {
  const diff = Math.max(0, Date.now() - ts)
  const mins = Math.floor(diff / 60000)
  if (mins < 1) return t('aiWorkflow.timeJustNow')
  if (mins < 60) return t('aiWorkflow.timeMinutesAgo', { n: mins })
  const hours = Math.floor(mins / 60)
  if (hours < 24) return t('aiWorkflow.timeHoursAgo', { n: hours })
  const d = new Date(ts)
  const now = new Date()
  const yesterday = new Date(now)
  yesterday.setDate(now.getDate() - 1)
  if (d.toDateString() === yesterday.toDateString()) return t('aiWorkflow.taskYesterday')
  const days = Math.floor(hours / 24)
  if (days < 7) return t('aiWorkflow.timeDaysAgo', { n: days })
  return t('aiWorkflow.timeDate', { m: d.getMonth() + 1, d: d.getDate() })
}

/** 选中的卡片工作流 id；null = 自由聊天 */
const selectedCardId = ref<string | null>(null)
/** 卡片栏容器：滚轮纵向滚动转横向滑动 */
const railRef = ref<HTMLElement>()

/** 卡片栏滚轮横滑：纵向滚轮量转 scrollLeft；触控板横向分量照常；无溢出时放行页面滚动 */
function onRailWheel(e: WheelEvent): void {
  const el = railRef.value
  if (!el || el.scrollWidth <= el.clientWidth) return
  const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX
  if (!delta) return
  el.scrollLeft += delta
  e.preventDefault()
}

/* ---------------- 功能流卡拖拽到聊天输入框 ---------------- */

/** 正在被拖拽的工作流卡 id（拖拽中输入框壳高亮为放置目标） */
const draggingCardId = ref<string | null>(null)
/** 拖拽悬停在输入框壳上：壳加深高亮提示「松手即插入」 */
const composerDragOver = ref(false)

/**
 * 工作流卡拖拽开始：dataTransfer 记录卡片 id（Firefox 要求 setData 才启动拖拽），
 * effectAllowed=copy 保持光标为复制形态；控制流卡不可拖（点击语义是进画布）。
 */
function onCardDragStart(event: DragEvent, cardId: string): void {
  draggingCardId.value = cardId
  event.dataTransfer?.setData('application/x-flow-card', cardId)
  if (event.dataTransfer) event.dataTransfer.effectAllowed = 'copy'
}

function onCardDragEnd(): void {
  draggingCardId.value = null
  composerDragOver.value = false
}

/** 输入框壳 drop：插入「@工作流名」提及并选中该卡作为聊天上下文，焦点回输入框 */
function onComposerDrop(event: DragEvent): void {
  composerDragOver.value = false
  draggingCardId.value = null
  const cardId = event.dataTransfer?.getData('application/x-flow-card')
  if (!cardId) return
  event.preventDefault()
  const card = workflowStore.summaries.find((s) => s.id === cardId && !s.archived)
  if (!card) return
  const mention = `@${card.name} `
  input.value = input.value.includes(mention) ? input.value : `${input.value}${mention}`
  selectedCardId.value = card.id
  void nextTick(() => inputRef.value?.focus())
}

/** 仅接受本页卡片发出的拖拽（带卡片 id 且仍存在），外部文件/文本照常走粘贴与附件 */
function onComposerDragOver(event: DragEvent): void {
  if (!draggingCardId.value && !event.dataTransfer?.types.includes('application/x-flow-card')) return
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
  composerDragOver.value = true
}

function onComposerDragLeave(): void {
  composerDragOver.value = false
}
const cardEditorOpen = ref(false)
/** null = 新建卡片 */
const editingCard = ref<WorkflowSummary | null>(null)
const removeConfirmId = ref<string | null>(null)
/** 被项目画布引用时的二级确认：连带移除画布引用节点后删除工作流 */
const forceRemoveId = ref<string | null>(null)
const forceRemoveNames = ref('')
const forceRemoveBusy = ref(false)
let unbindWorkflowEvents: (() => void) | undefined

/** 流式生成（思考过程/正文/工具步骤累积 + 事件订阅 + 自动滚动 + 生命周期）全部封装在 composable */
const {
  streaming,
  thinkingOpen,
  reasoningRef,
  contentRef,
  streamingReasoning,
  streamingContent,
  streamingTail,
  beginStream,
  endStream,
  stopStream
} = useAiChatStream()

const selectedCard = computed(
  () => workflowStore.summaries.find((s) => s.id === selectedCardId.value && !s.archived) ?? null
)

onMounted(() => {
  // 关联项目初始化：校验持久化的 id 仍存在（项目可能已在别处删除）
  void refreshProjects().catch(() => undefined)
})

type AiGenerateCurrentGraph = NonNullable<AiGenerateWorkflowPayload['currentGraph']>

onMounted(() => {
  void workflowStore.refresh()
})

// 工作流变化是全局流：在聊天页常驻订阅（KeepAlive 缓存期不销毁），
// 编辑器里保存/删除工作流后卡片栏与「待同步」徽标即时更新
onMounted(() => {
  unbindWorkflowEvents = workflowStore.bindEvents()
})
onUnmounted(() => {
  flushPersist()
  unbindWorkflowEvents?.()
  unbindWorkflowEvents = undefined
})
// KeepAlive 失活也冲刷（页面实例不销毁，onUnmounted 不触发）
onDeactivated(() => {
  flushPersist()
})

// KeepAlive 缓存实例：切页回来兜底重读（订阅已覆盖常规变化）。
// 3s 新鲜度门：快速来回切页不重拉，仅兜底。
const activationFresh = createFreshnessGate()
onActivated(() => {
  if (!activationFresh()) return
  void workflowStore.refresh()
  void refreshModels()
})

onMounted(async () => {
  if (configured.value !== null) return
  const settings = await api.setting.get()
  configured.value = Boolean(settings.ai.baseUrl?.trim() && settings.ai.model?.trim() && settings.ai.apiKeyEnc)
})

/** 启动水合：SQLite 会话列表 → 空库则一次性导入 localStorage 旧数据并清旧键 → 懒加载活跃会话正文 */
onMounted(async () => {
  try {
    const metas = await api.ai.chatSession.list()
    const list: ChatSession[] = metas.slice(0, SESSIONS_MAX).map((m) => ({
      id: m.id,
      title: m.title,
      createdAt: m.createdAt,
      updatedAt: m.updatedAt,
      turns: [],
      loaded: false
    }))
    if (!list.length) {
      const legacy = readLegacySessions()
      if (legacy.length) {
        for (const s of legacy) {
          void api.ai.chatSession
            .save({
              id: s.id,
              title: s.title,
              createdAt: s.createdAt,
              updatedAt: s.updatedAt,
              turnsJson: JSON.stringify(stripAttachmentsForPersist(s.turns.slice(-HISTORY_MAX_TURNS)))
            })
            .catch(() => undefined)
        }
      }
      // 无论导入成功与否都清掉旧键（空旧数据也没必要留着）
      localStorage.removeItem(SESSIONS_KEY)
      localStorage.removeItem(HISTORY_KEY)
      list.push(...legacy)
    } else {
      // 超出本地列表上限的存量行顺手清掉（旧版 30 条封顶遗留）
      for (const m of metas.slice(SESSIONS_MAX)) {
        saveDigest(m.id, null)
        void api.ai.chatSession.remove(m.id).catch(() => undefined)
      }
    }
    suppressPersist = true
    sessions.value = list
    const stored = localStorage.getItem(ACTIVE_KEY) ?? ''
    const first = list.find((s) => s.id === stored) ?? list[0]
    if (first) {
      // 先开门（persistActiveSession 有 hydrated 守卫）：后续 blank 落库 / watch 防抖都依赖它
      hydrated.value = true
      activeId.value = first.id
      localStorage.setItem(ACTIVE_KEY, first.id)
      await showSession(first)
    } else {
      const blank = makeBlankSession()
      sessions.value = [blank]
      activeId.value = blank.id
      localStorage.setItem(ACTIVE_KEY, blank.id)
      turns.value = blank.turns
      hydrated.value = true
      await persistActiveSession()
    }
    await nextTick()
    suppressPersist = false
  } catch {
    // 读库失败：保持空态且不持久化（避免把空态写回库）
  } finally {
    hydrated.value = true
  }
  // 外部 AI 修复入口：会话就绪后再发送（send 依赖 selectedCard/configured 就绪）
  void consumeAiFixQuery()
})

// 新消息（含 thinking 出现）后滚到最底
watch(
  () => [turns.value.length, pending.value],
  () =>
    nextTick(() => {
      const el = bodyRef.value
      if (el) el.scrollTop = el.scrollHeight
    })
)

/** 待同步：已有实现，但 AI 从未回填过步骤（无 syncedAt）或回填之后工作流又被改过（编辑器里手动调整等） */
function isCardStale(card: WorkflowSummary): boolean {
  if (card.nodeCount === 0) return false
  const synced = card.card?.syncedAt
  return !synced || synced < card.updatedAt
}

function cardStatusText(card: WorkflowSummary): string {
  if (!card.card) return t('aiCard.statusNone')
  if (card.nodeCount === 0) return t('aiCard.statusEmpty')
  return isCardStale(card) ? t('aiCard.statusStale') : t('aiCard.statusSynced')
}

/** 「必填但为空」的参数：创建工作流后需要用户到编辑器补填的字段 */
interface RequiredParam {
  nodeName: string
  fieldLabel: string
}

/**
 * 按 node-spec 找出 AI 生成图里 required 且值为空的字段。
 * 模板里同一条消息会调用 3 次（判空 / 条数 / v-for），长会话反复遍历节点规格；
 * result 对象引用稳定，用 WeakMap 缓存，随消息销毁自动回收。
 */
const requiredParamsCache = new WeakMap<AiWorkflowResult, RequiredParam[]>()
function requiredParamsOf(result: AiWorkflowResult): RequiredParam[] {
  const cached = requiredParamsCache.get(result)
  if (cached) return cached
  const out: RequiredParam[] = []
  for (const node of result.graph.nodes) {
    const spec = getNodeSpec(node.type)
    if (!spec) continue
    const config = (node.config ?? {}) as Record<string, unknown>
    for (const field of spec.fields) {
      if (!field.required) continue
      const value = config[field.key]
      const empty =
        value === undefined ||
        value === null ||
        value === '' ||
        (Array.isArray(value) && value.length === 0)
      if (empty) out.push({ nodeName: node.name, fieldLabel: field.label })
    }
  }
  requiredParamsCache.set(result, out)
  return out
}

/** 选中卡片时把业务说明书注入会话开头：目标 + 现有抽象步骤 + 参考文档 */
function buildCardHistory(card: WorkflowSummary): AiWorkflowTurn[] {
  const spec = card.card
  if (!spec) return []
  const lines: string[] = [t('chat.cardHistoryGoal', { goal: spec.goal })]
  if (spec.steps.length) {
    lines.push(t('chat.cardHistorySteps'))
    spec.steps.forEach((step, index) => {
      lines.push(`${t('chat.cardHistoryStepItem', { n: index + 1, title: step.title })}${step.detail ? `（${step.detail}）` : ''}`)
    })
  } else {
    lines.push(t('chat.cardHistoryStepsEmpty'))
  }
  for (const doc of spec.docs.slice(0, 5)) {
    lines.push(t('chat.cardHistoryDoc', { name: doc.name }))
    lines.push(doc.content.slice(0, 4_000))
  }
  lines.push(t('chat.cardHistoryContinue'))
  // 协议单条 history ≤16000 字符（schemas zAiWorkflowTurn）；卡片文档最多 5×4000，
  // 不截会把整次 generateWorkflow 请求卡在 IPC 校验层，表现为「AI 一直没反应」。
  return [{ role: 'user', content: lines.join('\n').slice(0, 15_000) }]
}

/** 本次会话累计用量：所有带统计的成功回复轮求和；一轮都没有时隐藏统计条。cached=前缀缓存命中合计（>0 才在统计条显示） */
const chatStats = computed(() => {
  let tokens = 0
  let ms = 0
  let rounds = 0
  let cached = 0
  for (const turn of turns.value) {
    if (turn.stats) {
      tokens += turn.stats.totalTokens
      ms += turn.stats.elapsedMs
      cached += turn.stats.cachedTokens ?? 0
      rounds++
    }
  }
  return rounds ? { tokens, ms, rounds, cached } : null
})

/* ------------------------------------------------------------------ */
/* 附件：图片（vision 多模态）与文本文件。文件选择走隐藏 input，截图走粘贴 */
/* ------------------------------------------------------------------ */

const IMAGE_MAX_BYTES = 5 * 1024 * 1024
const TEXT_MAX_BYTES = 200 * 1024
const ATTACH_MAX_COUNT = 6

function pickFiles(): void {
  fileInputRef.value?.click()
}

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error ?? new Error(t('chat.fileReadFailed')))
    reader.readAsDataURL(file)
  })
}

/** 选文件入口（input change）：按类型分流读入，超限逐个提示并跳过；重置 value 允许重复选同一文件 */
async function onFilesChosen(event: Event): Promise<void> {
  const files = Array.from((event.target as HTMLInputElement).files ?? [])
  ;(event.target as HTMLInputElement).value = ''
  await addFiles(files)
}

async function addFiles(files: File[]): Promise<void> {
  for (const file of files) {
    if (pendingFiles.value.length >= ATTACH_MAX_COUNT) {
      ui.toast(t('aiWorkflow.attachLimit'), 'warning')
      break
    }
    const isImage = file.type.startsWith('image/')
    if (isImage ? file.size > IMAGE_MAX_BYTES : file.size > TEXT_MAX_BYTES) {
      ui.toast(t('aiWorkflow.attachTooLarge', { name: file.name }), 'warning')
      continue
    }
    try {
      if (isImage) {
        pendingFiles.value.push({ name: file.name, kind: 'image', dataUrl: await readAsDataUrl(file) })
      } else {
        pendingFiles.value.push({ name: file.name, kind: 'text', text: await file.text() })
      }
    } catch {
      ui.toast(t('aiWorkflow.attachReadFailed', { name: file.name }), 'warning')
    }
  }
}

/** 粘贴截图（clipboardData.files 里的图片）直接进待发附件 */
async function onPasteFiles(event: ClipboardEvent): Promise<void> {
  const files = Array.from(event.clipboardData?.files ?? []).filter((f) => f.type.startsWith('image/'))
  if (!files.length) return
  event.preventDefault()
  await addFiles(files)
}

/** 纯附件消息的气泡占位文本（协议 content ≥1 字符） */
function attachmentsSummary(attachments: AiChatAttachment[]): string {
  return attachments.map((a) => (a.kind === 'image' ? t('chat.attachImage', { name: a.name }) : t('chat.attachFile', { name: a.name }))).join(' ')
}

async function send(overrideText?: string): Promise<void> {
  const text = (overrideText ?? input.value).trim()
  const attachments = overrideText === undefined ? [...pendingFiles.value] : []
  if ((!text && !attachments.length) || pending.value || configured.value === false) return
  // 重新发送不经过输入框：IME 组合守卫只拦键入路径
  if (overrideText === undefined && composing.value) return
  // 编排画布模式：独立链路（modifyCanvas 产出完整画布 → diff 确认 → saveCanvas），不走工作流生成管线
  if (canvasMode.value && linkedProject.value) {
    // 画布编辑链路不消费附件：不清空会让 chips 留在输入区，
    // 下次普通发送把本轮附件误带上
    await canvasEditSend(text, linkedProject.value.id)
    if (overrideText === undefined) {
      input.value = ''
      pendingFiles.value = []
    }
    return
  }
  const card = selectedCard.value
  const skill = activeSkill.value
  turns.value.push({
    id: newTurnId(),
    role: 'user',
    kind: 'text',
    content: text || attachmentsSummary(attachments),
    ...(attachments.length ? { attachments } : {}),
    ...(skill ? { skillId: skill.id } : {}),
    ...(card ? { targetCardId: card.id } : {})
  })
  if (overrideText === undefined) {
    input.value = ''
    pendingFiles.value = []
  }
  pending.value = true
  // 本次调用的标识：主进程的流式思考增量与停止按钮都按它归属
  const requestId = beginStream()
  try {
    // 选中卡片且已有实现：带上当前草稿做增量修改（P1 模式）
    // 草稿与卡片内容都以服务端实时读取为准：store 的 nodeCount/card 在跨窗口或 3s 新鲜度门内可能过期，
    // 过期 nodeCount=0 会让 AI 拿不到现有图，从零生成覆盖用户已有修改。
    let currentGraph: AiGenerateCurrentGraph | undefined
    let cardForHistory = card
    if (card) {
      const full = await api.workflow.get(card.id)
      if (full?.card) cardForHistory = { ...card, card: full.card }
      const draft = full?.draft
      if (draft && draft.nodes.length) {
        currentGraph = {
          // 与 zAiGenerateWorkflow 的上限对齐：超限会被 zod 整次剥掉，表现为请求直接失败
          nodes: draft.nodes.slice(0, 100).map((node) => ({ id: node.id, type: node.type, name: node.name, config: node.config })),
          edges: draft.edges.slice(0, 300).map((edge) => ({
            source: edge.source,
            target: edge.target,
            ...(edge.sourceHandle ? { sourceHandle: edge.sourceHandle } : {}),
            ...(edge.targetHandle ? { targetHandle: edge.targetHandle } : {})
          }))
        }
      }
    }
    // 自由聊天：卡片更新轮次的历史（完整旧图 JSON）不回灌——模型会把旧工作流的节点复刻进
    // 新图并接到数据流上；选中卡片时保留全部（buildCardHistory + currentGraph 已锚定上下文）
    const scopedTurns = card ? turns.value : turns.value.filter((turn) => !turn.targetCardId)
    // buildHistory 内部裁到最近 29 轮；加上卡片上下文 1 条，总长落在协议 history ≤ 30 之内
    const history = [...(cardForHistory ? buildCardHistory(cardForHistory) : []), ...buildHistory(scopedTurns)].slice(-30)
    // 滚动摘要（P1-1）：溢出 = 被历史窗口裁掉的早期合格轮次。本轮带现有摘要（可能滞后），
    // 溢出新增达阈值时后台增量刷新供后续轮使用 —— 摘要与发送并行，互不阻塞。
    const overflowTurns: HistoryTurn[] = splitOverflow(scopedTurns).overflow
    digestUpto.value = Math.min(digestUpto.value, overflowTurns.length)
    refreshDigestAsync(overflowTurns)
    // 技能指令注入：浅拷贝最后一条 user 消息（不污染气泡里显示的原文）
    if (skill) {
      const lastUserIdx = history.map((m) => m.role).lastIndexOf('user')
      if (lastUserIdx >= 0) {
        history[lastUserIdx] = {
          ...history[lastUserIdx],
          content: t('chat.skillInject', { skill: t(skill.titleKey), prompt: t(skill.promptKey), input: String(history[lastUserIdx].content) })
        }
      }
    }
    // 本轮附件只挂最后一条 user（历史轮次的图片不回灌，防 token 爆炸；文本附件同理只看本轮）
    if (attachments.length) {
      const lastUserIdx = history.map((m) => m.role).lastIndexOf('user')
      if (lastUserIdx >= 0) {
        history[lastUserIdx] = { ...history[lastUserIdx], attachments }
      }
    }
    const reply = await api.ai.generateWorkflow({
      history,
      requestId,
      ...(chatModelId.value ? { model: chatModelId.value } : {}),
      ...(currentGraph ? { currentGraph } : {}),
      // 滚动摘要：早期上下文压缩文本（溢出未达阈值时为空，不发）
      ...(digest.value ? { digest: digest.value } : {}),
      // 关联项目一并下发：项目知识块把该项目置顶完整展开，AI 从第一轮就围绕它回答
      ...(linkedProject.value ? { projectId: linkedProject.value.id } : {})
    })
    const result = reply.result
    turns.value.push({
      id: newTurnId(),
      role: 'assistant',
      kind: 'result',
      content: result.summary,
      result,
      targetCardId: card?.id,
      // 工具查询轨迹随结果落档（finally 才清 streaming，此处仍可读）
      ...(streaming.value?.toolCalls.length ? { toolCalls: [...streaming.value.toolCalls] } : {}),
      ...(reply.usage
        ? {
            stats: {
              totalTokens: reply.usage.totalTokens,
              elapsedMs: reply.usage.elapsedMs,
              ...(reply.usage.promptTokens != null ? { promptTokens: reply.usage.promptTokens } : {}),
              ...(reply.usage.completionTokens != null ? { completionTokens: reply.usage.completionTokens } : {}),
              ...(reply.usage.cachedTokens ? { cachedTokens: reply.usage.cachedTokens } : {})
            }
          }
        : {})
    })
  } catch (error) {
    turns.value.push({ id: newTurnId(), role: 'assistant', kind: 'text', content: toIpcMessage(error), failed: true })
  } finally {
    pending.value = false
    endStream()
  }
}

/** 停止按钮：掐断主进程生成；generateWorkflow 随即 reject，走失败分支收尾 */
async function stopGeneration(): Promise<void> {
  await stopStream()
}

/* —— 历史消息操作：复制 / 编辑 / 重新发送 —— */

const copiedKey = ref<string | null>(null)
let copiedTimer: ReturnType<typeof setTimeout> | null = null

/** 复制消息文本；key 用于该按钮短暂切换成「已复制」 */
async function copyTurn(text: string, key: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    return
  }
  copiedKey.value = key
  if (copiedTimer) clearTimeout(copiedTimer)
  copiedTimer = setTimeout(() => (copiedKey.value = null), 1500)
}

/** 编辑态：被改写的用户消息轮下标；重新发送会截断该轮及之后的历史 */
const editing = ref<{ index: number; text: string } | null>(null)

function startEdit(turn: ChatTurn, index: number): void {
  if (pending.value) return
  editing.value = { index, text: turn.content }
}

function cancelEdit(): void {
  editing.value = null
}

/** 编辑态 textarea 挂载即聚焦，光标停在末尾方便接着写（v-for 内字符串 ref 会变数组，故用函数 ref） */
function setEditRef(el: unknown): void {
  const area = el as HTMLTextAreaElement | null
  if (!area) return
  area.focus()
  area.selectionStart = area.selectionEnd = area.value.length
}

/** 从某条用户消息重新生成：截断该轮及之后的历史（旧结果对新消息已无意义），再走正常发送 */
async function resendFrom(index: number, text: string): Promise<void> {
  if (pending.value) return
  editing.value = null
  // 重发会截断历史：内嵌试运行块的锚点轮次可能被截走，直接丢弃
  if (runProbe.value && runProbe.value.turnIndex >= index) runProbe.value = null
  // diff 预览锚定的轮次被截走同样丢弃
  if (pendingDiff.value && !turns.value.includes(pendingDiff.value.turn)) pendingDiff.value = null
  turns.value.splice(index)
  await send(text)
}

function submitEdit(): void {
  const state = editing.value
  const text = state?.text.trim()
  if (!state || !text) return
  void resendFrom(state.index, text)
}

/** target 落库：更新类型/草稿/卡片步骤（createWorkflow 与 diff 确认共用） */
async function applyToTarget(turn: ChatTurn, target: WorkflowSummary, undo?: AiUndoSnapshot): Promise<void> {
  const result = turn.result
  if (!result) return
  // 无卡工作流现场构造最小卡（goal=本轮 summary、steps=AI 步骤）：卡片栏对未建卡工作流
  // 全量显示后，「更新」必须对无卡目标同样生效——旧代码 !card 直接 return 会静默不落库
  const card = target.card ?? {
    version: 1 as const,
    goal: result.summary.slice(0, 200),
    steps: result.steps ?? [],
    docs: [],
    syncedAt: new Date().toISOString()
  }
  if (result.type !== target.type) {
    await api.workflow.update({ id: target.id, type: result.type })
  }
  await api.workflow.saveGraph(target.id, result.graph)
  await api.workflow.update({
    id: target.id,
    card: { ...card, steps: result.steps ?? card.steps, syncedAt: new Date().toISOString() }
  })
  turn.applied = true
  turn.workflowId = target.id
  if (undo) setTurnUndo(turn, undo)
  ui.toast(t('aiCard.updatedToast'), 'success')
}

/** 延续修改的差异预览：确认后才落库覆盖草稿（baseDraft/baseSteps 是应用前快照，供撤销） */
const pendingDiff = ref<{
  turn: ChatTurn
  target: WorkflowSummary
  diff: GraphDiff
  baseDraft: AiWorkflowResult['graph'] | null
  baseSteps?: AiWorkflowResult['steps']
} | null>(null)

/** diff 确认：把 AI 结果覆盖到目标工作流草稿 */
async function confirmDiff(): Promise<void> {
  const state = pendingDiff.value
  if (!state) return
  applying.value = true
  try {
    const undo = state.baseDraft
      ? {
          kind: 'workflow' as const,
          workflowId: state.target.id,
          graph: state.baseDraft,
          steps: state.baseSteps
        }
      : undefined
    await applyToTarget(state.turn, state.target, undo)
    await workflowStore.refresh()
    pendingDiff.value = null
  } catch (error) {
    ui.toast(t('aiWorkflow.applyFailed'), 'danger', toIpcMessage(error))
  } finally {
    applying.value = false
  }
}

/** 失败自愈：AI 产出修复草稿 → diff 预览 → 应用后自动重跑试运行验证 */
const pendingRepair = ref<{
  turn: ChatTurn
  turnIndex: number
  workflowId: string
  graph: AiWorkflowResult['graph']
  steps?: AiWorkflowResult['steps']
  type: AiWorkflowResult['type']
  diff: GraphDiff
  baseDraft: AiWorkflowResult['graph'] | null
  baseSteps?: AiWorkflowResult['steps']
} | null>(null)

/** 请求主进程修复：读最近失败运行 + 当前草稿喂给 AI，回来先 diff 预览，不直接落库 */
async function repairTurn(turn: ChatTurn, turnIndex: number): Promise<void> {
  const workflowId = turn.workflowId
  if (!workflowId || probing.value) return
  repairing.value = true
  try {
    const result = await api.ai.repairWorkflow({
      workflowId,
      ...(probeRunIdOf(turn, turnIndex) ? { runId: probeRunIdOf(turn, turnIndex) } : {}),
      ...(chatModelId.value ? { model: chatModelId.value } : {})
    })
    const full = await api.workflow.get(workflowId)
    const base = full?.draft && full.draft.nodes.length ? full.draft : null
    const diff = diffGraphs(base, result.graph)
    if (!graphDiffHasChanges(diff)) {
      ui.toast(t('aiWorkflow.repairNoChange'), 'success')
      return
    }
    pendingRepair.value = {
      turn,
      turnIndex,
      workflowId,
      graph: result.graph,
      steps: result.steps,
      type: result.type,
      diff,
      baseDraft: base,
      baseSteps: full?.card?.steps
    }
  } catch (error) {
    ui.toast(t('aiWorkflow.repairFailed'), 'danger', toIpcMessage(error))
  } finally {
    repairing.value = false
  }
}

/** 应用 AI 修复：覆盖草稿（卡片步骤同步回填）→ 关弹窗 → 自动重跑试运行验证闭环 */
async function confirmRepair(): Promise<void> {
  const state = pendingRepair.value
  if (!state) return
  applying.value = true
  try {
    const full = await api.workflow.get(state.workflowId)
    if (full && state.type !== full.type) {
      await api.workflow.update({ id: state.workflowId, type: state.type })
    }
    await api.workflow.saveGraph(state.workflowId, state.graph)
    if (full?.card) {
      await api.workflow.update({
        id: state.workflowId,
        card: { ...full.card, steps: state.steps ?? full.card.steps, syncedAt: new Date().toISOString() }
      })
    }
    if (state.baseDraft) {
      setTurnUndo(state.turn, {
        kind: 'workflow',
        workflowId: state.workflowId,
        graph: state.baseDraft,
        steps: state.baseSteps
      })
    }
    pendingRepair.value = null
    await workflowStore.refresh()
    ui.toast(t('aiWorkflow.repairApplied'), 'success')
    // 自愈闭环的最后一步：立即用同一条试运行探针验证修复
    if (probeMatches(state.turn, state.turnIndex)) {
      void testRun(state.turn, state.turnIndex)
    }
  } catch (error) {
    ui.toast(t('aiWorkflow.repairFailed'), 'danger', toIpcMessage(error))
  } finally {
    applying.value = false
  }
}

async function createWorkflow(turn: ChatTurn): Promise<void> {
  const result = turn.result
  if (!result || turn.applied) return
  applying.value = true
  try {
    const target = turn.targetCardId
      // 只要求 id 命中且未归档：卡片栏自 2026-11 起全量显示未建卡片说明的工作流
      // （无卡 chip 也能选中作聊天目标），「更新工作流」不能再以 s.card 非空为前提，
      // 否则无卡工作流会漏进自由聊天分支被 AI 新建出重复工作流（2026-12-02 用户报）。
      ? workflowStore.summaries.find((s) => s.id === turn.targetCardId && !s.archived)
      : undefined
    // target 命中即走更新链路（无论有没有卡片说明）：未建卡的工作流被选中后
    // 点「更新工作流」必须覆盖原草稿，而不是掉进自由聊天分支新建重复工作流
    if (target) {
      // 选中目标：先与当前草稿比差异——有变更弹预览确认；无变更不落库（不打脏 updatedAt/卡片状态点）
      const full = await api.workflow.get(target.id)
      const base = full?.draft && full.draft.nodes.length ? full.draft : null
      const diff = diffGraphs(base, result.graph)
      if (graphDiffHasChanges(diff)) {
        pendingDiff.value = { turn, target, diff, baseDraft: base, baseSteps: full?.card?.steps }
        return
      }
      turn.applied = true
      turn.workflowId = target.id
      ui.toast(t('aiCard.noChangeToast'), 'success')
      await workflowStore.refresh()
    } else if (turn.targetCardId) {
      // 目标已被删除/归档：明确报错而不是静默新建（用户视角里这是「更新失败」，不是「帮我新建」）
      ui.toast(t('aiCard.applyUpdate') + '：目标工作流已不存在或已归档', 'danger')
    } else {
      // 自由聊天：创建工作流并自动生成业务说明书卡片
      const created = await api.workflow.create({
        name: result.name,
        type: result.type,
        card: {
          version: 1,
          goal: result.summary.slice(0, 200),
          steps: result.steps ?? [],
          docs: [],
          syncedAt: new Date().toISOString()
        }
      })
      await api.workflow.saveGraph(created.id, result.graph)
      turn.applied = true
      turn.workflowId = created.id
      if (linkedProject.value) {
        // 关联项目模式：发布成版本并追加进项目画布（与上一节点串行连线），留在聊天页继续构建
        try {
          const count = await attachWorkflowToProject(linkedProject.value.id, created.id)
          await refreshProjects()
          ui.toast(t('aiWorkflow.linkedToast', { name: linkedProject.value.name, n: count }), 'success')
        } catch (error) {
          ui.toast(t('aiWorkflow.attachFailed', { msg: toIpcMessage(error) }), 'warning')
        }
      } else {
        ui.toast(t('aiWorkflow.createdToast'), 'success')
        await router.push(`/workflow/${created.id}`)
      }
    }
    await workflowStore.refresh()
  } catch (error) {
    ui.toast(t('aiWorkflow.applyFailed'), 'danger', toIpcMessage(error))
  } finally {
    applying.value = false
  }
}

/* ---------------- 试运行：把本轮创建的工作流真实跑一遍，结果内嵌到回复里 ---------------- */

/** 内嵌试运行状态（会话级单例：同一时间只探一轮） */
const runProbe = ref<{
  turnIndex: number
  /** 绑定会话与工作流：切会话/重发后数组下标失去意义，靠这两项防止把探针显示到错误的轮次 */
  sessionId: string
  workflowId: string
  runId: string
  status: 'running' | 'success' | 'failed' | 'stopped'
  output: string | null
  error: string | null
  durationMs: number | null
} | null>(null)
const diagnosing = ref(false)
const repairing = ref(false)
/** 试运行/诊断/AI 修复进行中：相关按钮统一禁用 */
const probing = computed(() => runProbe.value?.status === 'running' || diagnosing.value || repairing.value)

/** 探针是否属于该轮：数组下标 + 会话 + 工作流三重绑定（旧持久化的探针缺绑定则不匹配） */
function probeMatches(turn: ChatTurn, turnIndex: number): boolean {
  const probe = runProbe.value
  return (
    !!probe &&
    probe.turnIndex === turnIndex &&
    probe.sessionId === activeId.value &&
    probe.workflowId === turn.workflowId &&
    !!probe.runId
  )
}

/** 该轮对应的运行 id：修复/诊断必须针对同一次运行，不能拿「最近一次失败」碰运气 */
function probeRunIdOf(turn: ChatTurn, turnIndex?: number): string | undefined {
  const probe = runProbe.value
  if (!probe || !probe.runId || probe.sessionId !== activeId.value || probe.workflowId !== turn.workflowId) return undefined
  if (turnIndex !== undefined && probe.turnIndex !== turnIndex) return undefined
  return probe.runId
}

/** 探针状态行文案（成功时附带耗时） */
const runProbeLabel = computed(() => {
  const probe = runProbe.value
  if (!probe) return ''
  if (probe.status === 'running') return t('aiWorkflow.runRunning')
  if (probe.status === 'stopped') return t('aiWorkflow.runStopped')
  if (probe.status === 'failed') return t('aiWorkflow.runFailed')
  const n = probe.durationMs != null ? formatDuration(probe.durationMs) : null
  return n ? t('aiWorkflow.runDone', { n }) : t('aiWorkflow.runDonePlain')
})

/** 探针状态图标 */
const runProbeIcon = computed(() => {
  const status = runProbe.value?.status
  if (status === 'running') return 'spinner' as const
  if (status === 'success') return 'check-circle' as const
  if (status === 'stopped') return 'stop-circle' as const
  return 'exclamation-circle' as const
})

/** 事件流里最后一条成功节点输出的可读 JSON（截断），没有则 null（字符串 JSON 先解包再展示） */
function probeOutputOf(events: RunNodeEvent[]): string | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event.event === 'success' && event.payload != null) {
      const json = JSON.stringify(unwrapJsonForDisplay(event.payload), null, 2)
      return json.length > 1200 ? `${json.slice(0, 1200)}\n…` : json
    }
  }
  return null
}

/** 试运行：headless 测试运行 + 轮询 log:detail 到终态（5 分钟上限） */
async function testRun(turn: ChatTurn, turnIndex: number): Promise<void> {
  const workflowId = turn.workflowId
  if (!workflowId || probing.value) return
  runProbe.value = {
    turnIndex,
    sessionId: activeId.value,
    workflowId,
    runId: '',
    status: 'running',
    output: null,
    error: null,
    durationMs: null
  }
  try {
    const { runId } = await api.run.start({ workflowId, isTest: true, headless: true })
    const probe = runProbe.value
    if (probe) probe.runId = runId
    for (let i = 0; i < 250; i++) {
      await new Promise((resolve) => setTimeout(resolve, 1200))
      const current = runProbe.value
      if (
        !current ||
        current.turnIndex !== turnIndex ||
        current.runId !== runId ||
        current.sessionId !== activeId.value ||
        current.workflowId !== workflowId
      ) {
        return
      }
      const detail = await api.log.detail(runId).catch(() => null)
      const record = detail?.record
      if (!record) continue
      if (record.status === 'running' || record.status === 'queued' || record.status === 'paused') continue
      if (record.status === 'success') {
        current.status = 'success'
        current.output = detail ? probeOutputOf(detail.events) : null
        current.durationMs = record.durationMs
      } else if (record.status === 'stopped') {
        current.status = 'stopped'
      } else {
        current.status = 'failed'
        current.error = record.error?.message ?? null
      }
      return
    }
    const timedOut = runProbe.value
    if (timedOut?.turnIndex === turnIndex && timedOut.sessionId === activeId.value && timedOut.workflowId === workflowId) {
      timedOut.status = 'failed'
      timedOut.error = t('aiWorkflow.runTimeout')
    }
  } catch (error) {
    const probe = runProbe.value
    if (probe?.turnIndex === turnIndex && probe.sessionId === activeId.value && probe.workflowId === workflowId) {
      probe.status = 'failed'
      probe.error = toIpcMessage(error)
    }
  }
}

/** 停止进行中的试运行 */
function stopProbe(): void {
  const probe = runProbe.value
  if (probe?.status === 'running' && probe.runId) void api.run.stop(probe.runId)
}

/** 失败后的 AI 诊断：主进程取最近一次失败运行 + 当前图给修复建议，以纯文本回复入史 */
async function diagnoseTurn(turn: ChatTurn): Promise<void> {
  const workflowId = turn.workflowId
  if (!workflowId || probing.value) return
  diagnosing.value = true
  try {
    // 诊断与生成走同一个模型选择（聊天页胶囊）；空串=跟随设置默认
    const answer = await api.ai.diagnoseRun({
      workflowId,
      ...(probeRunIdOf(turn) ? { runId: probeRunIdOf(turn) } : {}),
      ...(chatModelId.value ? { model: chatModelId.value } : {})
    })
    turns.value.push({ id: newTurnId(), role: 'assistant', kind: 'text', content: answer })
  } catch (error) {
    turns.value.push({ id: newTurnId(), role: 'assistant', kind: 'text', content: toIpcMessage(error), failed: true })
  } finally {
    diagnosing.value = false
  }
}

function openCreateCard(): void {
  editingCard.value = null
  cardEditorOpen.value = true
}

/* ---- 卡片重命名（卡片栏内联编辑，双击或 hover 按钮进入） ---- */
const renamingId = ref('')
const renameDraft = ref('')

/** 工作流类型 → 卡片图标（archify 节点语义：页面操作/数据请求/脚本加工） */
function typeIcon(type: WorkflowSummary['type']): IconName {
  if (type === 'http') return 'globe'
  if (type === 'script') return 'code'
  return 'desktop'
}

function startRename(card: WorkflowSummary): void {
  renamingId.value = card.id
  renameDraft.value = card.name
}

/** 重命名输入框挂载即聚焦（模板函数式 ref） */
function focusRenameInput(el: unknown): void {
  if (el) (el as HTMLInputElement).focus()
}

/** esc：置空 renamingId，随后的 blur 触发 commitRename 时被首行守卫拦下 */
function cancelRename(): void {
  renamingId.value = ''
}

async function commitRename(card: WorkflowSummary): Promise<void> {
  // 已取消/已提交（renamingId 清空）的 blur 不再处理
  if (renamingId.value !== card.id) return
  renamingId.value = ''
  const name = renameDraft.value.trim()
  if (!name || name === card.name) return
  try {
    await api.workflow.update({ id: card.id, name })
    await workflowStore.refresh()
    ui.toast(t('aiCard.renamed'), 'success')
  } catch (error) {
    ui.toast(t('aiCard.renameFailed'), 'danger', toIpcMessage(error))
  }
}

function openEditCard(card: WorkflowSummary): void {
  editingCard.value = card
  cardEditorOpen.value = true
}

async function onCardSave(spec: WorkflowCardSpec): Promise<void> {
  cardEditorOpen.value = false
  try {
    if (editingCard.value) {
      await api.workflow.update({ id: editingCard.value.id, card: spec })
    } else {
      // 新建卡片 = 创建对应工作流（草稿为默认模板，类型先给 page，生成时按结果重定）
      const created = await api.workflow.create({
        name: spec.goal.slice(0, 60) || t('aiCard.untitled'),
        type: 'page',
        card: spec
      })
      selectedCardId.value = created.id
      if (linkedProject.value) {
        // 关联项目模式：新卡片的工作流也挂进项目画布，否则会被项目过滤挡住
        try {
          await attachWorkflowToProject(linkedProject.value.id, created.id)
          await refreshProjects()
        } catch (error) {
          ui.toast(t('aiWorkflow.attachFailed', { msg: toIpcMessage(error) }), 'warning')
        }
      }
    }
    await workflowStore.refresh()
    ui.toast(t('aiCard.savedToast'), 'success')
  } catch (error) {
    ui.toast(t('aiCard.saveFailed'), 'danger', toIpcMessage(error))
  }
}

async function onCardRemove(): Promise<void> {
  const id = removeConfirmId.value
  removeConfirmId.value = null
  if (!id) return
  try {
    const result = await workflowStore.remove(id)
    if (!result.removed) {
      // service 层引用防线：被项目画布引用时不删除且不抛错——转二级确认（连带移除画布引用节点）
      forceRemoveNames.value = result.blockedBy.join('、')
      forceRemoveId.value = id
      return
    }
    if (selectedCardId.value === id) selectedCardId.value = null
    await workflowStore.refresh()
    ui.toast(t('aiCard.removedToast'), 'success')
  } catch (error) {
    ui.toast(t('aiCard.removeFailed'), 'danger', toIpcMessage(error))
  }
}

/** 强制删除：先从所有引用该工作流的项目画布移除对应节点（连带连线），引用清空后再删本体 */
async function confirmForceRemove(): Promise<void> {
  const id = forceRemoveId.value
  if (!id || forceRemoveBusy.value) return
  forceRemoveBusy.value = true
  try {
    const projects = await api.project.list()
    for (const p of projects) {
      const full = await api.project.get(p.id)
      if (!full) continue
      const kept = full.canvas.nodes.filter((n) => !(n.kind === 'workflow' && n.workflowId === id))
      if (kept.length === full.canvas.nodes.length) continue
      const keys = new Set(kept.map((n) => n.nodeKey))
      await api.project.saveCanvas(p.id, {
        nodes: kept,
        edges: full.canvas.edges.filter((e) => keys.has(e.source) && keys.has(e.target))
      })
    }
    const result = await workflowStore.remove(id)
    if (!result.removed) {
      ui.toast(t('aiCard.removeBlocked'), 'warning', result.blockedBy.join('、'))
      return
    }
    if (selectedCardId.value === id) selectedCardId.value = null
    await workflowStore.refresh()
    ui.toast(t('aiCard.removedToast'), 'success')
  } catch (error) {
    ui.toast(t('aiCard.removeFailed'), 'danger', toIpcMessage(error))
  } finally {
    forceRemoveBusy.value = false
    forceRemoveId.value = null
  }
}

function openWorkflow(id: string): void {
  void router.push(`/workflow/${id}`)
}

function clearChat(): void {
  clearConfirmOpen.value = false
  if (pending.value) return
  turns.value = []
  runProbe.value = null
  pendingDiff.value = null
  pendingRepair.value = null
  pendingCanvas.value = null
  // 清空对话 = 早期上下文不复存在，滚动摘要同步作废（摘要描述的是已删除的旧轮次）
  digest.value = ''
  digestUpto.value = 0
  if (activeId.value) saveDigest(activeId.value, null)
}

function goSettings(): void {
  // 独立窗口里没有设置页：请求主窗口跳路由并前置（EVENT_CH.appNavigate）
  if (detached.value) {
    void api.app.revealMainWindow('/settings')
    return
  }
  void router.push('/settings')
}

/** 增强提示词进行中：按钮转圈并禁用，防重复点击 */
const enhancing = ref(false)

/** 把输入框里的简短想法交给 AI 扩写成完整工作流描述，回填输入框（跟随聊天页模型选择） */
async function enhanceInput(): Promise<void> {
  const text = input.value.trim()
  if (!text || enhancing.value) return
  enhancing.value = true
  try {
    const enhanced = await api.ai.enhancePrompt({
      text,
      ...(chatModelId.value ? { model: chatModelId.value } : {})
    })
    input.value = enhanced
  } catch (error) {
    ui.toast(t('aiWorkflow.enhanceFailed', { msg: toIpcMessage(error) }), 'warning')
  } finally {
    enhancing.value = false
  }
}

/** 把聊天独立到专用窗口：主窗口离开聊天页；AppRail 入口随广播隐藏，独立窗口关闭时恢复 */
async function detachWindow(): Promise<void> {
  try {
    await api.app.openChatWindow()
  } catch (error) {
    ui.toast(t('aiWorkflow.detachFailed', { msg: toIpcMessage(error) }), 'warning')
  }
  // 独立窗口接管聊天后，主窗口回到运行面板（KeepAlive 保留聊天页实例，关窗回来历史还在）
  if (!detached.value) void router.replace('/dashboard')
}

/** 独立窗口里点「回到主窗口」：关闭本窗口，主进程广播恢复主窗口入口并聚焦 */
function closeDetached(): void {
  void api.app.closeChatWindow()
}
</script>

<style scoped>
/* 顶部助手 tab：下划线式选中态，与内容区无边框衔接 */
.agent-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: none;
  border-bottom: 2px solid transparent;
  background: transparent;
  padding: 7px 12px 8px;
  font-size: 12px;
  color: var(--text-secondary);
  cursor: pointer;
  transition: color var(--t-fast), border-color var(--t-fast);
}
.agent-tab:hover {
  color: var(--text-primary);
}
.agent-tab--on {
  border-bottom-color: var(--text-primary);
  color: var(--text-primary);
  font-weight: 600;
}
/*
 * 卡片栏（最初形态）：每张工作流卡片是一枚小 chip——状态点 + 业务目标 + 步数，
 * hover 浮现编辑/打开/删除；选中 chip 用绿色描边浅绿底。
 * 状态三色：未生成实现灰点（虚线 chip）/ 未同步黄点 / 已同步绿点。
 */
.card-rail {
  overflow-x: auto;
  scrollbar-width: none;
  padding-block: 2px;
}

.card-rail::-webkit-scrollbar {
  display: none;
}

.card-rail__empty {
  color: var(--text-tertiary);
  font-size: 12px;
  line-height: 1.6;
  padding-block: 6px;
  white-space: nowrap;
}

/* 「+」新建按钮：外壳 flex 常规项，固定在卡片栏左侧不随卡片滚动，
   与内层滚动容器 .card-rail 互不侵入——结构上杜绝按钮与卡片重叠 */
.card-new {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border: 1px dashed var(--border-strong);
  border-radius: 8px;
  background: var(--surface-panel);
  color: var(--text-tertiary);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  outline: none;
  transition:
    color 0.15s,
    border-color 0.15s;
}

.card-new:hover:not(:disabled) {
  border-color: var(--border-strong);
  color: var(--text-primary);
}

.card-new:disabled {
  cursor: default;
  opacity: 0.5;
}

/* 卡片（archify 节点卡）：类型图标 + 名称，类型定色（描边/图标徽章/浅底），
   卡片间箭头连线示意流向；未生成工作流用虚线描边 */
.flow-card {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 8px;
  max-width: 260px;
  padding: 6px 12px;
  cursor: pointer;
  border: 1.5px solid var(--border-strong);
  border-radius: 10px;
  background: var(--surface-panel);
  outline: none;
  transition:
    border-color 0.15s,
    background 0.15s,
    box-shadow 0.15s;
}

.flow-card:hover {
  border-color: var(--text-tertiary);
}

/* 拖拽中的卡片：半透明提示「正在拖到输入框」 */
.flow-card:active {
  cursor: grabbing;
}

.flow-card[draggable='true']:not(.flow-card--control) {
  cursor: grab;
}

/* 选中：Ink 描边 + 中性选中底（Aura：彩色只留给类型，激活一律 Ink） */
.flow-card--active {
  border-color: var(--border-ink);
  background: var(--surface-selected);
  box-shadow: var(--shadow-1);
}

/* 还只是说明书（未生成实现）：虚线描边 + 文字淡化 */
.flow-card--empty {
  border-style: dashed;
  opacity: 0.85;
}

.flow-card--empty .flow-card__name {
  color: var(--text-tertiary);
}

/* 类型三色：page=青（页面操作）、http=蓝（数据请求）、script=紫（脚本加工） */
.flow-card--page {
  border-color: var(--cat-page-border);
  background: color-mix(in srgb, var(--cat-page-tint) 55%, var(--surface-panel));
}

.flow-card--page .flow-card__icon {
  background: var(--cat-page-tint);
  color: var(--cat-page);
}

.flow-card--http {
  border-color: var(--cat-http-border);
  background: color-mix(in srgb, var(--cat-http-tint) 55%, var(--surface-panel));
}

.flow-card--http .flow-card__icon {
  background: var(--cat-http-tint);
  color: var(--cat-http);
}

.flow-card--script {
  border-color: var(--cat-script-border);
  background: color-mix(in srgb, var(--cat-script-tint) 55%, var(--surface-panel));
}

.flow-card--script .flow-card__icon {
  background: var(--cat-script-tint);
  color: var(--cat-script);
}

/* 控制流卡（循环/条件）：琥珀色，点击进项目画布编辑 */
.flow-card--control {
  border-color: var(--cat-control-border);
  background: color-mix(in srgb, var(--cat-control-tint) 55%, var(--surface-panel));
}

.flow-card--control .flow-card__icon {
  background: var(--cat-control-tint);
  color: var(--cat-control);
}

.flow-card__icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border-radius: 6px;
  flex: none;
  background: var(--surface-chip);
  color: var(--text-tertiary);
}

.flow-card__name {
  min-width: 0;
  overflow: hidden;
  color: var(--text-primary);
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.flow-card__rename {
  width: 150px;
  min-width: 0;
  padding: 2px 6px;
  border: 1px solid var(--border-strong);
  border-radius: 6px;
  background: var(--surface-panel);
  color: var(--text-primary);
  font-size: 12px;
  font-weight: 600;
  outline: none;
}

.flow-card__rename:focus {
  border-color: var(--border-ink);
}

/* 卡片间连线：细线 + 箭头（archify 流程语义，纯示意） */
.card-link {
  display: inline-flex;
  align-items: center;
  color: var(--text-tertiary);
  margin-inline: -2px;
}

.card-link__line {
  width: 12px;
  height: 1.5px;
  background: currentColor;
  margin-right: 1px;
}

/* 卡上的图标按钮：暖灰 → 深墨 */
.flow-card .ui-icon-btn {
  color: var(--text-tertiary);
}

.flow-card .ui-icon-btn:hover {
  color: var(--text-body);
}

.chip-actions {
  display: inline-flex;
  gap: 2px;
  opacity: 0;
  transition: opacity 0.15s;
}

.flow-card:hover .chip-actions,
.flow-card:focus-visible .chip-actions {
  opacity: 1;
}





/* 全局 base.css 对正文禁了 user-select:none（防误拖选），这里只给聊天消息流放开：
   用户/AI 正文可框选复制；按钮类交互件保持不可选，避免拖选时把按钮文字框进去。 */
.chat-msg-area {
  user-select: text;
}

.chat-msg-area button {
  user-select: none;
}

/* AI 平铺排版（Markdown 渲染产物；v-html 内容无 scoped 属性，须 :deep 穿透） */
.ai-prose {
  color: var(--text-body);
  font-size: 14px;
  line-height: 1.75;
  word-break: break-word;
}

.ai-prose :deep(p) {
  margin: 0 0 10px;
}

.ai-prose :deep(p:last-child) {
  margin-bottom: 0;
}

.ai-prose :deep(h3),
.ai-prose :deep(h4),
.ai-prose :deep(h5) {
  margin: 14px 0 6px;
  color: var(--text-primary);
  font-weight: 600;
  line-height: 1.4;
}

.ai-prose :deep(:first-child) {
  margin-top: 0;
}

.ai-prose :deep(ul),
.ai-prose :deep(ol) {
  margin: 6px 0 10px;
  padding-left: 22px;
}

/* Tailwind preflight 会重置 list-style，这里恢复 Markdown 列表标记 */
.ai-prose :deep(ul) {
  list-style: disc;
}

.ai-prose :deep(ol) {
  list-style: decimal;
}

.ai-prose :deep(li) {
  margin: 3px 0;
}

.ai-prose :deep(strong) {
  color: var(--text-primary);
  font-weight: 600;
}

.ai-prose :deep(a) {
  color: var(--text-primary);
  text-decoration: underline;
  text-underline-offset: 2px;
}

.ai-prose :deep(a:hover) {
  text-decoration: underline;
}

.ai-prose :deep(.md-code) {
  padding: 1px 5px;
  border: 1px solid var(--border-default);
  border-radius: 5px;
  background: var(--surface-chip);
  color: var(--text-primary);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 12px;
}

.ai-prose :deep(.md-pre) {
  margin: 10px 0;
  padding: 12px 14px;
  overflow-x: auto;
  border: 1px solid var(--border-default);
  border-radius: 12px;
  background: var(--surface-chip);
}

.ai-prose :deep(.md-pre code) {
  padding: 0;
  border: none;
  background: transparent;
  color: var(--text-body);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 12px;
  line-height: 1.6;
  white-space: pre;
}

/* 失败回复整段转危险色 */
.ai-prose.ai-prose--failed {
  color: var(--state-danger-text);
}

/* 工作流条：结果说明下方的轻量标识行（名称 + 类型 + 步数） */
.wf-line {
  display: flex;
  align-items: center;
  gap: 8px;
  width: fit-content;
  max-width: 100%;
  margin-top: 10px;
  padding: 7px 12px;
  border: 1px solid var(--border-default);
  border-radius: 12px;
  background: var(--surface-chip);
}

.wf-line__name {
  color: var(--text-primary);
  font-size: 12px;
  font-weight: 600;
}

.wf-line__type {
  padding: 1px 8px;
  border-radius: 999px;
  background: var(--surface-chip);
  color: var(--text-secondary);
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
}

.wf-line__meta {
  color: var(--text-tertiary);
  font-size: 11px;
}

/* 思考过程：无卡片底，ChatGPT 式浅灰小字，可折叠 */
.thinking-card {
  border: none;
  background: transparent;
}

.thinking-head {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 2px 0;
  border: none;
  background: transparent;
  color: var(--text-tertiary);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  outline: none;
}

.thinking-body {
  max-height: 220px;
  margin: 0;
  padding: 4px 0 2px;
  overflow-y: auto;
  color: var(--text-tertiary);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 11px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
}

/* 工具查询轨迹：模型生成前调用的只读工具，轻量列表（流式实时 + 历史结果卡共用） */
.tool-steps {
  margin-top: 10px;
  padding: 8px 12px;
  border: 1px dashed var(--border-default);
  border-radius: 10px;
  background: var(--surface-chip);
}

.tool-steps--history {
  margin-top: 0;
  margin-bottom: 10px;
}

.tool-steps__title {
  display: block;
  margin-bottom: 4px;
  color: var(--text-tertiary);
  font-size: 11px;
  font-weight: 500;
}

.tool-steps__item {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--text-secondary);
  font-size: 11px;
  line-height: 1.7;
}

/* 正文流式预览：模型输出的工作流 JSON 逐字滚出，浅描边代码块 */
.stream-card {
  margin-top: 10px;
  overflow: hidden;
  border: 1px solid var(--border-default);
  border-radius: 10px;
  background: var(--surface-chip);
}

.stream-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 12px;
  border-bottom: 1px solid var(--border-default);
  color: var(--text-tertiary);
  font-size: 12px;
  font-weight: 500;
}

.stream-count {
  flex: none;
  color: var(--text-tertiary);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

.stream-body {
  max-height: 180px;
  margin: 0;
  padding: 8px 12px;
  overflow-y: auto;
  color: var(--text-secondary);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 11px;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
}

/* 试运行内嵌块：轻量状态行 + 输出预览，随状态换描边色 */
.run-probe {
  overflow: hidden;
  border: 1px solid var(--border-default);
  border-radius: 10px;
  padding: 8px 12px;
  background: var(--surface-chip);
}

.run-probe[data-status='success'] {
  border-color: color-mix(in srgb, var(--state-success) 30%, var(--border-default));
}

.run-probe[data-status='failed'] {
  border-color: color-mix(in srgb, var(--state-danger) 30%, var(--border-default));
}

.run-probe__head {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--text-primary);
  font-size: 12px;
  font-weight: 500;
}

.run-probe[data-status='failed'] .run-probe__head {
  color: var(--state-danger-text);
}

.run-probe[data-status='success'] .run-probe__head {
  color: var(--state-success-text);
}

.run-probe__error {
  margin: 6px 0 0;
  color: var(--state-danger-text);
  font-size: 12px;
  line-height: 1.5;
  word-break: break-word;
}

.run-probe__label {
  margin: 8px 0 2px;
  color: var(--text-tertiary);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.04em;
}

.run-probe__output {
  max-height: 200px;
  margin: 0;
  padding: 8px 10px;
  overflow-y: auto;
  border-radius: 8px;
  background: var(--surface-panel);
  color: var(--text-secondary);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 11px;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
}

.run-probe__empty {
  margin: 6px 0 0;
  color: var(--text-tertiary);
  font-size: 11px;
}

.run-probe .spin {
  animation: chat-probe-spin 0.9s linear infinite;
}

@keyframes chat-probe-spin {
  to {
    transform: rotate(360deg);
  }
}

/* 对话运行统计条：输入框上方的小胶囊（图标 + 标签: 值） */
.chat-stat {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 10px;
  border: 1px solid var(--border-default);
  border-radius: 999px;
  background: var(--surface-chip);
  color: var(--text-secondary);
  font-size: 11px;
  line-height: 1.2;
}

/* 输入框容器：大圆角浅灰壳 + 轻阴影（ChatGPT 式），文字区与工具行分离；
   拖拽悬停高亮为放置目标（功能流卡拖入）。
   聚焦反馈只落在聊天框本体：去描边（压掉 base.css 全局 focus-visible 兜底环），
   改用加深的柔和 box-shadow（内 1px 双层叠色更深，无生硬边线） */
.composer-shell {
  border-radius: 26px;
  background: var(--surface-chip);
  box-shadow: var(--shadow-1);
}

.composer-shell:focus-within {
  box-shadow:
    var(--shadow-1),
    0 0 0 1px var(--ring-color),
    0 0 0 3px var(--ring-color);
}

.composer-input:focus-visible {
  outline: none;
  box-shadow: none;
}

.composer-shell--drop {
  background: var(--surface-selected);
  box-shadow:
    0 0 0 2px var(--ring-border),
    var(--shadow-1);
}

/* 文字区：上方留白，底部让位工具行；超高后内部滚动 */
.composer-input {
  max-height: 180px;
  padding: 13px 16px 6px;
  overflow-y: auto;
}

.composer-shell textarea:disabled {
  color: var(--text-tertiary);
}

/* 用户消息里的附件：图片缩略图 / 文件与降级占位 chip */
.attach-thumb {
  display: block;
  max-width: 220px;
  max-height: 160px;
  border-radius: 10px;
  object-fit: cover;
}

.attach-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 220px;
  padding: 3px 8px;
  border: 1px solid var(--border-default);
  border-radius: 8px;
  font-size: 11px;
  background: var(--surface-chip);
}

/* 已选技能 chip：中性选中胶囊，× 移除 */
.skill-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: calc(100% - 32px);
  margin: 12px 16px 0;
  padding: 4px 6px 4px 10px;
  overflow: hidden;
  border: 1px solid var(--border-strong);
  border-radius: 999px;
  background: var(--surface-selected);
  color: var(--text-primary);
  font-size: 11px;
  font-weight: 500;
}

.skill-chip__x {
  display: inline-flex;
  padding: 2px;
  border: none;
  background: transparent;
  color: inherit;
  cursor: pointer;
  opacity: 0.65;
}

.skill-chip__x:hover {
  opacity: 1;
}

/* 左侧历史任务栏：无边框新建行 + 「最近」分组 + 会话列表（当前项选中底，hover 时间换删除） */
.session-new {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  height: 32px;
  padding: 0 8px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 500;
  text-align: left;
  cursor: pointer;
  outline: none;
  transition:
    color 0.15s,
    background 0.15s;
}

.session-new:hover:not(:disabled) {
  background: var(--surface-hover);
  color: var(--text-primary);
}

.session-new:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

/* 分组标签：11px 元信息，上间距拉开一档 */
.session-group {
  padding: 14px 8px 6px;
  color: var(--text-tertiary);
  font-size: 11px;
}

/* 会话行：32px 行高 + 12px 标签字号，与侧栏密度一致 */
.session-item {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 32px;
  padding: 0 8px;
  border-radius: 8px;
  color: var(--text-body);
  font-size: 12px;
  cursor: pointer;
  transition:
    color 0.15s,
    background 0.15s;
}

.session-item:hover {
  background: var(--surface-hover);
}

.session-item--on {
  background: var(--surface-selected);
  color: var(--text-primary);
  font-weight: 500;
}

.session-item__time {
  font-size: 11px;
  color: var(--text-tertiary);
  white-space: nowrap;
}

.session-item__x {
  display: none;
  align-items: center;
  color: var(--text-tertiary);
}

.session-item:hover .session-item__time {
  display: none;
}

.session-item:hover .session-item__x {
  display: inline-flex;
}

.session-item__x:hover {
  color: var(--state-danger);
}

/* 关联项目 chip（顶栏）+ 项目选择菜单（往下弹，复用 skill-menu 的遮罩） */
.project-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 240px;
  padding: 5px 12px;
  border: 1px solid var(--border-default);
  border-radius: 999px;
  background: var(--surface-panel);
  color: var(--text-secondary);
  font-size: 12px;
  cursor: pointer;
  outline: none;
}

.project-chip:hover {
  border-color: var(--border-strong);
  background: var(--surface-hover);
}

/* 关联中：Ink 实心胶囊（Aura：选中芯片用 Ink，彩色只留给状态） */
.project-chip--on {
  border-color: transparent;
  background: var(--surface-inverse);
  color: var(--text-inverse);
}

.project-chip--on:hover {
  border-color: transparent;
  background: var(--surface-inverse-hover);
}

.project-chip__x {
  display: inline-flex;
  color: var(--text-tertiary);
}

.project-chip--on .project-chip__x {
  color: color-mix(in srgb, var(--text-inverse) 72%, transparent);
}

.project-chip__x:hover {
  color: var(--state-danger);
}

.project-menu {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 31;
  width: 280px;
  padding: 6px;
  border: 1px solid var(--border-default);
  border-radius: 14px;
  background: var(--surface-panel);
  box-shadow: var(--shadow-float);
}

.project-menu__list {
  max-height: 240px;
  overflow-y: auto;
}

.project-menu__empty {
  padding: 10px 8px;
  color: var(--text-tertiary);
  font-size: 11px;
}

.project-menu__new {
  margin-top: 4px;
  border-top: 1px solid var(--border-subtle);
  padding-top: 4px;
}

.project-menu__input {
  width: 100%;
  padding: 7px 10px;
  border: 1px solid var(--border-default);
  border-radius: 8px;
  font-size: 12px;
  outline: none;
}

.project-menu__input:focus {
  border-color: var(--ring-border);
}

/* 技能弹出菜单：工具行技能钮上方浮层，点遮罩关闭 */
.skill-menu-mask {
  position: fixed;
  inset: 0;
  z-index: 30;
}

.skill-menu {
  position: absolute;
  bottom: 44px;
  left: 0;
  z-index: 31;
  width: 300px;
  padding: 6px;
  border: 1px solid var(--border-default);
  border-radius: 14px;
  background: var(--surface-panel);
  box-shadow: var(--shadow-float);
}

.skill-menu__title {
  padding: 4px 8px 6px;
  color: var(--text-tertiary);
  font-size: 11px;
  font-weight: 600;
}

.skill-menu__item {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  width: 100%;
  padding: 7px 8px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text-body);
  text-align: left;
  cursor: pointer;
  outline: none;
}

.skill-menu__item:hover {
  background: var(--surface-hover);
}

.skill-menu__item--on {
  background: var(--surface-selected);
}

.skill-menu__icon {
  display: inline-flex;
  margin-top: 1px;
  color: var(--text-tertiary);
}

.skill-menu__item--on .skill-menu__icon {
  color: var(--text-primary);
}

.skill-menu__check {
  margin-top: 2px;
  color: var(--text-primary);
}

/* 工具行图标钮：圆形（ChatGPT 式）；发送 = Ink 实心，停止 = 白底描边 */
.composer-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 32px;
  height: 32px;
  border: none;
  border-radius: 999px;
  cursor: pointer;
  transition:
    box-shadow 0.15s ease,
    filter 0.15s ease,
    opacity 0.15s ease;
}

/* 左侧技能钮：透明底暖灰，选中技能时转 Ink */
.composer-btn--skill {
  background: transparent;
  color: var(--text-tertiary);
}

/* 增强提示词钮：与技能钮同款透明暖灰；进行中图标持续旋转 */
.composer-btn--enhance {
  background: transparent;
  color: var(--text-tertiary);
}

.composer-btn--enhance:hover:not(:disabled) {
  background: var(--surface-hover);
  color: var(--text-body);
}

.composer-btn--enhance:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}

.composer-btn--enhance.composer-btn--enhancing :deep(svg) {
  animation: composer-spin 0.9s linear infinite;
}

@keyframes composer-spin {
  to {
    transform: rotate(360deg);
  }
}

/* 模型胶囊：宽随模型名自适应（覆盖基类 32px 圆钮） */
.composer-btn--model {
  width: auto;
  gap: 5px;
  padding-inline: 9px;
  border-radius: 999px;
  background: transparent;
  color: var(--text-tertiary);
  max-width: 170px;
}

.composer-btn--model:hover:not(:disabled) {
  background: var(--surface-hover);
  color: var(--text-body);
}

.composer-btn--model:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}

.composer-btn--model.composer-btn--on {
  color: var(--text-primary);
}

.composer-btn__model-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
  font-weight: 500;
  line-height: 1;
}

.composer-btn--skill:hover:not(:disabled) {
  background: var(--surface-hover);
  color: var(--text-body);
}

.composer-btn--skill:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}

.composer-btn--skill.composer-btn--on {
  color: var(--text-primary);
}

/* 发送 = Ink 实心（Aura 主按钮唯一色） */
.composer-btn--send {
  background: var(--surface-inverse);
  color: var(--text-inverse);
}

.composer-btn--send:hover:not(:disabled) {
  background: var(--surface-inverse-hover);
}

.composer-btn--send:disabled {
  background: var(--surface-selected);
  color: var(--text-tertiary);
  cursor: not-allowed;
  opacity: 1;
}

/* 停止 = 白底 1px 描边，方正干脆不做荧光 */
.composer-btn--stop {
  background: var(--surface-panel);
  color: var(--text-primary);
  box-shadow: 0 0 0 1px var(--border-strong);
}

.composer-btn--stop:hover {
  box-shadow: 0 0 0 1px var(--ring-border);
}

/* 平铺步骤列表的序号圆徽 */
.result-step-no {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  min-width: 16px;
  height: 16px;
  margin-top: 2px;
  padding-inline: 4px;
  border-radius: 999px;
  background: var(--fill-neutral);
  color: var(--text-secondary);
  font-size: 11px;
  font-weight: 700;
}

/* 消息操作条：hover / 键盘聚焦时浮现（复制 / 编辑 / 重新发送） */
.turn-actions {
  display: flex;
  gap: 2px;
  margin-top: 4px;
  opacity: 0;
  transition: opacity 0.15s;
}

.group:hover .turn-actions,
.group:focus-within .turn-actions {
  opacity: 1;
}

.turn-action {
  padding: 2px 8px;
  border: none;
  border-radius: 999px;
  background: transparent;
  font-size: 11px;
  line-height: 1.5;
  color: var(--text-tertiary);
  cursor: pointer;
}

.turn-action:hover:not(:disabled),
.turn-action:focus-visible {
  background: var(--surface-hover);
  color: var(--text-primary);
}

.turn-action:disabled {
  opacity: 0.45;
  cursor: default;
}

.turn-action--primary {
  color: var(--text-primary);
  font-weight: 600;
}
</style>
