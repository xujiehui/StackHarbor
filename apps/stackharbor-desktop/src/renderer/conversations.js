'use strict';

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

function getConversationReferences(project = getWorkbenchData()) {
  return [
    ...project.requirements.map(requirement => ({ type: 'requirement', id: requirement.id, title: requirement.title,
      status: requirement.versions?.at(-1)?.taskIds ? '已拆解' : requirement.versions?.at(-1)?.plan?.length ? '待确认' : '草稿',
      summary: [requirement.versions?.at(-1)?.original, ...(requirement.versions?.at(-1)?.acceptanceCriteria || [])].filter(Boolean).join('\n') })),
    ...state.tasks.map(task => ({ type: 'task', id: task.id, title: task.title,
      status: statusMeta[task.status]?.label || task.status, summary: [task.prompt, task.reason].filter(Boolean).join('\n') })),
  ];
}

function conversationViewKey(repoPath) {
  return `nightshift:conversation-view:v2:${repoPath}`;
}

function getConversationSession(repoPath, conversations) {
  const sessions = renderConversations.sessions ??= new Map();
  if (!sessions.has(repoPath)) {
    let saved = {};
    try {
      if (typeof localStorage !== 'undefined') saved = JSON.parse(localStorage.getItem(conversationViewKey(repoPath)) || '{}') || {};
    } catch { /* View-state damage must not replace the project's conversation records. */ }
    const drafts = new Map();
    for (const [identifier, value] of Object.entries(saved.drafts || {})) {
      if (value && typeof value.content === 'string' && value.content.length <= 100000 && ['codex', 'claude'].includes(value.provider)) {
        const references = Array.isArray(value.references) ? value.references.filter(reference => reference &&
          ['task', 'requirement'].includes(reference.type) && typeof reference.id === 'string' && typeof reference.title === 'string') : [];
        const models = Object.fromEntries(['codex', 'claude'].filter(provider => typeof value.models?.[provider] === 'string' && value.models[provider].length <= 100)
          .map(provider => [provider, value.models[provider]]));
        drafts.set(identifier, { content: value.content, provider: value.provider, model: typeof value.model === 'string' ? value.model : '',
          models, references, roleId: typeof value.roleId === 'string' ? value.roleId : '', roleVersion: value.roleVersion,
          explicitConfiguration: value.explicitConfiguration === true });
      }
    }
    const selected = saved.selected === '' || conversations.some(thread => thread.id === saved.selected) ? saved.selected
      : conversations.find(thread => !thread.archived)?.id || '';
    sessions.set(repoPath, { selected, drafts, search: '', archived: Boolean(conversations.find(thread => thread.id === selected)?.archived),
      scrollPositions: new Map(), contextOpen: false, railHidden: false, railOpen: false });
  }
  return sessions.get(repoPath);
}

function saveConversationView(repoPath, session) {
  if (typeof localStorage === 'undefined' || repoPath === 'preview') return;
  try {
    const drafts = Object.fromEntries([...session.drafts].map(([identifier, draft]) => [identifier,
      { content: draft.content, provider: draft.provider, model: draft.model, models: draft.models,
        roleId: draft.roleId, roleVersion: draft.roleVersion, explicitConfiguration: draft.explicitConfiguration,
        references: draft.references.map(({ type, id, title }) => ({ type, id, title })) }]));
    localStorage.setItem(conversationViewKey(repoPath), JSON.stringify({ selected: session.selected, drafts }));
  } catch {
    if (!session.viewSaveWarning) showToast('对话视图草稿暂时无法保存，当前输入仍保留。', 'amber');
    session.viewSaveWarning = true;
  }
}

function getConversationTurnTranscript(thread, messageIndex) {
  const messages = thread.messages || [];
  const selected = Number.isInteger(messageIndex) ? messages.slice(Math.max(0, messageIndex - 1), messageIndex + 1) : messages;
  return selected.map(message => `${message.role === 'user' ? '我' : message.provider === 'claude' ? 'Claude' : 'Codex'}：${message.content}`).join('\n\n');
}

function renderConversations() {
  const root = document.getElementById('conversationsContent');
  if (!root) return;
  const available = Boolean(activeRepo && desktop?.askConversation);
  const repoPath = activeRepo?.repoPath || 'preview';
  const project = activeRepo || { name: '未选择本地项目' };
  const data = available ? getWorkbenchData() : { conversations: [], requirements: [] };
  const { conversations, requirements } = data;
  const session = getConversationSession(repoPath, conversations);
  const thread = conversations.find(item => item.id === session.selected);
  const threadId = thread?.id || '';
  if (!session.drafts.has(threadId)) session.drafts.set(threadId, { content: '', ...getAiDefaults(), references: [], models: {} });
  const draft = session.drafts.get(threadId);
  draft.references ??= [];
  draft.models ??= {};
  const messages = thread?.messages || [];
  const discussionRoles = typeof aiTeam !== 'undefined' ? aiTeam.getRoles().filter(role => role.kind !== 'execute') : [];
  const executionRoles = typeof aiTeam !== 'undefined' ? aiTeam.getRoles('execute') : [];
  const locked = () => !available || session.pending || session.savingThread || switchingRepo || startingShift || backgroundActive || state.shiftActive || loadFailed || lastSaveFailed;
  const currentProject = () => available && repoPath === activeRepo?.repoPath && data === getWorkbenchData();
  const currentThread = () => currentProject() && session.selected === threadId && (!thread || conversations.includes(thread));
  const linkedRequirements = requirements.filter(item => thread && item.conversationId === thread.id);
  const linkedTasks = state.tasks.filter(task => thread && (task.conversationId === thread.id ||
    linkedRequirements.some(item => item.id === task.requirementId)));
  const referenceCandidates = available ? getConversationReferences(data) : [];
  const referenceKeys = new Set([...linkedRequirements.map(item => `requirement:${item.id}`), ...linkedTasks.map(item => `task:${item.id}`),
    ...draft.references.map(item => `${item.type}:${item.id}`), ...messages.flatMap(message => (message.references || []).map(item => `${item.type}:${item.id}`))]);
  const references = referenceCandidates.filter(item => referenceKeys.has(`${item.type}:${item.id}`));
  const plan = available ? conversationExecutionPlan(threadId) : null;
  const getThreadStatus = item => {
    const pendingDraft = session.drafts.get(item.id);
    if (pendingDraft?.content?.trim() || pendingDraft?.references?.length) return '<span class="yellow">草稿</span>';
    const unconfirmed = requirements.some(requirement => requirement.conversationId === item.id && requirement.versions?.at(-1)?.plan?.length && !requirement.versions.at(-1).taskIds);
    if (unconfirmed) return '<span class="yellow"><i class="dot"></i>待确认</span>';
    const activeTask = state.tasks.find(task => task.conversationId === item.id && ['running', 'verifying', 'ready_for_review', 'needs_human'].includes(task.status));
    return activeTask ? `<span class="${activeTask.status === 'needs_human' ? 'red' : 'green'}"><i class="dot"></i>${escapeHtml(statusMeta[activeTask.status]?.label || activeTask.status)}</span>` : '';
  };
  root.innerHTML = renderConversationWorkspace({ session, draft, thread, conversations, messages, references, linkedRequirements,
    linkedTasks, discussionRoles, executionRoles, project, locked: locked(), available, plan, getThreadStatus });

  const redraw = () => renderConversations();
  const icons = () => { if (typeof window !== 'undefined') window.lucide?.createIcons({ attrs: { 'aria-hidden': 'true' } }); };
  const chat = root.querySelector('[data-chat]');
  const contentField = chat?.elements?.content;
  const history = root.querySelector('[data-history]');
  const updateThreadList = () => {
    const list = root.querySelector('[data-thread-list]');
    if (list) list.innerHTML = renderConversationThreadList(conversations, session, getThreadStatus);
    icons();
  };
  function updateComposer() {
    if (contentField?.style) {
      contentField.style.height = 'auto';
      contentField.style.height = `${Math.min(contentField.scrollHeight, Math.max(86, window.innerHeight * .2))}px`;
    }
    const send = chat?.querySelector?.('[type=submit]');
    if (send) send.disabled = locked() || !draft.content.trim() && !draft.references.length;
  }
  function focusComposer() {
    const field = root.querySelector('[data-chat]')?.elements?.content;
    field?.focus?.({ preventScroll: true });
    field?.setSelectionRange?.(field.value.length, field.value.length);
  }
  if (history) {
    const position = session.scrollPositions.get(threadId);
    history.scrollTop = position == null || position === -1 ? history.scrollHeight : position;
    history.onscroll = () => {
      const distance = history.scrollHeight - history.clientHeight - history.scrollTop;
      session.scrollPositions.set(threadId, distance < 14 ? -1 : history.scrollTop);
      const latest = root.querySelector('[data-action=latest]');
      if (latest) latest.hidden = distance < 110 || messages.length < 3;
    };
    history.onscroll();
  }
  updateComposer();
  icons();

  function selectThread(identifier) {
    session.selected = identifier;
    session.archived = Boolean(conversations.find(item => item.id === identifier)?.archived);
    session.railOpen = false;
    session.search = '';
    saveConversationView(repoPath, session);
    redraw();
  }
  const search = root.querySelector('[data-conversation-search]');
  if (search) search.oninput = () => { session.search = search.value; updateThreadList(); };

  let menuMode = '';
  let referenceMatches = [];
  let highlightedReference = 0;
  let mentionRange = null;
  const menu = root.querySelector('[data-chat-menu]');
  function closeMenu() {
    menuMode = '';
    mentionRange = null;
    if (menu) { menu.hidden = true; menu.innerHTML = ''; }
  }
  function openMenu(mode, html) {
    if (menuMode === mode && mode !== 'mention') return closeMenu();
    menuMode = mode;
    if (menu) { menu.hidden = false; menu.dataset.menu = mode; menu.innerHTML = html; }
    icons();
  }
  function filterReferences(keyword) {
    const query = keyword.trim().toLocaleLowerCase();
    referenceMatches = referenceCandidates.filter(item => !draft.references.some(reference => reference.id === item.id && reference.type === item.type) &&
      `${item.id} ${item.title}`.toLocaleLowerCase().includes(query));
    if (highlightedReference >= referenceMatches.length) highlightedReference = 0;
    const list = root.querySelector('[data-reference-list]');
    if (list) list.innerHTML = referenceMatches.map((item, index) => `<button type="button" class="menuOption ${highlightedReference === index ? 'hot' : ''}" data-action="add-reference" data-reference-type="${item.type}" data-reference-id="${escapeHtml(item.id)}">${conversationIcon(item.type === 'task' ? 'list-todo' : 'file-text')}<span class="mut">${escapeHtml(item.id)}</span><span class="grow clip">${escapeHtml(item.title)}</span></button>`).join('') || '<p class="s13 mut pad">没有可引用的匹配项</p>';
    list?.querySelector?.('.hot')?.scrollIntoView?.({ block: 'nearest' });
    icons();
  }
  function openReferences(mention = false, query = '') {
    highlightedReference = 0;
    openMenu(mention ? 'mention' : 'refs', `${mention ? '<div class="menuTitle">引用项目内容</div>' : `<label class="refFind">${conversationIcon('search')}<input type="search" data-reference-query aria-label="搜索引用" placeholder="搜索任务和需求…"></label>`}<div data-reference-list></div>`);
    filterReferences(query);
    const queryField = root.querySelector('[data-reference-query]');
    if (!mention && queryField) { queryField.oninput = () => filterReferences(queryField.value); queryField.focus?.(); }
  }
  function addReference(item) {
    if (!item || locked() || !currentThread()) return;
    if (!draft.references.some(reference => reference.id === item.id && reference.type === item.type)) draft.references.push(item);
    if (mentionRange && contentField) {
      contentField.setRangeText?.('', mentionRange.start, mentionRange.end, 'end');
      draft.content = contentField.value;
    }
    saveConversationView(repoPath, session);
    redraw();
    focusComposer();
  }
  chat.oninput = () => {
    if (!currentThread()) return;
    if (chat.elements?.content) draft.content = chat.elements.content.value;
    const provider = chat.elements?.provider?.value;
    const roleId = chat.elements?.roleId?.value;
    if (roleId !== undefined && (draft.roleId || '') !== roleId) {
      draft.roleId = roleId;
      const role = discussionRoles.find(item => item.id === roleId);
      if (role) Object.assign(draft, { provider: role.provider, model: role.model, roleVersion: role.version });
      draft.explicitConfiguration = true;
      saveConversationView(repoPath, session);
      return redraw();
    }
    if (provider && draft.provider !== provider) {
      draft.models[draft.provider] = draft.model;
      Object.assign(draft, getAiDefaults(provider), { model: draft.models[provider] ?? getAiDefaults(provider).model, explicitConfiguration: true });
      saveConversationView(repoPath, session);
      return redraw();
    }
    saveConversationView(repoPath, session);
    updateComposer();
    updateThreadList();
  };
  if (contentField?.addEventListener) {
    contentField.addEventListener('input', event => {
      draft.content = contentField.value;
      if (event.isComposing) return;
      const prefix = contentField.value.slice(0, contentField.selectionStart);
      const match = prefix.match(/(?:^|[^a-zA-Z0-9_])@([^@\s]{0,25})$/);
      if (match && !locked()) {
        mentionRange = { start: contentField.selectionStart - match[1].length - 1, end: contentField.selectionStart };
        openReferences(true, match[1]);
      } else if (menuMode === 'mention') closeMenu();
    });
  }
  root.onkeydown = event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      if (menuMode) closeMenu();
      else if (session.railOpen) { session.railOpen = false; redraw(); }
      else if (session.contextOpen) { session.contextOpen = false; redraw(); }
      return;
    }
    if (['refs', 'mention'].includes(menuMode) && ['ArrowUp', 'ArrowDown', 'Enter'].includes(event.key) && !event.shiftKey) {
      event.preventDefault();
      if (event.key === 'Enter') addReference(referenceMatches[highlightedReference]);
      else { highlightedReference = (highlightedReference + (event.key === 'ArrowDown' ? 1 : -1) + referenceMatches.length) % (referenceMatches.length || 1); filterReferences(menuMode === 'refs' ? root.querySelector('[data-reference-query]')?.value || '' : contentField.value.slice((mentionRange?.start || 0) + 1, contentField.selectionStart)); }
      return;
    }
    if (event.target === search && event.key === 'Enter') { event.preventDefault(); root.querySelector('[data-thread-list] [data-session]')?.click(); }
    if (event.target === contentField && event.key === 'Enter' && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      chat.requestSubmit?.();
    }
  };

  async function requestReply(regenerateIndex = null) {
    if (locked() || !currentThread()) return;
    const regeneration = Number.isInteger(regenerateIndex);
    if (regeneration && (!thread || messages[regenerateIndex]?.role !== 'assistant' || regenerateIndex < 1)) return;
    const currentReferences = getConversationReferences(data);
    const snapshots = draft.references.map(reference => currentReferences.find(item => item.type === reference.type && item.id === reference.id));
    if (!regeneration && snapshots.some(item => !item)) return showToast('引用内容已变化，请移除失效引用后重新选择。', 'amber');
    if (!regeneration && !draft.content.trim() && !snapshots.length) return;
    const text = draft.content.trim() || '请帮我梳理这些项目内容。';
    const referenceText = snapshots.filter(Boolean).map(item => `${item.id} · ${item.title} · ${item.status}\n${item.summary}`).join('\n\n');
    const question = { role: 'user', content: `${text}${referenceText ? `\n\n引用项目内容：\n${referenceText}` : ''}`,
      createdAt: Date.now(), ...(snapshots.length ? { displayContent: text, references: snapshots.map(item => ({ ...item })) } : {}) };
    const requestMessages = regeneration ? messages.slice(0, regenerateIndex) : [...messages, question];
    const provider = draft.provider;
    const model = draft.model;
    const selectedRole = discussionRoles.find(role => role.id === draft.roleId);
    if (draft.roleId && !selectedRole) return showToast('讨论角色的项目授权已变化，请重新选择角色。', 'amber');
    const roleConfiguration = selectedRole ? { roleId: selectedRole.id, roleVersion: selectedRole.version, roleName: selectedRole.name } : {};
    session.pending = true;
    closeMenu();
    redraw();
    try {
      const reply = await desktop.askConversation({ project: project.name, repoPath, messages: requestMessages, provider, model,
        ...(selectedRole ? { roleId: selectedRole.id, roleVersion: selectedRole.version } : {}) });
      if (!reply) return;
      if (!currentProject() || thread && !conversations.includes(thread)) return showToast('项目或原会话已变化，未将本轮回复写入其他项目。', 'amber');
      const target = !regeneration && thread ? thread : { id: crypto.randomUUID(),
        title: regeneration ? `${thread.title} · 重新生成` : text.slice(0, 45), messages: regeneration ? structuredClone(requestMessages) : [], createdAt: Date.now() };
      // Regeneration branches the transcript instead of changing evidence used by later turns.
      target.messages ??= [];
      if (!regeneration) target.messages.push(question);
      target.messages.push({ role: 'assistant', content: reply, provider, model, createdAt: Date.now(), ...roleConfiguration });
      Object.assign(target, { provider, updatedAt: Date.now(), archived: false });
      if (!conversations.includes(target)) conversations.unshift(target);
      if (!regeneration) draft.content = '';
      if (!regeneration) draft.references = [];
      if (target !== thread) session.drafts.set(target.id, { ...draft, references: [], content: '', models: { ...draft.models } });
      if (session.selected === threadId) session.selected = target.id;
      session.archived = false;
      session.scrollPositions.set(target.id, -1);
      saveConversationView(repoPath, session);
      if (await persistState() !== true) showToast('对话未保存，请检查项目存储。', 'amber');
      else if (regeneration) showToast('已生成新会话分支，原回复与关联交付保持不变。');
    } catch (error) { showToast(error.message, 'rose'); }
    finally { session.pending = false; redraw(); }
  }
  chat.onsubmit = event => { event.preventDefault(); return requestReply(); };

  async function saveThreadMetadata(target, values) {
    if (locked() || !currentProject() || !conversations.includes(target)) return;
    const previous = Object.fromEntries(Object.keys(values).map(key => [key, target[key]]));
    session.savingThread = true;
    Object.assign(target, values);
    try {
      if (await persistState() !== true) throw new Error('会话变更未保存，请检查本地存储。');
    } catch (error) {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete target[key]; else target[key] = value;
      }
      showToast(error.message, 'amber');
    }
    session.savingThread = false;
    if (session.selected === target.id) session.archived = Boolean(target.archived);
    redraw();
  }
  function renameThread(target) {
    if (!target || locked()) return;
    const { dialog, content } = createHarborDialog('重命名对话');
    content.innerHTML = `<form><label class="harbor-field">会话标题<input name="title" value="${escapeHtml(target.title)}" maxlength="80" required></label><div class="harbor-dialog-actions mt-4"><button class="primary-button">保存</button></div></form>`;
    const form = content.querySelector('form');
    form.onsubmit = async event => { event.preventDefault(); const title = form.elements.title.value.trim(); if (title) { dialog.close(); await saveThreadMetadata(target, { title }); } };
    form.elements.title.select();
  }
  function exportThread(target) {
    const markdown = `# ${target.title}\n\n${project.name}\n\n${getConversationTurnTranscript(target)}`;
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }));
    link.download = `StackHarbor-Chat-${target.id.replace(/[^a-zA-Z0-9_-]/g, '')}.md`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }
  function manageThread(target) {
    if (!target) return;
    const { dialog, content } = createHarborDialog('管理会话');
    content.innerHTML = `<p>${escapeHtml(target.title)}</p><div class="flex flex-col gap-2"><button class="secondary-button" data-manage="rename">重命名</button><button class="secondary-button" data-manage="pin">${target.pinned ? '取消置顶' : '置顶会话'}</button><button class="secondary-button" data-manage="export">导出 Markdown</button><button class="secondary-button" data-manage="archive">${target.archived ? '恢复到会话列表' : '归档会话'}</button></div>`;
    content.onclick = event => {
      const operation = event.target.closest('[data-manage]')?.dataset.manage;
      if (!operation) return;
      dialog.close();
      if (operation === 'export') exportThread(target);
      else if (operation === 'rename') renameThread(target);
      else saveThreadMetadata(target, operation === 'pin' ? { pinned: !target.pinned } : { archived: !target.archived });
    };
  }
  function updateConfiguration(provider, roleId) {
    if (locked()) return;
    draft.models[draft.provider] = draft.model;
    if (provider) {
      Object.assign(draft, getAiDefaults(provider), { model: draft.models[provider] ?? getAiDefaults(provider).model });
      if (discussionRoles.find(role => role.id === draft.roleId)?.provider !== provider) { delete draft.roleId; delete draft.roleVersion; }
    }
    if (roleId !== undefined) {
      draft.roleId = roleId;
      const role = discussionRoles.find(item => item.id === roleId);
      if (role) Object.assign(draft, { provider: role.provider, model: role.model, roleVersion: role.version });
      else delete draft.roleVersion;
    }
    draft.explicitConfiguration = true;
    saveConversationView(repoPath, session);
    redraw();
    focusComposer();
  }
  function openReference(type, identifier) {
    if (!currentProject()) return;
    if (type === 'requirement') {
      const requirement = requirements.find(item => item.id === identifier);
      if (!requirement) return showToast('原需求已不存在。', 'amber');
      switchTab('requirements');
      const article = document.querySelector(`#requirementsContent [data-requirement-id="${CSS.escape(identifier)}"]`);
      article?.querySelector('button')?.click();
    } else {
      const task = state.tasks.find(item => item.id === identifier);
      if (!task) return showToast('原任务已不存在。', 'amber');
      if (typeof openHarborTask === 'function') return openHarborTask(task);
      state.selectedTriageId = state.selectedMonitorRunId = task.id;
      switchTab(triageStatuses.includes(task.status) ? 'triage' : task.status === 'queued' ? 'queue' : 'monitor');
    }
  }
  const taskForm = root.querySelector('[data-task]');
  if (taskForm && draft.task) {
    taskForm.oninput = () => { Object.assign(draft.task, Object.fromEntries(new FormData(taskForm))); };
    taskForm.onsubmit = async event => {
      event.preventDefault();
      if (locked() || !currentThread() || !thread) return;
      try {
        const { title, prompt } = draft.task;
        if (!title.trim() || !prompt.trim()) return showToast('请填写标题和执行指令。', 'amber');
        const task = createLocalTask({ id: allocateTaskId(), conversationId: thread.id, title: title.trim(), prompt: prompt.trim(),
          provider: draft.task.provider, model: draft.task.model, retries: 0, dependsOn: '', ...(draft.task.roleId ? { roleId: draft.task.roleId } : {}) });
        if (Number.isInteger(draft.task.messageIndex)) task.conversationMessageIndex = draft.task.messageIndex;
        state.tasks.push(task);
        delete draft.task;
        renderAll();
        if (await persistState()) showToast(`任务 ${task.id} 已入队，尚未执行。`);
      } catch (error) { showToast(error.message, 'amber'); }
    };
  }
  root.onclick = async event => {
    const button = event.target.closest('button');
    if (!button || button.disabled) return;
    const { action, progress, session: identifier, threadId: managedId, referenceType, referenceId, prompt: quickPrompt } = button.dataset;
    if (action === 'pick-project') return document.querySelector('[data-shell-action=projects]')?.click();
    if (action === 'latest') { session.scrollPositions.set(threadId, -1); history.scrollTop = history.scrollHeight; return; }
    if (action === 'rail' || action === 'rail-close') {
      if (typeof window !== 'undefined' && window.innerWidth <= 1040) session.railOpen = action !== 'rail-close' && !session.railOpen;
      else if (session.contextOpen && window.innerWidth <= 1350) { session.contextOpen = false; session.railHidden = false; }
      else session.railHidden = !session.railHidden;
      return redraw();
    }
    if (action === 'context' || action === 'context-close') { session.contextOpen = action !== 'context-close' && !session.contextOpen; session.railOpen = false; return redraw(); }
    if (action === 'archive-list') { session.archived = !session.archived; session.search = ''; return redraw(); }
    if (!currentProject()) return;
    if (identifier !== undefined) return selectThread(identifier);
    if (action === 'manage-thread') return manageThread(conversations.find(item => item.id === (managedId || threadId)));
    if (action === 'rename-thread') return renameThread(thread);
    if (progress) return openReference('task', progress);
    if (action === 'open-reference') return openReference(referenceType, referenceId);
    if (action === 'queue') return switchTab('queue');
    if (action === 'ai-settings') return switchTab('ai-settings');
    if (action === 'copy-message') {
      const message = messages[Number(button.dataset.messageIndex)];
      if (!message) return;
      try {
        if (desktop?.copyText) await desktop.copyText(message.content);
        else if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) await navigator.clipboard.writeText(message.content);
        else throw new Error('不支持复制');
        showToast('已复制到剪贴板。');
      } catch { showToast('复制失败，请手动选择文本。', 'amber'); }
      return;
    }
    if (locked() || !currentThread()) return;
    if (action === 'new') { selectThread(''); focusComposer(); return; }
    if (action === 'cancel') { delete draft.task; return redraw(); }
    if (action === 'references') return openReferences();
    if (action === 'add-reference') return addReference(referenceCandidates.find(item => item.type === referenceType && item.id === referenceId));
    if (action === 'remove-reference') { draft.references = draft.references.filter(item => item.id !== referenceId || item.type !== referenceType); saveConversationView(repoPath, session); redraw(); focusComposer(); return; }
    if (action === 'models') return openMenu('models', `<div class="menuTitle">选择执行工具</div>${['codex', 'claude'].map(provider => `<button type="button" class="menuOption" data-action="set-provider" data-provider="${provider}">${conversationProviderIcon(provider)}<div class="grow"><b>${provider === 'codex' ? 'Codex' : 'Claude Code'}</b><small>${escapeHtml((draft.models[provider] ?? getAiDefaults(provider).model) || 'CLI 默认')}</small></div>${draft.provider === provider ? conversationIcon('check', 'ac') : ''}</button>`).join('')}<div class="menuLine"></div><button type="button" class="menuOption" data-action="custom-model">${conversationIcon('sliders-horizontal')}自定义模型 ID</button>`);
    if (action === 'set-provider') return updateConfiguration(button.dataset.provider);
    if (action === 'roles') return openMenu('roles', `<div class="menuTitle">讨论角色 · 只读</div><button type="button" class="menuOption" data-action="set-role" data-role-id="">${conversationIcon('bot')}默认角色</button>${discussionRoles.map(role => `<button type="button" class="menuOption" data-action="set-role" data-role-id="${escapeHtml(role.id)}">${conversationIcon('user-round')}<span class="grow clip">${escapeHtml(role.name)}</span>${draft.roleId === role.id ? conversationIcon('check', 'ac') : ''}</button>`).join('')}<div class="menuLine"></div><button type="button" class="menuOption" data-action="project-access">${conversationIcon('shield-check')}配置项目授权</button>`);
    if (action === 'set-role') return updateConfiguration(null, button.dataset.roleId);
    if (action === 'project-access') { closeMenu(); return aiTeam.showProjectAccess(); }
    if (action === 'custom-model') {
      closeMenu();
      const { dialog, content } = createHarborDialog('本次对话的模型');
      content.innerHTML = `<form><label class="harbor-field">模型 ID<input name="model" value="${escapeHtml(draft.model)}" maxlength="100" placeholder="留空沿用 CLI 默认"></label><p class="harbor-muted">只影响当前会话后续消息，不改写全局或历史配置。</p><div class="harbor-dialog-actions mt-4"><button class="primary-button">保存</button></div></form>`;
      const form = content.querySelector('form');
      form.onsubmit = submitEvent => { submitEvent.preventDefault(); if (locked() || !currentThread()) return; draft.model = form.elements.model.value.trim(); draft.models[draft.provider] = draft.model; draft.explicitConfiguration = true; saveConversationView(repoPath, session); dialog.close(); redraw(); focusComposer(); };
      return form.elements.model.focus();
    }
    if (quickPrompt !== undefined) {
      draft.content = ['当前队列中有哪些任务正在执行？', '项目中哪些任务需要等待前置任务完成？', '请帮我整理当前项目的验收清单。'][Number(quickPrompt)];
    } else if (action === 'scope') draft.content += `${draft.content ? '\n' : ''}范围：\n不做事项：\n验收标准：`;
    else if (action === 'reuse-message') {
      const message = messages[Number(button.dataset.messageIndex)];
      if (!message) return;
      draft.content += `${draft.content ? '\n' : ''}${message.displayContent ?? message.content}`;
      draft.references = [...(message.references || [])];
    } else if (action === 'regenerate') return requestReply(Number(button.dataset.messageIndex));
    else if (action === 'start') {
      const current = conversationExecutionPlan(threadId);
      if (!current || current.mixed || session.selected !== threadId || current.snapshot !== plan?.snapshot) { redraw(); return showToast('队列或执行安排已变化，请重新核对；混排任务请去任务中心。', 'amber'); }
      selectConversationTasks(state.tasks.filter(isExecutionCandidate).map(task => task.id));
      return document.getElementById('toggleShiftBtn').click();
    } else if (action === 'task' || action === 'requirement') {
      if (!thread) return;
      const messageIndex = button.dataset.messageIndex === undefined ? undefined : Number(button.dataset.messageIndex);
      if (messageIndex !== undefined && messages[messageIndex]?.role !== 'assistant') return;
      if (messageIndex !== undefined) {
        const existing = (action === 'task' ? linkedTasks.filter(task => !task.requirementId) : linkedRequirements)
          .find(item => item.conversationMessageIndex === messageIndex);
        if (existing) return openReference(action === 'task' ? 'task' : 'requirement', existing.id);
      }
      const transcript = getConversationTurnTranscript(thread, messageIndex);
      if (action === 'task') draft.task = { title: messageIndex === undefined ? thread.title : (messages[messageIndex - 1]?.displayContent || messages[messageIndex - 1]?.content || thread.title).slice(0, 80),
        prompt: transcript, ...getAiDefaults(), messageIndex };
      else {
        createRequirementDraft(transcript, thread.id, Number.isInteger(messageIndex) ? { conversationMessageIndex: messageIndex } : {});
        return switchTab('requirements');
      }
    } else return;
    saveConversationView(repoPath, session);
    redraw();
    if (!draft.task) focusComposer();
  };
  root.onpointerdown = event => {
    if (menuMode && !event.target.closest('[data-chat-menu], [data-action=references], [data-action=models], [data-action=roles]')) closeMenu();
  };
}

document.addEventListener('nightshift:ai-settings-changed', () => {
  for (const session of renderConversations.sessions?.values() || []) {
    if (session.pending) continue;
    for (const draft of session.drafts.values()) if (!draft.explicitConfiguration) Object.assign(draft, getAiDefaults());
  }
});
