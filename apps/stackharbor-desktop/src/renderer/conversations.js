function conversationExecutionPlan(threadId) {
  if (!threadId) return null;
  const { requirements } = getWorkbenchData();
  const belongs = task => task.conversationId ? task.conversationId === threadId :
    requirements.some(item => item.id && item.id === task.requirementId && item.conversationId === threadId);
  // Mirror the existing project-wide start entry, including delayed retries.
  const tasks = state.tasks.filter(task => ['queued', 'cooling_down'].includes(task.status));
  if (!tasks.some(belongs)) return null;
  const lines = [
    `仓库：${activeRepo.repoPath} · 整队列共 ${tasks.length} 项，确认后立即执行。部分执行或定时请前往任务中心。`,
    `并发上限 ${state.maxConcurrency} · 停止时间 ${state.stopTime}`,
    `保护路径：${state.protectedPaths?.join('、') || '无'} · 门禁以本机用户权限运行，仅授权可信仓库`,
  ];
  for (const task of tasks) {
    const executor = task.verifyOnly ? '仅验证' : `${task.provider} ${task.model || '默认模型'}`;
    const commands = state.gates?.length ? state.gates.map(stage => stage.command).join('\n') : task.verifyCmd || state.verifyCmd;
    lines.push(`\n${belongs(task) ? '本对话' : '其他来源'} · ${task.id} · ${task.title} · ${statusMeta[task.status]?.label || task.status}`,
      `${executor} · 依赖 ${task.dependsOn || '无'} · 重试 ${task.retries || 0} 次`, `门禁：${commands || '未设置'}`);
  }
  return { mixed: !tasks.every(belongs), text: lines.join('\n'), snapshot: JSON.stringify([lines, tasks, state.crossReview]) };
}

function renderConversations() {
  const root = document.getElementById('conversationsContent');
  if (!root) return;
  if (!activeRepo || !desktop?.askConversation) {
    root.innerHTML = '<p class="work-panel empty-state text-sm text-slate-400">请先选择本地项目。演示模式不会调用付费服务。</p>';
    return;
  }

  const { repoPath, name } = activeRepo;
  const { conversations, requirements } = getWorkbenchData();
  const sessions = renderConversations.sessions ??= new Map();
  if (!sessions.has(repoPath)) sessions.set(repoPath, { selected: conversations[0]?.id || '', drafts: new Map() });
  const session = sessions.get(repoPath);
  const conversationSearch = String(session.search || '').trim().toLowerCase();
  const visibleConversations = conversations.filter(item => !conversationSearch || String(item.title || '').toLowerCase().includes(conversationSearch));
  const thread = conversations.find(item => item.id === session.selected);
  const threadId = thread?.id || '';
  if (!session.drafts.has(threadId)) session.drafts.set(threadId, { content: '', ...getAiDefaults() });
  const draft = session.drafts.get(threadId);
  const discussionRoles = typeof aiTeam !== 'undefined' ? aiTeam.getRoles().filter(role => role.kind !== 'execute') : [];
  const executionRoles = typeof aiTeam !== 'undefined' ? aiTeam.getRoles('execute') : [];
  const messages = thread?.messages || [];
  const getSpeaker = message => message.role === 'user' ? '我' : message.provider === 'codex' ? 'Codex' : 'Claude';
  const transcript = () => messages.map(message => `${getSpeaker(message)}：${message.content}`).join('\n\n');
  const plan = conversationExecutionPlan(threadId);
  const locked = () => session.pending || switchingRepo || startingShift || backgroundActive || state.shiftActive || loadFailed || lastSaveFailed;
  const disabled = locked() ? 'disabled' : '';
  const linkedRequirements = requirements.filter(item => thread && item.conversationId === thread.id);
  const linkedTasks = state.tasks.filter(task => thread && (task.conversationId === thread.id ||
    linkedRequirements.some(item => item.id && item.id === task.requirementId)));
  const startedAt = thread?.createdAt ? new Date(thread.createdAt) : null;
  const sessionDate = startedAt && Number.isFinite(startedAt.getTime())
    ? `${startedAt.toDateString() === new Date().toDateString() ? '今天' : startedAt.toLocaleDateString('zh-CN')} · ${startedAt.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`
    : '';
  const agentName = draft.provider === 'claude' ? 'Claude' : 'Codex';
  const roleName = discussionRoles.find(role => role.id === draft.roleId)?.name || '通用 Agent';
  const field = 'rounded-lg border border-slate-700 bg-obsidian-900 p-2 text-sm';
  root.innerHTML = `<div class="conversation-shell">
    <aside class="conversation-sidebar" aria-label="对话列表">
      <div class="conversation-sidebar-heading"><div><span class="conversation-eyebrow">AGENT WORKSPACE</span><strong>对话</strong></div><button class="conversation-new-button" data-action="new" aria-label="新建对话" title="新建对话">+ 新对话</button></div>
      <label class="conversation-search"><i data-lucide="search" aria-hidden="true"></i><input data-conversation-search type="search" value="${escapeHtml(session.search || '')}" placeholder="搜索对话" aria-label="搜索对话"></label>
      <div class="conversation-sidebar-section-label"><span>最近对话</span><span class="conversation-count">${conversations.length}</span></div>
      <select aria-label="项目对话" class="${field} conversation-thread-select" data-thread>
        <option value="">新对话</option>${conversations.map(item => `<option value="${escapeHtml(item.id)}" ${item === thread ? 'selected' : ''}>${escapeHtml(item.title)}</option>`).join('')}
      </select>
      <div class="conversation-session-list">${visibleConversations.map(item => `<button class="conversation-session ${item === thread ? 'is-active' : ''}" data-session="${escapeHtml(item.id)}" data-session-title="${escapeHtml(String(item.title || '').toLowerCase())}"><span class="conversation-session-icon" aria-hidden="true"></span><span class="conversation-session-copy"><span class="conversation-session-title">${escapeHtml(item.title)}</span><span class="conversation-session-meta">${item.messages?.length || 0} 条消息</span></span></button>`).join('') || `<p class="conversation-sidebar-empty" data-session-empty>${conversationSearch ? '没有匹配的对话' : '还没有对话'}</p>`}</div>
      <div class="conversation-sidebar-footer">
        <div class="conversation-project" title="${escapeHtml(name)}"><strong><span class="conversation-status-dot"></span><span>${escapeHtml(name)}</span></strong><p>仅发送项目名和对话，不读取仓库内容</p></div>
        <div class="conversation-local-status"><span class="conversation-status-dot"></span>${lastSaveFailed ? '会话保存失败' : '会话保存在本地'}</div>
      </div>
    </aside>
    <div class="conversation-main">
      <header class="conversation-header"><div class="conversation-title-wrap"><button class="conversation-back-button" data-action="home" aria-label="返回工作台" title="返回工作台"><i data-lucide="arrow-left"></i></button><div class="conversation-agent-mark" aria-hidden="true">✦</div><div class="conversation-title"><span class="conversation-eyebrow">AGENT SESSION</span><h2 title="${escapeHtml(thread?.title || '新建对话')}">${escapeHtml(thread?.title || '新建对话')}</h2><div class="conversation-subtitle"><span class="conversation-status-dot"></span>本地项目 · 只读上下文</div></div></div><div class="conversation-header-meta"><span class="conversation-mode-pill">${agentName} Agent</span><button class="secondary-button" data-action="ai-settings">AI 设置</button></div></header>
      <div class="conversation-workspace">
        <section class="conversation-chat-column">
          ${sessionDate ? `<div class="conversation-date">${escapeHtml(sessionDate)}</div>` : ''}
          <div class="conversation-chat-scroll" data-history>
          <div class="conversation-history" role="log" aria-label="对话记录">${messages.map((message, messageIndex) => `
            <article class="chat-message ${message.role === 'user' ? 'chat-user' : 'chat-assistant'}">
              <div class="chat-message-avatar" aria-hidden="true">${message.role === 'user' ? '我' : '✦'}</div>
              <div class="chat-message-body">
                <div class="chat-message-meta"><strong>${getSpeaker(message)}</strong><span>${message.role === 'user' ? '指令' : '只读分析'}</span></div>
                <p class="whitespace-pre-wrap break-words">${escapeHtml(message.content)}</p>
                ${message.role === 'assistant' ? `
                  ${messageIndex === messages.length - 1 ? '<div class="chat-next-card"><strong><span class="conversation-status-dot"></span>下一步由你决定</strong><p>继续澄清，或把讨论整理为任务或需求，不会自动执行。</p></div>' : ''}
                  <div class="chat-workflow-actions"><button type="button" data-action="task" ${disabled}>转为执行任务</button><button type="button" data-action="requirement" ${disabled}>保存为需求</button><button type="button" data-action="scope" ${disabled}>继续澄清</button></div>
                  <div class="chat-message-actions"><button type="button" data-action="copy-message" data-message-index="${messageIndex}"><i data-lucide="copy" aria-hidden="true"></i>复制</button></div>` : ''}
              </div>
            </article>`).join('') || '<div class="conversation-empty"><div class="conversation-empty-icon" aria-hidden="true">✦</div><strong>和 Agent 一起开始工作</strong><p>描述目标、约束和期望结果。Agent 会先帮助你澄清问题，再整理成可执行的任务。</p></div>'}</div>
          ${draft.task ? `<form data-task class="conversation-task-form">
      <p>${escapeHtml(draft.task.provider)} · ${escapeHtml(draft.task.model || 'CLI 默认模型')}</p>
      <label>执行角色（独立于对话角色）<select name="roleId" class="${field}"><option value="">不选择角色</option>${executionRoles.map(role =>
        `<option value="${escapeHtml(role.id)}" ${draft.task.roleId === role.id ? 'selected' : ''}>${escapeHtml(role.name)} v${role.version}</option>`).join('')}</select></label>
      <input class="${field} w-full" name="title" aria-label="任务标题" required value="${escapeHtml(draft.task.title)}">
      <textarea class="${field} w-full" rows="6" name="prompt" aria-label="执行指令" required>${escapeHtml(draft.task.prompt)}</textarea>
      <div class="flex items-center gap-3">
        <button class="primary-button" ${disabled}>确认入队，不启动</button><button type="button" data-action="cancel">取消</button></div>
    </form>` : ''}
          </div>
          <form class="conversation-composer" data-chat>
            <textarea rows="3" name="content" aria-label="对话内容" placeholder="继续告诉 Agent 你的目标、约束或验收标准…" required maxlength="100000" ${disabled}>${escapeHtml(draft.content)}</textarea>
            <div class="conversation-composer-toolbar">
              <span class="conversation-context-chip">${agentName}</span><span class="conversation-context-chip" title="${escapeHtml(roleName)}">${escapeHtml(roleName)}</span>
              <div class="conversation-send-group"><span class="conversation-context-chip is-safe">每轮单独授权</span><button type="submit" class="primary-button conversation-send-button" ${disabled}>${session.pending ? '等待 Agent 回复…' : '发送'} <span>⌘↵</span></button></div>
            </div>
            <div class="conversation-composer-hint"><span title="${escapeHtml(name)}">项目名：${escapeHtml(name)}</span><span>不读取源码 · 不执行任务</span></div>
            ${locked() && !session.pending ? '<p class="conversation-lock-note">执行、切换项目或存储异常期间仅可查看对话。</p>' : ''}
          </form>
        </section>
        <aside class="conversation-context-rail" aria-label="本轮上下文">
          <div class="conversation-rail-heading"><strong>本轮上下文</strong></div>
          <section class="conversation-rail-section"><div class="conversation-rail-label">安全边界</div><div class="conversation-safe-list"><div><strong><span></span>只读对话</strong><em>已启用</em></div><div><strong><span></span>不读取源码</strong><em>已启用</em></div><div><strong><span></span>不执行命令</strong><em>已启用</em></div></div></section>
          <section class="conversation-rail-section"><div class="conversation-rail-label">Agent 配置</div><form class="conversation-agent-config" data-agent-config>
            <label>工具<select name="provider" aria-label="对话工具" ${disabled}><option value="codex" ${draft.provider === 'codex' ? 'selected' : ''}>Codex CLI</option><option value="claude" ${draft.provider === 'claude' ? 'selected' : ''}>Claude Code</option></select></label>
            <label>角色<select name="roleId" aria-label="对话角色" ${disabled}><option value="">通用 Agent</option>${discussionRoles.map(role => `<option value="${escapeHtml(role.id)}" ${draft.roleId === role.id ? 'selected' : ''}>${escapeHtml(role.name)} v${role.version}</option>`).join('')}</select></label>
            <label>模型<input name="model" aria-label="对话模型 ID" maxlength="100" value="${escapeHtml(draft.model)}" placeholder="CLI 默认模型" ${disabled}></label>
          </form></section>
          <section class="conversation-rail-section"><div class="conversation-rail-label">下一步</div><div class="conversation-next-list"><button data-action="scope" ${disabled}><strong>补充范围</strong><span>把目标、边界和验收标准写清楚</span></button><button data-action="task" ${disabled}><strong>转快速任务</strong><span>将当前讨论交给执行队列</span></button><button data-action="requirement" ${disabled}><strong>整理需求草稿</strong><span>保留讨论结果，稍后继续</span></button></div></section>
          ${linkedRequirements.length || linkedTasks.length ? `<section class="conversation-rail-section"><div class="conversation-rail-label">关联交付</div>${linkedRequirements.map(item => `<button class="conversation-related-entry" data-action="requirements">需求 · ${escapeHtml(item.title || item.id)}</button>`).join('')}${linkedTasks.map(task => `<button class="conversation-related-entry" data-progress="${escapeHtml(task.id)}">${escapeHtml(task.id)} · ${escapeHtml(task.title)} · ${escapeHtml(statusMeta[task.status]?.label || task.status)}${task.reason ? `<span>${escapeHtml(task.reason)}</span>` : ''}</button>`).join('')}</section>` : ''}
          ${plan ? `<section class="conversation-rail-section conversation-plan-section"><div class="conversation-rail-label">执行安排</div><p class="whitespace-pre-wrap break-words">${escapeHtml(plan.text)}</p>${plan.mixed ? '<p class="conversation-warning">队列含非本对话任务，请去任务中心核对。</p>' : `<button class="primary-button conversation-rail-primary" data-action="start" ${disabled}>确认安排并预检</button>`}<button class="secondary-button conversation-rail-secondary" data-action="queue">去任务中心</button></section>` : ''}
          <p class="conversation-rail-footnote">内容优先 · 操作靠近 · 权限明确</p>
        </aside>
      </div>
    </div>
  </div>`;
  if (typeof window !== 'undefined' && window.lucide?.createIcons) {
    window.lucide.createIcons({ attrs: { 'aria-hidden': 'true' } });
  }

  const history = root.querySelector('[data-history]');
  history.scrollTop = history.scrollHeight;
  root.querySelector('[data-thread]').onchange = event => {
    session.selected = event.target.value;
    renderConversations();
  };
  const searchField = root.querySelector('[data-conversation-search]');
  if (searchField) searchField.oninput = event => {
    session.search = event.target.value;
    const normalizedSearch = session.search.trim().toLowerCase();
    const sessionButtons = typeof root.querySelectorAll === 'function' ? root.querySelectorAll('[data-session]') : [];
    sessionButtons.forEach(button => {
      button.hidden = Boolean(normalizedSearch && !String(button.dataset.sessionTitle || '').includes(normalizedSearch));
    });
    const emptyState = root.querySelector('[data-session-empty]');
    if (emptyState) emptyState.hidden = [...sessionButtons].some(button => !button.hidden) || !normalizedSearch;
  };
  const chat = root.querySelector('[data-chat]');
  const contentField = chat.elements?.content;
  if (contentField && typeof contentField.addEventListener === 'function') contentField.addEventListener('keydown', event => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      if (typeof chat.requestSubmit === 'function') chat.requestSubmit();
      else if (typeof chat.onsubmit === 'function') chat.onsubmit({ preventDefault() {} });
    }
  });
  chat.oninput = () => {
    if (chat.elements?.content) draft.content = chat.elements.content.value;
    const legacyRoleId = chat.elements?.roleId?.value;
    const legacyProvider = chat.elements?.provider?.value;
    if (legacyRoleId !== undefined && (draft.roleId || '') !== legacyRoleId) {
      draft.roleId = legacyRoleId;
      const role = discussionRoles.find(candidate => candidate.id === draft.roleId);
      if (role) Object.assign(draft, { provider: role.provider, model: role.model, roleVersion: role.version });
      renderConversations();
      return;
    }
    if (legacyProvider !== undefined) {
      if (draft.provider !== legacyProvider) {
        Object.assign(draft, getAiDefaults(legacyProvider));
        renderConversations();
      } else if (chat.elements?.model) draft.model = chat.elements.model.value.trim();
    }
  };

  const agentConfig = root.querySelector('[data-agent-config]');
  if (agentConfig?.elements) {
    agentConfig.onsubmit = event => event.preventDefault();
    agentConfig.oninput = () => {
      if (agentConfig.elements.model) draft.model = agentConfig.elements.model.value.trim();
    };
    agentConfig.onchange = () => {
      const provider = agentConfig.elements.provider?.value || draft.provider;
      const roleId = agentConfig.elements.roleId?.value || '';
      if ((draft.roleId || '') !== roleId) {
        draft.roleId = roleId;
        const role = discussionRoles.find(candidate => candidate.id === roleId);
        if (role) Object.assign(draft, { provider: role.provider, model: role.model, roleVersion: role.version });
      } else if (draft.provider !== provider) {
        Object.assign(draft, getAiDefaults(provider));
      } else if (agentConfig.elements.model) {
        draft.model = agentConfig.elements.model.value.trim();
      }
      renderConversations();
    };
  }
  chat.onsubmit = async event => {
    event.preventDefault();
    if (locked() || repoPath !== activeRepo?.repoPath || !draft.content.trim()) return;
    const question = { role: 'user', content: draft.content.trim() };
    const provider = draft.provider;
    const model = draft.model;
    session.pending = true;
    renderConversations();
    try {
      const reply = await desktop.askConversation({ project: name, repoPath, messages: [...messages, question], provider, model,
        ...(draft.roleId ? { roleId: draft.roleId, roleVersion: draft.roleVersion } : {}) });
      if (!reply) return;
      const target = thread || { id: crypto.randomUUID(), title: question.content.slice(0, 45), messages: [], createdAt: Date.now() };
      target.messages.push(question, { role: 'assistant', content: reply, provider, model,
        ...(draft.roleId ? { roleId: draft.roleId, roleVersion: draft.roleVersion } : {}) });
      target.provider = provider;
      target.updatedAt = Date.now();
      if (!thread) {
        conversations.unshift(target);
        session.drafts.set(target.id, { ...draft, content: '' });
      }
      if (session.selected === threadId) session.selected = target.id;
      draft.content = '';
      if (await persistState() !== true) showToast('对话未保存，请检查项目存储。', 'amber');
    } catch (error) {
      showToast(error.message, 'rose');
    } finally {
      session.pending = false;
      renderConversations();
    }
  };

  const taskForm = root.querySelector('[data-task]');
  if (taskForm) {
    taskForm.oninput = () => { Object.assign(draft.task, Object.fromEntries(new FormData(taskForm))); };
    taskForm.onsubmit = async event => {
      event.preventDefault();
      if (locked() || repoPath !== activeRepo?.repoPath || !thread) return;
      const { title, prompt } = draft.task;
      if (!title.trim() || !prompt.trim()) return showToast('请填写标题和执行指令。', 'amber');
      const task = createLocalTask({ id: allocateTaskId(), conversationId: thread.id, title: title.trim(), prompt: prompt.trim(),
        provider: draft.task.provider, model: draft.task.model, retries: 0, dependsOn: '',
        ...(draft.task.roleId ? { roleId: draft.task.roleId } : {}) });
      state.tasks.push(task);
      delete draft.task;
      renderAll();
      if (await persistState()) showToast(`任务 ${task.id} 已入队，尚未执行。`);
    };
  }
  root.onclick = event => {
    const button = event.target.closest('button');
    if (!button || repoPath !== activeRepo?.repoPath) return;
    const { action, progress, session: sessionId } = button.dataset;
    if (sessionId) {
      session.selected = sessionId;
      renderConversations();
      return;
    }
    if (action === 'copy-message') {
      const message = messages[Number(button.dataset.messageIndex)];
      if (!message) return;
      if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return showToast('当前环境不支持复制。', 'amber');
      navigator.clipboard.writeText(message.content).then(() => showToast('回复已复制。')).catch(() => showToast('复制失败，请手动选择文本。', 'amber'));
      return;
    }
    if (progress) {
      const task = linkedTasks.find(item => item.id === progress);
      if (!task) return;
      if (triageStatuses.includes(task.status)) {
        Object.assign(state, { selectedTriageId: task.id, triageFilter: 'all', selectedDiffFileIdx: 0, showVerifyLog: false, showRetryBox: false });
        return switchTab('triage');
      }
      state.selectedMonitorRunId = task.id;
      return switchTab(task.status === 'queued' ? 'queue' : 'monitor');
    }
    if (action === 'requirements') return switchTab('requirements');
    if (action === 'home') return switchTab('home');
    if (action === 'ai-settings') return switchTab('ai-settings');
    if (action === 'queue') return switchTab('queue');
    if (action === 'new') session.selected = '';
    else if (action === 'cancel') delete draft.task;
    else if (!thread || locked()) return;
    else if (action === 'start') {
      const current = conversationExecutionPlan(threadId);
      if (!current || current.mixed || session.selected !== threadId || current.snapshot !== plan?.snapshot) {
        renderConversations();
        return showToast('队列或执行安排已变化，请重新核对；混排任务请去任务中心。', 'amber');
      }
      selectConversationTasks(state.tasks.filter(isExecutionCandidate).map(task => task.id));
      return document.getElementById('toggleShiftBtn').click();
    } else if (action === 'scope') {
      draft.content += `${draft.content ? '\n' : ''}范围：\n不做事项：\n验收标准：`;
      renderConversations();
      return root.querySelector('[data-chat]').elements.content.focus();
    } else if (action === 'task') draft.task ??= { title: thread.title, prompt: transcript(), ...getAiDefaults() };
    else if (action === 'requirement') {
      createRequirementDraft(transcript(), thread.id);
      return switchTab('requirements');
    } else return;
    renderConversations();
  };
}

document.addEventListener('nightshift:ai-settings-changed', () => {
  for (const session of renderConversations.sessions?.values() || []) {
    if (session.pending) continue;
    for (const draft of session.drafts.values()) Object.assign(draft, getAiDefaults());
  }
});
