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
    const panel = append(root, 'section', '', 'work-panel p-4 mb-4 space-y-2');
    append(panel, 'h2', `${label} · ${count}`, 'font-semibold');
    if (!count) append(panel, 'p', `暂无${label}`, 'text-sm text-slate-400');
    return panel;
  }
  function link(parent, title, reason, destination, target, next) {
    const row = append(parent, 'button', '', 'work-entry w-full text-left rounded-lg bg-obsidian-850 text-sm');
    append(row, 'span', title, 'block font-medium break-words');
    append(row, 'span', reason, 'block text-xs text-slate-400 break-words');
    append(row, 'span', next, 'block text-xs text-sky-400');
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
    const details = append(runPanel, 'details', '', 'rounded-lg bg-obsidian-850 p-3 text-sm space-y-2 break-words');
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

function renderWorkbenchOverview() {
  const projectOnly = state.activeTab === 'project';
  const root = document.getElementById(`view-${state.activeTab}`);
  root.replaceChildren();
  function append(parent, tag, label, classes) {
    const element = document.createElement(tag);
    element.className = classes;
    element.textContent = label;
    parent.append(element);
    return element;
  }
  const intro = append(root, 'div', '', 'view-intro');
  const heading = append(intro, 'div', '', 'space-y-2');
  append(heading, 'h1', projectOnly ? '项目空间' : 'AI 研发工作台', '');
  append(heading, 'p', projectOnly ? activeRepo?.repoPath || '未选择仓库' : '全部项目 · 按处理优先级排列', 'view-description break-all');
  const actions = append(intro, 'div', '', 'flex flex-wrap gap-2');
  if (!activeRepo && !demoMode) {
    const startPanel = append(root, 'section', '', 'work-panel workspace-start');
    const brandIcon = append(startPanel, 'img', '', '');
    brandIcon.src = '../guizhan.png';
    brandIcon.alt = '';
    append(startPanel, 'h2', '从一个 Git 仓库开始', '');
    append(startPanel, 'p', '选择已有提交的本地仓库，就可以讨论需求、安排任务并验收代码。首次使用可先查看左侧「使用引导」。', '');
    startPanel.append(actions);
    append(actions, 'button', '选择本地仓库', 'primary-button').onclick = () => document.getElementById('toggleShiftBtn').click();
    return;
  }
  if (activeRepo) append(actions, 'button', 'AI 对话', 'primary-button').onclick = () => switchTab('conversations');
  append(actions, 'button', '新建需求', 'secondary-button').onclick = () => switchTab('requirements');
  append(actions, 'button', '快速任务', 'secondary-button').onclick = () => {
    switchTab('queue');
    document.getElementById('openNewTaskModalBtn').click();
  };
  if (projectOnly && activeRepo) {
    const settings = append(root, 'div', '', 'work-panel p-4 space-y-3 mb-4');
    append(settings, 'h2', `${activeRepo.name} · ${activeRepo.branch}`, 'font-semibold');
    const data = state.workbench;
    append(settings, 'p', `${data?.conversations?.length || 0} 个对话 · ${data?.requirements?.length || 0} 条需求 · ${state.tasks.length} 项任务`, 'text-sm text-slate-400');
    const techStack = typeof getProjectContextSnapshot === 'function' && getProjectContextSnapshot()?.techStack;
    if (techStack) append(settings, 'p', `技术栈：${techStack}`, 'text-sm break-words');
    const tools = append(settings, 'div', '', 'flex gap-2 flex-wrap');
    append(tools, 'button', '技术栈与知识库', 'secondary-button').onclick = () => showProjectKnowledge();
    append(tools, 'button', 'AI 团队与项目授权', 'secondary-button').onclick = () => aiTeam.showProjectAccess();
    for (const identifier of ['projectSettingsButton', 'gatesButton', 'historyButton', 'recoveryButton', 'projectsButton']) {
      const original = document.getElementById(identifier);
      append(tools, 'button', original.textContent, 'secondary-button').onclick = () => original.click();
    }
  }
  if (projectOnly) return renderProjectOverview(root, append);
  const profiles = activeRepo ? [{ repo: activeRepo, queue: state }] : Object.values(repositories);
  const isDemo = demoMode;
  const entries = profiles.flatMap(collectWorkbenchEntries);
  if (entries.length) {
    const pendingCount = entries.filter(entry => ['待我确认', '执行受阻', '待验收'].includes(entry.group)).length;
    const tasks = entries.filter(entry => entry.task);
    const finishedCount = tasks.filter(entry => entry.group === '已结束').length;
    const runningCount = tasks.filter(entry => entry.group === '正在执行').length;
    const overview = append(root, 'div', '', 'work-overview');
    append(overview, 'strong', `待处理 ${pendingCount} 项`, '');
    if (tasks.length) {
      append(overview, 'span', `执行中 ${runningCount} 项`, '');
      const progress = append(overview, 'progress', '', '');
      progress.max = tasks.length;
      progress.value = finishedCount;
      progress.setAttribute('aria-label', '已结束任务占比（含已丢弃）');
      append(overview, 'span', `已结束 ${finishedCount} / ${tasks.length}`, '');
    }
  }
  if (!entries.length) append(root, 'p', '暂无事项。可以先讨论需求，或直接创建快速任务。', 'work-panel empty-state text-sm text-slate-400');
  for (const label of ['待我确认', '执行受阻', '待验收', '正在执行', '待执行', '已结束']) {
    const matches = entries.filter(entry => entry.group === label);
    if (!matches.length) continue;
    const section = append(root, 'section', '', 'work-panel work-group');
    const groupHeading = append(section, 'h2', label, 'panel-heading');
    groupHeading.dataset.group = label;
    append(groupHeading, 'span', String(matches.length), 'summary-pill');
    for (const entry of matches) {
      const row = append(section, 'button', '', 'work-entry w-full text-left rounded-lg bg-obsidian-850 text-sm');
      append(row, 'span', `${entry.repo.name} · ${entry.title}`, 'block font-medium break-words');
      append(row, 'span', entry.reason, 'block text-xs text-slate-400 break-words');
      append(row, 'span', `下一步：${entry.next}`, 'work-next text-xs text-sky-400');
      row.onclick = () => openWorkbenchEntry(entry, isDemo);
    }
  }
}
