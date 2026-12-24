'use strict';

function getWorkbenchData() {
  // Legacy queues remain readable without rewriting their tasks or creating requirements.
  return state.workbench ??= { version: 1, requirements: [], conversations: [] };
}

function switchTab(tab) {
  document.querySelector(`[data-tab="${CSS.escape(tab)}"]`)?.click();
}

function collectWorkbenchEntries({ repo, queue }) {
  const entries = [];
  for (const requirement of queue.workbench?.requirements || []) {
    const version = requirement.versions.at(-1);
    if (!version?.plan.length || version.taskIds) continue;
    entries.push({ repo, requirement, version, group: '待我确认', destination: 'requirements',
      title: `${requirement.title} · v${version.version}`, reason: `${version.plan.length} 项计划尚未确认入队`, next: '核对验收标准并确认计划' });
  }
  const routes = {
    needs_human: ['执行受阻', 'triage', '检查失败现场并决定是否重试'],
    budget_halted: ['执行受阻', 'triage', '检查历史中断现场并确认是否重试'],
    ready_for_review: ['待验收', 'triage', '核对差异与检查结果并验收'],
    running: ['正在执行', 'monitor', '查看实时日志'],
    verifying: ['正在执行', 'monitor', '查看验证日志'],
    cooling_down: ['正在执行', 'monitor', '查看限流退避进度'],
    queued: ['待执行', 'queue', '核对任务与执行安排'],
    approved: ['已结束', 'triage', '查看验收结论与交付选项'],
    merged: ['已结束', 'triage', '查看合入结果'],
    published: ['已结束', 'triage', '查看发布结果'],
    discarded: ['已结束', 'triage', '查看丢弃记录'],
  };
  for (const task of queue.tasks) {
    if (!Object.hasOwn(routes, task.status)) continue;
    const [group, destination, next] = routes[task.status];
    const reason = [statusMeta[task.status]?.label || task.status, task.reason || task.blockedReason || task.failureReason,
      task.runs?.length && `运行 ${task.runs.length} 次`].filter(Boolean).join(' · ');
    entries.push({ repo, task, group, destination, next, reason, title: `${task.id}　${task.title}` });
  }
  return entries;
}

function showWorkbenchSnapshot(entry, error) {
  const { repo, title, reason, next, version, task } = entry;
  const dialog = document.createElement('dialog');
  dialog.className = 'app-modal m-auto max-w-2xl rounded-xl bg-obsidian-900 p-5 text-sm text-slate-200 space-y-3';
  const content = document.createElement('p');
  content.className = 'whitespace-pre-wrap break-words';
  const details = version ? [version.original, ...version.acceptanceCriteria, ...version.plan.map(row => row.title)]
    : [task.prompt, task.commitSha, task.conclusion, task.logs?.at(-1)?.msg];
  content.textContent = [`只读快照 · ${repo.name} · ${title}`, error.message, reason, ...details, `切换项目后：${next}`].filter(Boolean).join('\n');
  const close = document.createElement('button');
  close.className = 'secondary-button';
  close.textContent = '关闭';
  close.onclick = () => dialog.close();
  dialog.onclose = () => dialog.remove();
  dialog.append(content, close);
  document.body.append(dialog);
  dialog.showModal();
}

async function openWorkbenchEntry(entry, isDemo) {
  const { repo, requirement, version, task, destination } = entry;
  if (demoMode !== isDemo) return;
  try {
    if (!isDemo && repo.repoPath !== activeRepo?.repoPath) await switchProject(repo.repoPath);
    if (demoMode !== isDemo || switchingRepo || repo.repoPath !== activeRepo?.repoPath) throw new Error('项目尚未切换完成。');
    if (requirement) {
      const current = state.workbench?.requirements.find(item => item.id === requirement.id)?.versions.at(-1);
      if (!current || current.version !== version.version || (!entry.projectOverview && current.taskIds)) throw new Error('需求计划已变化，请刷新工作台。');
    } else if (!state.tasks.includes(task)) throw new Error('任务记录已变化，请刷新工作台。');
    if (destination === 'triage') Object.assign(state, { selectedTriageId: task.id, triageFilter: 'all', selectedDiffFileIdx: 0, showVerifyLog: false, showRetryBox: false, pendingDiscardId: null });
    if (destination === 'monitor') Object.assign(state, { selectedMonitorRunId: task.id, logFilter: 'all' });
    if (destination === 'queue') expandedPrompts.add(task);
    switchTab(destination);
    if (destination === 'triage' && typeof showHarborDeliveryReview === 'function') showHarborDeliveryReview();
    if (requirement || destination === 'queue') {
      const selector = requirement ? `#requirementsContent [data-requirement-id="${CSS.escape(requirement.id)}"]`
        : `#queueListContainer [data-prompt-index="${state.tasks.indexOf(task)}"]`;
      const target = document.querySelector(selector);
      if (!target) throw new Error('未找到对应详情。');
      target.tabIndex = -1;
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: 'center' });
    }
  } catch (error) {
    if (demoMode === isDemo) showWorkbenchSnapshot(entry, error);
  }
}

function renderProjectOverview(root, append) {
  const repo = activeRepo || { name: '未选择仓库' };
  const isDemo = demoMode;
  const requirements = state.workbench?.requirements || [];
  const runs = state.tasks.flatMap(task => (task.runs || []).map((run, index) => ({ task, run, index })));
  const deliveries = state.tasks.filter(task => ['ready_for_review', 'approved', 'merged', 'published', 'discarded'].includes(task.status));
  const statusLabel = status => statusMeta[status]?.label || status || '状态未知';
  const taskTitle = task => `${task.id} · ${task.title}`;
  function section(label, count) {
    const panel = append(root, 'section', '', 'overview-record-panel');
    append(panel, 'h2', `${label} · ${count}`, 'overview-record-heading');
    if (!count) append(panel, 'p', `暂无${label}`, 'overview-record-empty');
    return panel;
  }
  function link(parent, title, reason, destination, target, next) {
    const row = append(parent, 'button', '', 'overview-record-entry');
    append(row, 'span', title, 'overview-record-title');
    append(row, 'span', reason, 'overview-record-meta');
    append(row, 'span', next, 'overview-record-next');
    row.onclick = () => openWorkbenchEntry({ repo, title, reason, destination, ...target, next, projectOverview: true }, isDemo);
  }
  const requirementPanel = section('需求', requirements.length);
  for (const requirement of requirements) {
    const version = requirement.versions.at(-1);
    if (!version) continue;
    const { status } = summarizeRequirement(requirement, version, state.tasks);
    link(requirementPanel, `${requirement.id} · ${requirement.title}`, `v${version.version} · ${status}`, 'requirements', { requirement, version }, '查看需求');
  }
  const taskPanel = section('任务', state.tasks.length);
  for (const task of state.tasks) {
    const reason = [statusLabel(task.status), task.reason || task.blockedReason || task.failureReason].filter(Boolean).join(' · ');
    link(taskPanel, taskTitle(task), reason, 'queue', { task }, '查看队列任务');
  }
  const runPanel = section('执行记录', runs.length);
  for (const { task, run, index } of runs.sort((left, right) => right.run.startedAt - left.run.startedAt)) {
    const details = append(runPanel, 'details', '', 'overview-run-record');
    const started = run.startedAt != null ? new Date(run.startedAt).toLocaleString() : '';
    const summary = [taskTitle(task), `第 ${index + 1} 次`, run.verifyOnly && '仅验证', statusLabel(run.status), started];
    append(details, 'summary', summary.filter(Boolean).join(' · '), 'cursor-pointer');
    const metadata = [run.runId || run.id, run.provider, run.model, run.finishedAt && `结束：${new Date(run.finishedAt).toLocaleString()}`, run.reason, run.commitSha];
    append(details, 'p', metadata.filter(Boolean).join(' · '), 'text-xs text-slate-400');
    const snapshot = run.projectContext;
    if (snapshot && !run.verifyOnly) {
      append(details, 'h3', `引用项目知识 · v${snapshot.version}`, 'font-medium');
      for (const [label, value] of [['技术栈', snapshot.techStack], ['项目背景', snapshot.background], ['业务约定', snapshot.conventions], ['技术决策', snapshot.decisions]]) {
        append(details, 'p', `${label}：${value || '未填写'}`, 'whitespace-pre-wrap break-words');
      }
    }
    link(details, taskTitle(task), statusLabel(task.status), 'monitor', { task }, '查看任务日志');
  }
  const deliveryPanel = section('交付结果', deliveries.length);
  for (const task of deliveries) {
    const result = [statusLabel(task.status), task.conclusion, task.commitSha, task.prUrl].filter(Boolean).join(' · ');
    link(deliveryPanel, taskTitle(task), result, 'triage', { task }, '查看交付详情');
  }
}

// View-only filters and resource samples never alter a repository's saved queue.
const harborOverviewSession = {
  scope: 'all', focus: 'all', projectTab: 'overview', projectPath: null,
  resources: null, sampledAt: 0, sampling: null, sampleFailed: false, resourceHistory: [],
};

function appendHarborElement(parent, tag, label = '', classes = '') {
  const element = document.createElement(tag);
  element.className = classes;
  element.textContent = label;
  parent.append(element);
  return element;
}

function appendHarborIcon(parent, name) {
  const paths = {
    chat: 'M21 11.5a8.5 8.5 0 0 1-8.5 8.5H3l2.5-5A8.5 8.5 0 1 1 21 11.5Z',
    fileplus: 'M14 2H5v20h14V7ZM14 2v6h5M8 14h8M12 10v8',
    plus: 'M12 5v14M5 12h14', down: 'm6 9 6 6 6-6', right: 'm9 5 7 7-7 7',
    clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 7v5l3 2',
    warn: 'M12 3 2 21h20ZM12 9v5m0 3v1',
    box: 'm3 7 9-5 9 5v10l-9 5-9-5Zm0 0 9 5 9-5M12 12v10',
    run: 'm8 4 13 8-13 8Z', inbox: 'M3 13l4-9h10l4 9v7H3Zm0 0h5l2 3h4l2-3h5',
    monitor: 'M3 4h18v13H3ZM12 17v4m-5 0h10',
    cpu: 'M5 5h14v14H5ZM9 9h6v6H9ZM9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3M19 9h3m-3 6h3',
    folder: 'M3 6h6l2 2h10v12H3Z', branch: 'M6 3v12a4 4 0 0 0 8 0V9m-8 0a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm8 0a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z',
    filter: 'M3 5h18M6 12h12M10 19h4', refresh: 'M20 10A8 8 0 1 0 20 15M20 4v6h-6',
    layers: 'm2 7 10-5 10 5-10 5ZM2 12l10 5 10-5M2 17l10 5 10-5',
    shield: 'M12 2C8 5 6 5 4 5v7q0 6 8 10 8-4 8-10V5q-4 0-8-3ZM9 12l2 2 4-5',
    history: 'M3 10a9 9 0 1 1 1 6M3 4v6h6m3-3v6l4 2',
  };
  const icon = appendHarborElement(parent, 'span', '', 'overview-icon');
  icon.setAttribute?.('aria-hidden', 'true');
  icon.innerHTML = `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[name] || paths.box}"/></svg>`;
  return icon;
}

function appendHarborAction(parent, label, icon, action, appearance = '') {
  const button = appendHarborElement(parent, 'button', label, `overview-button ${appearance}`);
  button.type = 'button';
  if (icon) appendHarborIcon(button, icon);
  button.onclick = action;
  return button;
}

function appendHarborProxyAction(parent, identifier, label, icon, appearance = '') {
  const original = document.getElementById(identifier);
  const button = appendHarborAction(parent, label || original?.textContent?.trim() || '', icon,
    () => original?.click(), appearance);
  button.disabled = !original || Boolean(original.disabled);
  return button;
}

function createHarborPanel(parent, label, icon, count) {
  const panel = appendHarborElement(parent, 'section', '', 'overview-panel');
  const header = appendHarborElement(panel, 'div', '', 'overview-panel-header');
  const heading = appendHarborElement(header, 'h2', '', 'overview-panel-title');
  if (icon) appendHarborIcon(heading, icon);
  appendHarborElement(heading, 'span', label);
  if (count !== undefined) appendHarborElement(heading, 'span', String(count), 'overview-count');
  const actions = appendHarborElement(header, 'div', '', 'overview-actions');
  const body = appendHarborElement(panel, 'div', '', 'overview-panel-body');
  return { panel, heading, actions, body };
}

function appendHarborEmpty(parent, title, description, action) {
  const empty = appendHarborElement(parent, 'div', '', 'overview-empty');
  appendHarborIcon(empty, 'inbox');
  appendHarborElement(empty, 'h3', title);
  appendHarborElement(empty, 'p', description);
  if (action) appendHarborAction(empty, action.label, action.icon, action.run, action.appearance);
  return empty;
}

function openHarborRepositoryPicker() {
  const select = document.getElementById('projectSelect');
  if (!select?.dispatchEvent) return;
  select.value = 'pick-local';
  // Reuse the existing picker event so all execution and storage guards still apply.
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

function getHarborProfiles() {
  if (demoMode) return [{ repo: activeRepo || { name: demoProject, repoPath: '' }, queue: state }];
  const profiles = Object.values(repositories).filter(profile => profile?.repo && profile.queue);
  const currentIndex = profiles.findIndex(profile => profile.repo.repoPath === activeRepo?.repoPath);
  if (activeRepo) {
    const current = { repo: activeRepo, queue: state };
    if (currentIndex < 0) profiles.push(current);
    else profiles[currentIndex] = current;
  }
  return profiles;
}

function renderHarborTitle(root, projectOnly, profiles) {
  const title = appendHarborElement(root, 'div', '', 'overview-title');
  const heading = appendHarborElement(title, 'div', '', 'overview-title-heading');
  appendHarborElement(heading, 'h1', projectOnly ? '项目空间' : '工作台');
  if (projectOnly) {
    const context = appendHarborElement(heading, 'span', '', 'overview-project-name');
    appendHarborIcon(context, 'folder');
    appendHarborElement(context, 'span', activeRepo?.name || activeRepo?.repoPath || (demoMode ? demoProject : '未选择仓库'));
  } else {
    appendHarborElement(heading, 'span', '', 'overview-title-divider');
    const scope = appendHarborElement(heading, 'label', '', 'overview-scope');
    const select = appendHarborElement(scope, 'select');
    select.setAttribute?.('aria-label', '筛选工作台项目');
    for (const [value, label] of [['all', '全部项目'], ...profiles.filter(profile => profile.repo.repoPath)
      .map(profile => [profile.repo.repoPath, profile.repo.name || profile.repo.repoPath])]) {
      const option = appendHarborElement(select, 'option', label);
      option.value = value;
      option.selected = value === harborOverviewSession.scope;
    }
    appendHarborIcon(scope, 'down');
    select.onchange = () => {
      harborOverviewSession.scope = select.value;
      renderWorkbenchOverview();
    };
  }
  const actions = appendHarborElement(title, 'div', '', 'overview-actions');
  if (projectOnly) {
    appendHarborProxyAction(actions, 'projectsButton', '管理项目', 'layers');
    const picker = appendHarborAction(actions, '选择本地仓库', 'folder', openHarborRepositoryPicker, 'overview-primary');
    picker.disabled = typeof desktop === 'undefined' || !desktop;
  } else {
    const disabled = !activeRepo && !demoMode;
    appendHarborAction(actions, 'AI 对话', 'chat', () => switchTab('conversations')).disabled = disabled;
    appendHarborAction(actions, '新建需求', 'fileplus', () => switchTab('requirements')).disabled = disabled;
    appendHarborAction(actions, '快速任务', 'plus', () => {
      switchTab('queue');
      document.getElementById('openNewTaskModalBtn')?.click();
    }, 'overview-primary').disabled = disabled;
  }
}

function renderHarborTaskOverview(root, profiles, entries) {
  const hero = appendHarborElement(root, 'section', '', 'overview-hero');
  const art = appendHarborElement(hero, 'div', '', 'overview-hero-art');
  art.setAttribute?.('aria-hidden', 'true');
  const overview = appendHarborElement(hero, 'div', '', 'overview-hero-content');
  const title = appendHarborElement(overview, 'div', '', 'overview-hero-title');
  appendHarborElement(title, 'h2', '任务概览');
  const tasks = profiles.flatMap(profile => profile.queue.tasks || []);
  appendHarborElement(title, 'span', `共 ${tasks.length} 项任务`, 'overview-muted');
  const stats = appendHarborElement(overview, 'div', '', 'overview-stats');
  for (const [group, icon, tone] of [['待我确认', 'clock', 'yellow'], ['执行受阻', 'warn', 'red'],
    ['待验收', 'box', 'green'], ['正在执行', 'run', 'blue']]) {
    const count = entries.filter(entry => entry.group === group).length;
    const button = appendHarborElement(stats, 'button', '', `overview-stat overview-tone-${tone}`);
    button.type = 'button';
    button.setAttribute?.('aria-pressed', String(harborOverviewSession.focus === group));
    const label = appendHarborElement(button, 'span', '', 'overview-stat-label');
    appendHarborIcon(label, icon);
    appendHarborElement(label, 'span', group);
    appendHarborElement(button, 'strong', String(count), 'overview-number');
    button.onclick = () => {
      if (group === '正在执行') return switchTab('monitor');
      harborOverviewSession.focus = harborOverviewSession.focus === group ? 'all' : group;
      renderWorkbenchOverview();
    };
  }
  const finished = entries.filter(entry => entry.task && entry.group === '已结束').length;
  const progressRow = appendHarborElement(overview, 'div', '', 'overview-hero-progress');
  const progress = appendHarborElement(progressRow, 'progress', '', 'overview-progress');
  progress.max = tasks.length || 1;
  progress.value = finished;
  progress.setAttribute?.('aria-label', '已结束任务占比（含已丢弃）');
  appendHarborElement(progressRow, 'span', `已结束 ${finished} / ${tasks.length}`);
  appendHarborElement(progressRow, 'strong', `${tasks.length ? Math.round(finished / tasks.length * 100) : 0}%`);
}

function appendHarborEntry(parent, entry, isDemo) {
  const tones = { '待我确认': 'yellow', '执行受阻': 'red', '待验收': 'green', '待执行': 'muted', '已结束': 'green' };
  const labels = { '待我确认': '待确认', '执行受阻': '受阻' };
  const icons = { '待我确认': 'clock', '执行受阻': 'warn', '待验收': 'box', '待执行': 'clock', '已结束': 'box' };
  const row = appendHarborElement(parent, 'button', '', 'overview-entry');
  row.type = 'button';
  row.title = `${entry.repo.name} · ${entry.title}\n${entry.reason}\n下一步：${entry.next}`;
  const badge = appendHarborElement(row, 'span', labels[entry.group] || entry.group, `overview-badge overview-tone-${tones[entry.group] || 'muted'}`);
  if (icons[entry.group]) appendHarborIcon(badge, icons[entry.group]);
  const content = appendHarborElement(row, 'span', '', 'overview-entry-content');
  appendHarborElement(content, 'span', entry.task?.title || entry.requirement?.title || entry.title, 'overview-entry-title');
  const metadata = appendHarborElement(content, 'span', '', 'overview-entry-meta');
  appendHarborIcon(metadata, 'folder');
  appendHarborElement(metadata, 'span', entry.repo.name || entry.repo.repoPath || '当前项目', 'overview-entry-project');
  appendHarborElement(metadata, 'span', '·');
  appendHarborElement(metadata, 'span', entry.reason, 'overview-entry-reason');
  appendHarborElement(row, 'span', entry.next, 'overview-entry-next');
  appendHarborIcon(row, 'right');
  row.onclick = () => openWorkbenchEntry(entry, isDemo);
  return row;
}

function renderHarborRunningEntry(parent, entry, isDemo) {
  const { task } = entry;
  const row = appendHarborElement(parent, 'button', '', 'overview-running-entry');
  row.type = 'button';
  const title = appendHarborElement(row, 'span', '', 'overview-running-title');
  const provider = appendHarborElement(title, 'span', '', 'overview-provider');
  provider.setAttribute?.('aria-label', task.provider === 'claude' ? 'Claude Code' : task.provider === 'codex' ? 'Codex' : 'AI');
  if (task.provider === 'claude') {
    provider.innerHTML = `<svg width="19" height="19" viewBox="0 0 24 24" aria-hidden="true">${Array.from({ length: 12 }, (_, index) => `<path transform="rotate(${index * 30} 12 12)" d="M11 12L10 1l2-.4L13 12Z" fill="#e98c5c"/>`).join('')}</svg>`;
  } else if (task.provider === 'codex') {
    provider.innerHTML = `<svg width="19" height="19" viewBox="0 0 24 24" aria-hidden="true">${Array.from({ length: 6 }, (_, index) => `<path transform="rotate(${index * 60} 12 12)" stroke="currentColor" fill="none" stroke-width="1.55" stroke-linejoin="round" d="M8.6 14V7.2l6.1-3.5a5.7 5.7 0 0 1 7.1 7.6"/>`).join('')}</svg>`;
  } else appendHarborIcon(provider, 'cpu');
  appendHarborElement(title, 'span', task.title, 'overview-entry-title');
  appendHarborElement(title, 'span', statusMeta[task.status]?.label || entry.group, 'overview-running-status');
  const progress = appendHarborElement(row, 'progress', '', 'overview-progress overview-indeterminate');
  progress.setAttribute?.('aria-label', '任务正在执行，尚无可量化进度');
  const metadata = appendHarborElement(row, 'span', '', 'overview-running-meta');
  appendHarborElement(metadata, 'span', `${entry.repo.name || '当前项目'} · ${task.checkpoint || entry.reason}`, 'overview-entry-reason');
  const startedAt = task.runs?.at(-1)?.startedAt;
  const elapsedSeconds = startedAt != null && Number.isFinite(Number(startedAt))
    ? Math.max(0, Math.floor((Date.now() - Number(startedAt)) / 1000)) : null;
  if (elapsedSeconds !== null) {
    const duration = appendHarborElement(metadata, 'span', '', 'overview-running-duration');
    appendHarborIcon(duration, 'clock');
    appendHarborElement(duration, 'span', `${Math.floor(elapsedSeconds / 60)}:${String(elapsedSeconds % 60).padStart(2, '0')}`);
  }
  row.onclick = () => openWorkbenchEntry(entry, isDemo);
}

async function sampleHarborHostResources(force = false) {
  if (harborOverviewSession.sampling) return harborOverviewSession.sampling;
  if (!force && Date.now() - harborOverviewSession.sampledAt < 15000) return;
  harborOverviewSession.sampling = Promise.resolve().then(async () => {
    try {
      const resources = await desktop.sampleResources();
      if (!resources || typeof resources !== 'object') throw new Error('资源采样不可用');
      harborOverviewSession.resources = resources;
      harborOverviewSession.sampleFailed = false;
      const memoryPercent = Number.isFinite(resources.freeMemory) && resources.totalMemory > 0
        ? Math.round((1 - resources.freeMemory / resources.totalMemory) * 100) : null;
      harborOverviewSession.resourceHistory.push({ cpu: resources.cpuPercent, memory: memoryPercent });
      harborOverviewSession.resourceHistory = harborOverviewSession.resourceHistory.slice(-32);
    } catch {
      harborOverviewSession.sampleFailed = true;
    } finally {
      harborOverviewSession.sampledAt = Date.now();
      harborOverviewSession.sampling = null;
    }
  });
  return harborOverviewSession.sampling;
}

function renderHarborHostResources(parent) {
  const { actions, body } = createHarborPanel(parent, '主机资源', 'cpu');
  appendHarborProxyAction(actions, 'diagnosticsButton', '系统诊断', '', 'overview-link');
  const available = !demoMode && typeof desktop !== 'undefined' && typeof desktop?.sampleResources === 'function';
  const metrics = appendHarborElement(body, 'div', '', 'overview-metrics');
  const notice = appendHarborElement(body, 'div', '', 'overview-resource-notice');
  const message = appendHarborElement(notice, 'span');
  const refresh = appendHarborAction(notice, '刷新', 'refresh', () => update(true), 'overview-link');
  refresh.disabled = !available;

  function paint() {
    metrics.replaceChildren();
    const resources = available ? harborOverviewSession.resources : null;
    const memory = Number.isFinite(resources?.freeMemory) && resources?.totalMemory > 0
      ? Math.round((1 - resources.freeMemory / resources.totalMemory) * 100) : null;
    for (const [label, value, key] of [['CPU', resources?.cpuPercent, 'cpu'], ['内存', memory, 'memory']]) {
      const metric = appendHarborElement(metrics, 'div', '', `overview-metric overview-metric-${key}`);
      const heading = appendHarborElement(metric, 'div', '', 'overview-metric-title');
      const valid = Number.isFinite(value) && value >= 0 && value <= 100;
      appendHarborElement(heading, 'span', label);
      appendHarborElement(heading, 'strong', valid ? `${value}%` : '未采样');
      const chart = appendHarborElement(metric, 'div', '', 'overview-resource-chart');
      const samples = available ? harborOverviewSession.resourceHistory : [];
      if (samples.length > 1 && samples.every(sample => Number.isFinite(sample[key]) && sample[key] >= 0 && sample[key] <= 100)) {
        const points = samples.map((sample, index) => `${index * 156 / (samples.length - 1)},${29 - sample[key] * .27}`).join(' ');
        chart.innerHTML = `<svg viewBox="0 0 156 31" preserveAspectRatio="none" aria-label="${label}本次打开后的实际采样趋势"><polygon points="0,31 ${points} 156,31" fill="currentColor" opacity=".1"/><polyline points="${points}" stroke="currentColor" stroke-width="1.6" fill="none" stroke-linejoin="round"/></svg>`;
      } else if (valid) {
        const progress = appendHarborElement(chart, 'progress', '', 'overview-progress');
        progress.max = 100;
        progress.value = value;
        progress.setAttribute?.('aria-label', `${label}使用率 ${value}%（首次采样，尚无趋势）`);
      }
    }
    message.textContent = !available ? demoMode ? '演示模式不采样本机资源' : '在桌面端查看本机资源'
      : harborOverviewSession.sampleFailed ? '采样失败，可重新检测'
      : harborOverviewSession.sampledAt ? `本机采样 · ${new Date(harborOverviewSession.sampledAt).toLocaleTimeString()}` : '正在读取本机资源…';
  }

  async function update(force = false) {
    refresh.disabled = true;
    await sampleHarborHostResources(force);
    if (body.isConnected === false) return;
    paint();
    refresh.disabled = false;
  }
  paint();
  if (available) update();
}

function renderHarborHome(root, profiles) {
  const selectedProfiles = profiles.filter(profile => harborOverviewSession.scope === 'all' || profile.repo.repoPath === harborOverviewSession.scope);
  const entries = selectedProfiles.flatMap(collectWorkbenchEntries);
  const isDemo = demoMode;
  renderHarborTaskOverview(root, selectedProfiles, entries);
  const grid = appendHarborElement(root, 'div', '', 'overview-home-grid');
  const needsAttention = entries.filter(entry => ['待我确认', '执行受阻', '待验收'].includes(entry.group));
  const focused = needsAttention.filter(entry => harborOverviewSession.focus === 'all' || entry.group === harborOverviewSession.focus);
  const focusPanel = createHarborPanel(grid, '待我处理', 'inbox', focused.length);
  focusPanel.panel.className += ' overview-focus-panel';
  const filterLabel = appendHarborElement(focusPanel.actions, 'label', '', 'overview-status-filter');
  appendHarborIcon(filterLabel, 'filter');
  const filter = appendHarborElement(filterLabel, 'select');
  filter.setAttribute?.('aria-label', '筛选待处理状态');
  for (const group of ['all', '待我确认', '执行受阻', '待验收']) {
    const option = appendHarborElement(filter, 'option', group === 'all' ? '全部状态' : group);
    option.value = group;
    option.selected = group === harborOverviewSession.focus;
  }
  appendHarborIcon(filterLabel, 'down');
  filter.onchange = () => {
    harborOverviewSession.focus = filter.value;
    renderWorkbenchOverview();
  };
  for (const group of ['待我确认', '执行受阻', '待验收']) {
    const matches = focused.filter(entry => entry.group === group);
    if (!matches.length) continue;
    const section = appendHarborElement(focusPanel.body, 'div', '', 'overview-focus-group');
    const heading = appendHarborElement(section, 'h3', group, 'overview-sr-only');
    (heading.dataset ??= {}).group = group;
    for (const entry of matches) appendHarborEntry(section, entry, isDemo);
  }
  if (!focused.length) appendHarborEmpty(focusPanel.body, !activeRepo && !demoMode ? '从一个 Git 仓库开始' : '目前没有待处理事项',
    !activeRepo && !demoMode ? '选择已有提交的本地仓库，开始讨论需求、安排任务并验收代码。' : '切换项目或筛选条件查看其他事项。',
    !activeRepo && !demoMode ? { label: '选择本地仓库', icon: 'folder', run: openHarborRepositoryPicker, appearance: 'overview-primary' }
      : { label: '全部项目', run: () => { harborOverviewSession.scope = harborOverviewSession.focus = 'all'; renderWorkbenchOverview(); } });
  const side = appendHarborElement(grid, 'div', '', 'overview-side-column');
  const running = entries.filter(entry => entry.group === '正在执行');
  const runningPanel = createHarborPanel(side, '正在执行', 'monitor', running.length);
  (runningPanel.heading.dataset ??= {}).group = '正在执行';
  appendHarborAction(runningPanel.actions, '运行监控', '', () => switchTab('monitor'), 'overview-link');
  for (const entry of running) renderHarborRunningEntry(runningPanel.body, entry, isDemo);
  if (!running.length) appendHarborEmpty(runningPanel.body, '暂无运行任务', '从任务中心安排下一批工作',
    { label: '执行安排', run: () => typeof handleHarborAction === 'function' ? handleHarborAction('schedule') : switchTab('queue') });
  renderHarborHostResources(side);
}

function renderHarborProject(root) {
  const projectPath = activeRepo?.repoPath || (demoMode ? demoProject : '');
  if (harborOverviewSession.projectPath !== projectPath) {
    harborOverviewSession.projectPath = projectPath;
    harborOverviewSession.projectTab = 'overview';
  }
  const tabs = appendHarborElement(root, 'div', '', 'overview-project-tabs');
  tabs.setAttribute?.('role', 'tablist');
  tabs.setAttribute?.('aria-label', '项目空间');
  for (const [key, label] of [['overview', '项目概览'], ['rules', '规范与模型'], ['team', 'AI 团队与项目授权'], ['knowledge', '知识库']]) {
    const tab = appendHarborElement(tabs, 'button', label, harborOverviewSession.projectTab === key ? 'overview-tab-active' : '');
    tab.type = 'button';
    tab.setAttribute?.('role', 'tab');
    tab.setAttribute?.('aria-selected', String(harborOverviewSession.projectTab === key));
    tab.onclick = () => { harborOverviewSession.projectTab = key; renderWorkbenchOverview(); };
  }
  const snapshot = typeof getProjectContextSnapshot === 'function' ? getProjectContextSnapshot() : null;
  if (harborOverviewSession.projectTab === 'team') {
    const panel = createHarborPanel(root, 'AI 团队与项目授权', 'shield');
    appendHarborElement(panel.body, 'p', '管理当前项目可用的角色、工作流与工具授权。角色定义仍在 AI 团队中维护，已开始的执行保留原授权快照。', 'overview-panel-description');
    const tools = appendHarborElement(panel.body, 'div', '', 'overview-panel-tools');
    appendHarborAction(tools, 'AI 团队与项目授权', 'shield', () => aiTeam.showProjectAccess(), 'overview-primary').disabled = !activeRepo;
    return;
  }
  if (harborOverviewSession.projectTab === 'knowledge') {
    const panel = createHarborPanel(root, '项目知识库', 'fileplus');
    appendHarborAction(panel.actions, '技术栈与知识库', 'plus', () => showProjectKnowledge()).disabled = !activeRepo;
    if (!snapshot) return appendHarborEmpty(panel.body, '尚未填写项目知识', '维护技术栈、项目背景、业务约定与技术决策；保存版本后，新任务会引用对应快照。');
    for (const [key, label] of [['techStack', '技术栈'], ['background', '项目背景'], ['conventions', '业务约定'], ['decisions', '技术决策']]) {
      const section = appendHarborElement(panel.body, 'section', '', 'overview-knowledge-section');
      appendHarborElement(section, 'h3', label);
      appendHarborElement(section, 'p', snapshot[key] || '未填写');
    }
    return;
  }
  if (harborOverviewSession.projectTab === 'rules') {
    const panel = createHarborPanel(root, '开发规范', 'shield');
    appendHarborElement(panel.body, 'p', '沿用现有项目规范与模型路由。任务设置优先于项目，项目优先于全局；变更仅对新任务生效。', 'overview-panel-description');
    const tools = appendHarborElement(panel.body, 'div', '', 'overview-panel-tools');
    appendHarborProxyAction(tools, 'projectSettingsButton', '编辑规范与模型', 'fileplus', 'overview-primary');
    appendHarborProxyAction(tools, 'gatesButton', '质量门禁', 'shield');
    const protection = appendHarborElement(panel.body, 'div', '', 'overview-knowledge-section');
    appendHarborElement(protection, 'h3', '受保护路径');
    appendHarborElement(protection, 'p', state.protectedPaths?.join(' · ') || '尚未配置');
    const verification = appendHarborElement(panel.body, 'div', '', 'overview-knowledge-section');
    appendHarborElement(verification, 'h3', '项目门禁命令');
    appendHarborElement(verification, 'p', state.verifyCmd || '尚未配置');
    return;
  }
  const repository = createHarborPanel(root, '本地仓库', 'folder');
  appendHarborProxyAction(repository.actions, 'projectsButton', '切换项目', '', 'overview-link');
  for (const [label, value, icon] of [
    ['工作目录', activeRepo?.repoPath || (demoMode ? '演示模式，不读取本地仓库' : '未选择本地仓库'), 'folder'],
    ['目标分支', activeRepo?.branch || '未记录', 'branch'],
    ['执行策略', [state.maxConcurrency && `${state.maxConcurrency} 路并发`, state.stopTime && `${state.stopTime} 后停止接单`].filter(Boolean).join(' · ') || '尚未配置', 'clock'],
  ]) {
    const row = appendHarborElement(repository.body, 'div', '', 'overview-project-row');
    appendHarborIcon(row, icon);
    const content = appendHarborElement(row, 'div', '', 'overview-project-row-content');
    appendHarborElement(content, 'strong', label);
    appendHarborElement(content, 'p', value, label === '工作目录' ? 'overview-monospace' : '');
    if (label === '工作目录' && activeRepo) appendHarborElement(row, 'span', '已选择', 'overview-badge overview-tone-green');
    if (label === '目标分支') appendHarborProxyAction(row, 'manageWorktrees', '管理 Worktree', 'branch', 'overview-mini');
    if (label === '执行策略') appendHarborAction(row, '执行设置', 'filter', () => switchTab('settings'), 'overview-mini');
  }
  if (!activeRepo && !demoMode) appendHarborAction(repository.body, '选择本地仓库', 'folder', openHarborRepositoryPicker, 'overview-primary overview-repository-picker');
  if (snapshot?.techStack) appendHarborElement(repository.body, 'p', `技术栈：${snapshot.techStack}`, 'overview-project-stack');
  const tiles = appendHarborElement(root, 'div', '', 'overview-project-tiles');
  for (const [label, count, destination] of [
    ['需求', state.workbench?.requirements?.length || 0, 'requirements'],
    ['排队中', state.tasks.filter(task => task.status === 'queued').length, 'queue'],
    ['待验收', state.tasks.filter(task => task.status === 'ready_for_review').length, 'triage'],
  ]) {
    const tile = appendHarborElement(tiles, 'button', '', 'overview-panel overview-project-tile');
    const heading = appendHarborElement(tile, 'span', '', 'overview-tile-label');
    appendHarborElement(heading, 'span', label);
    appendHarborIcon(heading, 'right');
    appendHarborElement(tile, 'strong', String(count), 'overview-number');
    tile.onclick = () => switchTab(destination);
  }
  const recent = createHarborPanel(root, '近期工作', 'history');
  appendHarborAction(recent.actions, '任务中心', '', () => switchTab('queue'), 'overview-link');
  const repo = activeRepo || { name: demoMode ? demoProject : '未选择仓库' };
  for (const task of state.tasks.slice(-4).reverse()) {
    appendHarborEntry(recent.body, { repo, task, title: `${task.id} · ${task.title}`, group: statusMeta[task.status]?.label || task.status,
      reason: [statusMeta[task.status]?.label || task.status, task.reason || task.checkpoint].filter(Boolean).join(' · '),
      destination: 'queue', next: '查看任务' }, demoMode);
  }
  if (!state.tasks.length) appendHarborEmpty(recent.body, '暂无任务', '可以从一次对话开始。',
    { label: 'AI 对话', icon: 'chat', run: () => switchTab('conversations') });
  const tools = appendHarborElement(root, 'div', '', 'overview-project-tools');
  appendHarborAction(tools, '技术栈与知识库', 'fileplus', () => showProjectKnowledge()).disabled = !activeRepo;
  appendHarborProxyAction(tools, 'historyButton', '历史与统计', 'history');
  appendHarborProxyAction(tools, 'recoveryButton', '诊断与恢复', 'refresh');
  const archive = appendHarborElement(root, 'details', '', 'overview-project-archive');
  appendHarborElement(archive, 'summary', '全部需求、任务与执行档案');
  const records = appendHarborElement(archive, 'div', '', 'overview-project-records');
  renderProjectOverview(records, appendHarborElement);
}

function renderWorkbenchOverview() {
  const root = document.getElementById(`view-${state.activeTab}`);
  if (!root) return;
  root.replaceChildren();
  root.classList?.add('harbor-overview');
  const projectOnly = state.activeTab === 'project';
  const profiles = getHarborProfiles();
  if (!profiles.some(profile => profile.repo.repoPath === harborOverviewSession.scope)) harborOverviewSession.scope = 'all';
  renderHarborTitle(root, projectOnly, profiles);
  if (projectOnly) renderHarborProject(root);
  else renderHarborHome(root, profiles);
}
