'use strict';

// Presentation-only state stays separate from persisted task and execution records.
let harborQueueFilter = 'all';
let harborQueueQuery = '';
let harborQueueProvider = '';
let harborHistoryIndex = -1;
let harborRestoringHistory = false;
const harborNavigationHistory = [];

const harborPages = [
  ['home', '工作台', 'layout-dashboard'], ['conversations', 'AI 对话', 'messages-square'],
  ['project', '项目空间', 'folder'], ['requirements', '需求中心', 'clipboard-list'],
  ['queue', '任务中心', 'list-todo'], ['monitor', '运行监控', 'activity'],
  ['triage', '交付中心', 'package'], ['team', 'AI 团队', 'users'],
  ['ai-settings', 'AI 设置', 'cpu'], ['settings', '执行设置', 'sliders-horizontal'],
  ['tools', '更多工具', 'wrench'], ['themes', '外观主题', 'palette'],
  ['workflows', '工作流', 'workflow'],
  ['tutorial', '使用引导', 'book-open'], ['index', '界面索引', 'layers'],
];

const harborTools = [
  ['项目管理与调度', '切换仓库或安排多项目批次', 'folder', 'projects'],
  ['历史与统计', '按项目查看批次与验收结论', 'history', 'history'],
  ['诊断与恢复', '环境检查、中断任务和备份恢复', 'activity', 'diagnostics'],
  ['Worktree 管理', '检查隔离分支与可清理的工作区', 'git-branch', 'worktrees'],
  ['凭据管理', 'CLI 账号来源与工具连接状态', 'lock-keyhole', 'credentials'],
  ['工作流', '编排角色、依赖与协作步骤', 'workflow', 'workflows'],
  ['计划与依赖', '核对队列顺序和前置任务', 'calendar-days', 'dependencies'],
  ['外观主题', '切换深浅配色和强调色', 'palette', 'themes'],
  ['使用引导', '从选择仓库开始走完一次交付', 'book-open', 'tutorial'],
];

const harborWorkflowTemplates = [
  { name: '需求开发', kinds: ['plan', 'execute', 'execute', 'review'], actions: ['分析范围、验收条件和依赖', '按已确认范围实现需求', '补充边界与回归测试', '逐条复核验收条件和风险'] },
  { name: 'Bug 修复', kinds: ['plan', 'execute', 'execute', 'review'], actions: ['收集复现步骤并定位根因，未复现时明确标注', '依据复现证据做最小修复，证据不足时停止并报告', '重跑复现用例并补充回归', '检查修复范围和残留风险'] },
  { name: '只读审查', kinds: ['review', 'review'], actions: ['只读检查变更，按严重性列出问题与代码位置', '独立核实问题，给出风险与修复建议'] },
  { name: '设计稿还原', kinds: ['plan', 'execute', 'review'], actions: ['提取设计尺寸、状态和断点', '复用本地组件实现页面和交互', '对照设计与截图检查偏差，缺少截图时标为未核实'] },
  { name: '自动化测试', kinds: ['plan', 'execute', 'review'], actions: ['列出测试范围、数据和前置条件', '编写并运行已授权的自动化测试', '核对通过数、失败步骤与测试证据'] },
  { name: '项目巡检', kinds: ['plan', 'review', 'review', 'review'], actions: ['梳理巡检范围与风险', '只读检查依赖和配置', '只读检查稳定性和测试缺口', '输出分级巡检报告，不自动修复'] },
  { name: '文档生成', kinds: ['plan', 'execute', 'review'], actions: ['核对目标受众和当前实现', '按当前行为编写文档草稿和示例', '核对文档与实际接口的一致性'] },
];

function harborIcon(name, className = '') {
  return `<i data-lucide="${escapeHtml(name)}" class="${escapeHtml(className)}" aria-hidden="true"></i>`;
}

function harborProviderIcon(provider) {
  const paths = provider === 'claude'
    ? Array.from({ length: 12 }, (_, index) => `<path transform="rotate(${index * 30} 12 12)" d="M11 12L10 1l2-.4L13 12Z" fill="#e98c5c"/>`).join('')
    : Array.from({ length: 6 }, (_, index) => `<path transform="rotate(${index * 60} 12 12)" stroke="currentColor" fill="none" stroke-width="1.55" stroke-linejoin="round" d="M8.6 14V7.2l6.1-3.5a5.7 5.7 0 0 1 7.1 7.6"/>`).join('');
  return `<svg width="19" height="19" viewBox="0 0 24 24" aria-hidden="true">${paths}</svg>`;
}

function getHarborStatusIcon(status) {
  return ({ queued: 'clock-3', running: 'loader-circle', verifying: 'shield-check', cooling_down: 'timer',
    ready_for_review: 'package', needs_human: 'triangle-alert', budget_halted: 'pause',
    merged: 'check-check', approved: 'check', published: 'git-pull-request', discarded: 'trash-2' })[status] || 'clock-3';
}

function getHarborStatusLabel(task) {
  if (task.reportOnly && task.status === 'ready_for_review') return '报告待验收';
  return ({ queued: '排队中', running: '执行中', verifying: '验证中', cooling_down: '限流退避',
    ready_for_review: '待验收', needs_human: '受阻', budget_halted: '已中断',
    merged: '已合并', approved: '已验收', published: '已发布', discarded: '已丢弃' })[task.status] || task.status;
}

function getHarborStatusTone(status) {
  if (['needs_human', 'budget_halted'].includes(status)) return 'danger';
  if (['ready_for_review', 'approved', 'merged', 'published'].includes(status)) return 'success';
  if (status === 'running') return 'info';
  if (status === 'verifying') return 'verify';
  return status === 'cooling_down' ? 'warning' : 'muted';
}

function getHarborQueueTasks() {
  const filters = {
    all: () => true, queued: task => task.status === 'queued',
    running: task => ['running', 'verifying', 'cooling_down'].includes(task.status),
    blocked: task => ['needs_human', 'budget_halted'].includes(task.status),
    finished: task => ['ready_for_review', 'approved', 'merged', 'published'].includes(task.status),
    discarded: task => task.status === 'discarded', plans: () => false,
  };
  const keyword = harborQueueQuery.trim().toLocaleLowerCase();
  return state.tasks.map((task, index) => ({ task, index })).filter(({ task }) =>
    (filters[harborQueueFilter] || filters.all)(task) && (!harborQueueProvider || task.provider === harborQueueProvider) &&
    (!keyword || `${task.id} ${task.title} ${task.prompt}`.toLocaleLowerCase().includes(keyword)));
}

function renderHarborQueueTabs() {
  const tabs = [['all', '全部任务'], ['queued', '排队中'], ['running', '执行中'], ['blocked', '受阻'],
    ['finished', '已结束'], ['discarded', '已丢弃'], ['plans', '执行计划']];
  document.getElementById('harborQueueTabs').innerHTML = tabs.map(([filter, label]) =>
    `<button type="button" data-queue-filter="${filter}" aria-pressed="${harborQueueFilter === filter}">${label}</button>`).join('');
}

function navigateHarborPage(tab) {
  if (!harborPages.some(([identifier]) => identifier === tab)) return;
  document.getElementById('deliveryReviewDialog')?.close();
  document.body.classList.remove('harbor-menu-open');
  document.querySelector('.harbor-sidebar-shade').hidden = true;
  state.activeTab = tab;
  renderAll();
  document.querySelector('.workspace-content').scrollTop = 0;
}

function renderHarborShell() {
  document.body.classList.toggle('harbor-native', Boolean(desktop));
  const page = harborPages.find(([identifier]) => identifier === state.activeTab);
  document.title = `${page?.[1] || '工作台'} · StackHarbor 归栈`;
  if (harborNavigationHistory[harborHistoryIndex] !== state.activeTab) {
    if (!harborRestoringHistory) {
      harborNavigationHistory.splice(harborHistoryIndex + 1);
      harborNavigationHistory.push(state.activeTab);
      harborHistoryIndex = harborNavigationHistory.length - 1;
    }
  }
  document.getElementById('harborBack').disabled = harborHistoryIndex <= 0;
  document.getElementById('harborForward').disabled = harborHistoryIndex >= harborNavigationHistory.length - 1;
  for (const button of document.querySelectorAll('.nav-tab')) {
    const name = harborPages.find(([identifier]) => identifier === button.dataset.tab)?.[1];
    if (name) {
      button.title = name;
      button.setAttribute('aria-label', name);
    }
  }
  document.getElementById('harborBranch').textContent = activeRepo?.branch || '未选择仓库';
  document.getElementById('harborWorktrees').textContent = `${state.tasks.filter(task => task.worktree).length} / ${state.maxConcurrency} Worktree`;
  document.getElementById('harborMode').textContent = demoMode ? '界面预览模式' : '本地模式';
  for (const identifier of ['badgeQueueCount', 'badgeTriageCount']) {
    const badge = document.getElementById(identifier);
    badge.hidden = badge.textContent === '0';
  }
  const pending = state.tasks.some(task => ['needs_human', 'budget_halted', 'ready_for_review'].includes(task.status));
  document.getElementById('notificationDot').hidden = !pending;
  const projectSelect = document.getElementById('projectSelect');
  projectSelect.querySelectorAll('[data-harbor-repository]').forEach(option => option.remove());
  for (const profile of Object.values(repositories)) {
    if (profile.repo.repoPath === activeRepo?.repoPath) continue;
    const option = document.createElement('option');
    option.value = `repo:${profile.repo.repoPath}`;
    option.textContent = profile.repo.name;
    option.dataset.harborRepository = '';
    projectSelect.append(option);
  }
}

function createHarborDialog(title, wide = false) {
  const previousFocus = document.activeElement;
  const dialog = document.createElement('dialog');
  dialog.className = `harbor-dialog${wide ? ' harbor-dialog-wide' : ''}`;
  dialog.setAttribute('aria-label', title);
  dialog.innerHTML = `<div class="harbor-dialog-heading"><h2>${escapeHtml(title)}</h2><button class="harbor-icon-button" aria-label="关闭">${harborIcon('x')}</button></div><div class="harbor-dialog-body"></div>`;
  dialog.querySelector('button').onclick = () => dialog.close();
  dialog.addEventListener('close', () => { dialog.remove(); previousFocus?.focus(); }, { once: true });
  dialog.addEventListener('click', event => { if (event.target === dialog && event.clientX < dialog.getBoundingClientRect().left) dialog.close(); });
  document.body.append(dialog);
  dialog.showModal();
  window.lucide?.createIcons();
  return { dialog, content: dialog.querySelector('.harbor-dialog-body') };
}

async function openHarborTask(task, repo = activeRepo || { name: '当前项目' }) {
  const routes = { running: 'monitor', verifying: 'monitor', cooling_down: 'monitor',
    needs_human: 'triage', budget_halted: 'triage', ready_for_review: 'triage',
    approved: 'triage', merged: 'triage', published: 'triage', discarded: 'triage' };
  const destination = routes[task.status] || 'queue';
  harborQueueFilter = 'all';
  harborQueueQuery = harborQueueProvider = '';
  await openWorkbenchEntry({ task, repo, destination, title: task.title, reason: getTaskReason(task), next: '查看任务' }, demoMode);
  if (state.activeTab === 'triage') showHarborDeliveryReview();
}

function showHarborSearch() {
  const { dialog, content } = createHarborDialog('搜索');
  content.innerHTML = '<input type="search" aria-label="搜索任务、项目或功能" placeholder="搜索任务、项目或功能…" autocomplete="off"><div class="harbor-search-results"></div>';
  const input = content.querySelector('input');
  const results = content.querySelector('.harbor-search-results');
  function renderResults() {
    const keyword = input.value.trim().toLocaleLowerCase();
    results.replaceChildren();
    const profiles = Object.values(repositories);
    if (!profiles.length) profiles.push({ repo: activeRepo || { name: '当前项目' }, queue: state });
    const matches = [
      ...harborPages.map(([tab, name, icon]) => ({ name, detail: '功能', icon, action: () => navigateHarborPage(tab) })),
      ...profiles.flatMap(({ repo, queue }) => queue.tasks.map(task => ({ name: task.title, detail: `${repo.name} · ${task.id}`,
        icon: 'list-todo', action: () => openHarborTask(task, repo) }))),
      ...profiles.filter(({ repo }) => repo.repoPath).map(({ repo }) => ({ name: repo.name, detail: repo.repoPath, icon: 'folder',
        action: async () => { await switchProject(repo.repoPath); switchTab('project'); } })),
    ].filter(item => !keyword || `${item.name} ${item.detail}`.toLocaleLowerCase().includes(keyword)).slice(0, 30);
    if (!matches.length) results.innerHTML = '<p class="harbor-search-empty">没有匹配结果，试试其他关键词。</p>';
    for (const item of matches) {
      const button = document.createElement('button');
      button.className = 'harbor-search-result';
      button.innerHTML = `${harborIcon(item.icon)}<span><strong>${escapeHtml(item.name)}</strong><small>${escapeHtml(item.detail)}</small></span>${harborIcon('chevron-right')}`;
      button.onclick = async () => {
        dialog.close();
        try { await item.action(); } catch (error) { showToast(redactSecrets(error.message), 'rose'); }
      };
      results.append(button);
    }
    window.lucide?.createIcons();
  }
  input.oninput = renderResults;
  input.onkeydown = event => { if (event.key === 'Enter') results.querySelector('button')?.click(); };
  renderResults();
  input.focus();
}

function showHarborNotifications() {
  const { dialog, content } = createHarborDialog('通知');
  const tasks = state.tasks.filter(task => ['needs_human', 'budget_halted', 'ready_for_review'].includes(task.status));
  if (!tasks.length) content.innerHTML = renderEmptyState({ icon: 'bell', title: '暂无新通知', description: '任务需要确认或验收时，会在这里提醒你。' });
  for (const task of tasks) {
    const button = document.createElement('button');
    button.className = 'harbor-search-result';
    button.innerHTML = `${harborIcon(getHarborStatusIcon(task.status))}<span><strong>${escapeHtml(task.title)}</strong><small>${escapeHtml(getTaskReason(task) || getHarborStatusLabel(task))}</small></span>${harborIcon('chevron-right')}`;
    button.onclick = () => { dialog.close(); openHarborTask(task); };
    content.append(button);
  }
  window.lucide?.createIcons();
}

function showHarborQueueFilter() {
  const { dialog, content } = createHarborDialog('筛选任务');
  content.innerHTML = `<label class="harbor-field">任务标题或编号<input type="search" value="${escapeHtml(harborQueueQuery)}" placeholder="搜索当前项目任务"></label>
    <label class="harbor-field">执行工具<select><option value="">全部工具</option><option value="codex">Codex</option><option value="claude">Claude Code</option></select></label>
    <div class="harbor-dialog-actions"><button class="secondary-button" data-clear>清空筛选</button><button class="primary-button" data-apply>应用筛选</button></div>`;
  const provider = content.querySelector('select');
  provider.value = harborQueueProvider;
  content.querySelector('[data-clear]').onclick = () => {
    harborQueueQuery = harborQueueProvider = '';
    dialog.close();
    renderSections(renderQueue);
  };
  content.querySelector('[data-apply]').onclick = () => {
    harborQueueQuery = content.querySelector('input').value;
    harborQueueProvider = provider.value;
    dialog.close();
    renderSections(renderQueue);
  };
}

function showHarborDeliveryReview() {
  const dialog = document.getElementById('deliveryReviewDialog');
  if (!dialog.open && getTriageTasks().length) dialog.showModal();
}

function showHarborWorkflowEditor(template = { name: '', kinds: ['plan'] }) {
  const repoPath = activeRepo?.repoPath;
  const queue = state;
  const roles = aiTeam.getRoles();
  const { dialog, content } = createHarborDialog('工作流编排', true);
  let name = template.name;
  let counter = 0;
  function makeStep(kind, action, previous) {
    const role = roles.find(item => item.kind === kind);
    const title = action || ({ plan: '分析目标与约束', execute: '实现并检查变更', review: '只读复核交付结果' })[kind];
    return { stepId: `step-${++counter}`, roleId: role?.id || '', title,
      prompt: `任务目标：{{任务目标}}\n本步职责：${title}。说明依据、已完成项、未验证项及交接结果。`,
      dependsOn: previous ? [previous.stepId] : [] };
  }
  const steps = [];
  if (template.steps) {
    steps.push(...structuredClone(template.steps));
    counter = Math.max(0, ...steps.map(step => Number(step.stepId.split('-').at(-1)) || 0));
  } else template.kinds.forEach((kind, i) => steps.push(makeStep(kind, template.actions?.[i], steps.at(-1))));
  function check() {
    if (!repoPath || activeRepo?.repoPath !== repoPath || state !== queue || isQueueCleanupLocked()) throw new Error('请先选择可编辑的本地项目。');
    if (!name.trim() || name.trim().length > 80) throw new Error('模板名称应为 1 至 80 字。');
    const plan = aiTeam.parseTeamPlan({ steps });
    workflowTools.validate(plan.steps, aiTeam.getRoles());
    return plan;
  }
  let dragging;
  function move(from, to) {
    if (from == null || to < 0 || to >= steps.length || from === to) return;
    steps.splice(to, 0, steps.splice(from, 1)[0]);
    dragging = null;
    renderEditor();
  }
  function renderEditor() {
    const scroll = content.scrollTop;
    content.innerHTML = `<label class="harbor-field">模板名称<input maxlength="80" value="${escapeHtml(name)}" placeholder="例如：需求开发"></label>
      <p class="harbor-policy-note">拖动编号或按箭头调整显示顺序，勾选前置步骤控制执行顺序。没有依赖的步骤可并行。保存不会派发任务，合并前仍需人工确认。</p>
      <div class="harbor-workflow-steps">${steps.map((step, i) => `<section class="workflow-node" data-node="${i}">
        <div class="workflow-row"><span draggable="true" title="拖动调整顺序" class="nav-count">${i + 1}</span>
        <input data-step-title maxlength="200" aria-label="第 ${i+1} 步标题" value="${escapeHtml(step.title)}">
        <select data-workflow-step="${i}" aria-label="第 ${i+1} 步角色"><option value="">选择已授权角色</option>${roles.map(role => `<option value="${escapeHtml(role.id)}" ${role.id === step.roleId ? 'selected' : ''}>${escapeHtml(role.name)} · v${role.version}</option>`).join('')}</select>
        <button data-up class="harbor-icon-button" aria-label="上移" ${i ? '' : 'disabled'}>${harborIcon('arrow-up')}</button>
        <button data-down class="harbor-icon-button" aria-label="下移" ${i+1 === steps.length ? 'disabled' : ''}>${harborIcon('arrow-down')}</button>
        <button data-remove-step="${i}" class="harbor-icon-button" aria-label="移除第 ${i+1} 步">${harborIcon('trash-2')}</button></div>
        <textarea aria-label="第 ${i+1} 步指令" maxlength="20000" rows="2" class="harbor-requirement-input">${escapeHtml(step.prompt)}</textarea>
        ${steps.length > 1 ? `<div class="workflow-parents">前置步骤 ${steps.map((other, j) => i === j ? '' : `<label title="${escapeHtml(other.title)}"><input type="checkbox" value="${escapeHtml(other.stepId)}" ${step.dependsOn.includes(other.stepId) ? 'checked' : ''}>第 ${j+1} 步</label>`).join('')}</div>` : ''}
      </section>`).join('')}</div>
      <button class="secondary-button" data-add-step ${steps.length >= 12 ? 'disabled' : ''}>${harborIcon('plus')}添加步骤</button>
      <p class="harbor-policy-note">指令中的 {{任务目标}} 会在入队时替换为本次任务指令。角色只接收分配给自己的步骤。超时、重试和门禁在新任务中核对。</p>
      <p data-workflow-notice role="status" class="harbor-requirement-warning">${roles.length ? '' : '请先在 AI 团队中完成项目授权。'}</p>
      <div class="harbor-dialog-actions"><button class="secondary-button" data-workflow-auth>项目授权</button>
      ${template.id ? '<button class="secondary-button" data-delete-workflow>删除模板</button>' : ''}
      <button class="secondary-button" data-save-workflow ${roles.length ? '' : 'disabled'}>${template.id ? '保存修改' : '保存为项目模板'}</button>
      <button class="primary-button" data-apply-workflow ${roles.length ? '' : 'disabled'}>${harborIcon('list-todo')}用于新任务</button></div>`;
    const notify = message => { content.querySelector('[data-workflow-notice]').textContent = message; };
    content.querySelector('input').oninput = event => { name = event.target.value; };
    for (const node of content.querySelectorAll('[data-node]')) {
      const i = Number(node.dataset.node);
      const step = steps[i];
      node.querySelector('select').onchange = event => { step.roleId = event.target.value; };
      node.querySelector('[data-step-title]').oninput = event => { step.title = event.target.value; };
      node.querySelector('textarea').oninput = event => { step.prompt = event.target.value; };
      for (const box of node.querySelectorAll('input[type=checkbox]')) box.onchange = () => {
        step.dependsOn = Array.from(node.querySelectorAll('input:checked'), item => item.value);
      };
      node.querySelector('[data-up]').onclick = () => move(i, i-1);
      node.querySelector('[data-down]').onclick = () => move(i, i+1);
      node.querySelector('[draggable]').ondragstart = event => { dragging = i; event.dataTransfer.setData('text/plain', String(i+1)); };
      node.ondragend = () => { dragging = null; };
      node.ondragover = event => { if (dragging != null) event.preventDefault(); };
      node.ondrop = event => { event.preventDefault(); move(dragging, i); };
      node.querySelector('[data-remove-step]').onclick = () => {
        steps.splice(i, 1);
        for (const other of steps) other.dependsOn = other.dependsOn.filter(id => id !== step.stepId);
        renderEditor();
      };
    }
    content.querySelector('[data-add-step]').onclick = () => {
      if (steps.length < 12) { steps.push(makeStep('execute', '', steps.at(-1))); renderEditor(); }
    };
    content.querySelector('[data-workflow-auth]').onclick = () => { dialog.close(); aiTeam.showProjectAccess(); };
    async function save(remove) {
      let project, previous, saved = false;
      try {
        if (!activeRepo || activeRepo.repoPath !== repoPath || queue !== state || isQueueCleanupLocked()) throw new Error('当前项目不可修改。');
        if (remove && !window.confirm('删除此项目模板？已入队的任务将保留。')) return;
        const plan = remove ? null : check();
        project = getWorkbenchData();
        previous = project.workflows;
        const other = (previous || []).filter(entry => entry.id !== template.id);
        if (!remove && other.some(entry => entry.name === name.trim())) throw new Error('项目中已有同名模板，请修改名称。');
        localActionId = 'workflow-save';
        project.workflows = remove ? other : [...other, { id: template.id || crypto.randomUUID(), name: name.trim(), steps: plan.steps }];
        saved = await persistState() === true;
        if (!saved) throw new Error('保存失败，已恢复原模板。');
        dialog.close();
      } catch (error) { notify(redactSecrets(error.message)); }
      finally {
        if (project) {
          if (!saved) project.workflows = previous;
          if (localActionId === 'workflow-save') localActionId = null;
          renderAll();
        }
      }
    }
    if (template.id) content.querySelector('[data-delete-workflow]').onclick = () => save(true);
    content.querySelector('[data-save-workflow]').onclick = () => save(false);
    content.querySelector('[data-apply-workflow]').onclick = () => {
      let plan;
      try { plan = check(); } catch (error) { return notify(error.message); }
      const form = document.getElementById('newTaskForm');
      if ((form.elements.teamPlan.value || form.elements.roleId.value) && !window.confirm('替换当前任务草稿中的角色与协作计划？')) return;
      dialog.close();
      navigateHarborPage('queue');
      document.getElementById('openNewTaskModalBtn').click();
      form.elements.title.value = name.trim();
      form.elements.roleId.value = '';
      form.elements.roleId.dispatchEvent(new Event('change'));
      form.elements.teamPlan.value = JSON.stringify(plan, null, 2);
      form.elements.teamPlan.setCustomValidity('');
      form.elements.teamPlan.closest('details').open = true;
      form.elements.prompt.focus();
    };
    window.lucide?.createIcons();
    content.scrollTop = scroll;
  }
  renderEditor();
}

function renderHarborPage() {
  if (state.activeTab === 'tools' || state.activeTab === 'index') {
    const root = document.getElementById(`view-${state.activeTab}`);
    const items = state.activeTab === 'tools' ? harborTools : [
      ...harborPages.filter(([identifier]) => !['tools', 'index'].includes(identifier)).map(([identifier, name, icon]) => [name, '打开对应工作区', icon, identifier]),
      ...harborTools.filter(([, , , action]) => !['themes', 'tutorial'].includes(action)),
    ];
    root.innerHTML = `<div class="view-intro"><div><h1>${state.activeTab === 'tools' ? '更多工具' : '界面索引'}</h1></div>${state.activeTab === 'tools' ? `<button class="secondary-button" data-shell-action="index">${harborIcon('layers')}界面索引</button>` : ''}</div>
      <div class="harbor-tools-grid">${items.map(([name, description, icon, action]) => `<button class="work-panel harbor-tool-tile" data-shell-action="${action}"><span>${harborIcon(icon)}${harborIcon('chevron-right')}</span><h2>${escapeHtml(name)}</h2><p>${escapeHtml(description)}</p></button>`).join('')}</div>`;
  }
  if (state.activeTab === 'workflows') {
    const saved = state.workbench?.workflows || [];
    document.getElementById('view-workflows').innerHTML = `<div class="view-intro"><div><h1>工作流</h1></div><button class="primary-button" data-shell-action="new-workflow">${harborIcon('plus')}新建工作流</button></div>
      <p class="harbor-policy-note">按步骤编排协作计划。应用到任务时，可以在高级设置里核对角色、依赖和协作 JSON，不会自动执行。</p>
      <div class="harbor-tools-grid">${harborWorkflowTemplates.map((template, index) => `<button class="work-panel harbor-tool-tile" data-workflow-template="${index}"><span>${harborIcon('workflow')}<small>${template.kinds.length} 个步骤</small></span><h2>${template.name}</h2><p>${template.kinds.map(kind => ({ plan: '规划', execute: '执行', review: '审查' })[kind]).join(' / ')}</p></button>`).join('')}</div>
      ${saved.length ? `<h2 class="mt-5 mb-3">项目模板</h2><div class="harbor-tools-grid">${saved.map((item, index) => `<button class="work-panel harbor-tool-tile" data-workflow-saved="${index}"><span>${harborIcon('workflow')}<small>${item.steps.length} 个步骤</small></span><h2>${escapeHtml(item.name)}</h2><p>${escapeHtml(item.steps.map(step => step.title).join(' / '))}</p></button>`).join('')}</div>` : ''}`;
  }
  if (harborQueueFilter === 'plans' && state.activeTab === 'queue') {
    document.getElementById('executionArrangement').open = true;
    document.querySelector('.queue-panel').hidden = true;
  } else document.querySelector('.queue-panel').hidden = false;
  window.lucide?.createIcons({ attrs: { 'aria-hidden': 'true', 'stroke-width': '1.75' } });
}

async function handleHarborAction(action) {
  if (harborPages.some(([identifier]) => identifier === action)) return navigateHarborPage(action);
  if (action === 'sidebar') {
    const mobile = window.innerWidth <= 860;
    document.body.classList.toggle(mobile ? 'harbor-menu-open' : 'harbor-sidebar-collapsed');
    document.querySelector('.harbor-sidebar-shade').hidden = !document.body.classList.contains('harbor-menu-open');
    return;
  }
  if (action === 'back' || action === 'forward') {
    const nextIndex = harborHistoryIndex + (action === 'back' ? -1 : 1);
    if (nextIndex < 0 || nextIndex >= harborNavigationHistory.length) return;
    harborHistoryIndex = nextIndex;
    harborRestoringHistory = true;
    try { navigateHarborPage(harborNavigationHistory[nextIndex]); } finally { harborRestoringHistory = false; }
    return;
  }
  if (action === 'search') return showHarborSearch();
  if (action === 'notifications') return showHarborNotifications();
  if (action === 'queue-filter') return showHarborQueueFilter();
  if (action === 'new-workflow') return showHarborWorkflowEditor();
  if (action === 'save-execution') {
    if (!activeRepo || document.getElementById('queueSettings').disabled) return showToast('请先选择项目，执行期间不可修改设置。', 'amber');
    document.activeElement?.blur();
    const saved = await persistState();
    if (saved) showToast('执行设置已保存。');
    return;
  }
  if (action === 'report' || action === 'export-report') {
    if (!state.lastShiftReport) return showToast('暂无批次报告，任务结束后可以在这里查看。', 'sky');
    if (action === 'export-report') document.getElementById('exportReportBtn').click();
    else {
      const { content } = createHarborDialog('批次报告', true);
      const report = document.createElement('pre');
      report.textContent = redactSecrets(reviewTools.markdown(state.lastShiftReport));
      content.append(report);
    }
    return;
  }
  if (action === 'welcome') {
    const { dialog, content } = createHarborDialog('欢迎使用 StackHarbor · 归栈', true);
    content.innerHTML = `<div class="harbor-welcome-art"></div><div class="harbor-welcome"><h2>选择一个本地 Git 仓库，开始安排第一项研发任务。</h2><p>讨论需求、隔离执行、检查结果，直到每一项工作归栈。</p><button class="primary-button">${harborIcon('folder')}选择本地仓库</button></div>`;
    content.querySelector('button').onclick = () => { dialog.close(); handleHarborAction('projects'); };
    window.lucide?.createIcons();
    return;
  }
  if (action === 'diagnostics') return showDiagnostics();
  if (action === 'delivery-close') return document.getElementById('deliveryReviewDialog').close();
  if (action === 'stop-batch') return document.getElementById('toggleShiftBtn').click();
  if (action === 'guards') {
    const guards = document.querySelector('.guard-panel');
    guards.hidden = !guards.hidden;
    return;
  }
  if (action === 'schedule') {
    navigateHarborPage('queue');
    const arrangement = document.getElementById('executionArrangement');
    arrangement.open = true;
    arrangement.scrollIntoView({ block: 'nearest' });
    return;
  }
  if (action === 'projects' && !activeRepo) {
    if (!desktop) return showToast('选择本地仓库需要在桌面端操作。', 'sky');
    return selectLocalRepository();
  }
  const originalButtons = { projects: 'projectsButton', history: 'historyButton', worktrees: 'manageWorktrees',
    credentials: 'credentialsButton', dependencies: 'plannerButton', recovery: 'recoveryButton', backup: 'restoreQueue' };
  if (Object.hasOwn(originalButtons, action)) {
    if (!activeRepo) return showToast('请先选择本地仓库。', 'amber');
    document.getElementById(originalButtons[action])?.click();
  }
}

function bindHarborShell() {
  document.addEventListener('click', event => {
    const action = event.target.closest('[data-shell-action]')?.dataset.shellAction;
    if (action) handleHarborAction(action).catch(error => showToast(redactSecrets(error.message), 'rose'));
    const filter = event.target.closest('[data-queue-filter]')?.dataset.queueFilter;
    if (filter) {
      harborQueueFilter = filter;
      renderSections(renderQueue);
      renderHarborPage();
    }
    const saved = event.target.closest('[data-workflow-saved]')?.dataset.workflowSaved;
    if (saved != null) showHarborWorkflowEditor(state.workbench.workflows[Number(saved)]);
    const template = event.target.closest('[data-workflow-template]')?.dataset.workflowTemplate;
    if (template != null) showHarborWorkflowEditor(harborWorkflowTemplates[Number(template)]);
  });
  document.addEventListener('keydown', event => {
    const typing = event.target instanceof Element && event.target.matches('input, textarea, select, [contenteditable="true"]');
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      if (!document.querySelector('dialog[open]')) showHarborSearch();
    } else if (event.key === '?' && !typing && !document.querySelector('dialog[open], .app-modal:not(.hidden)')) {
      event.preventDefault();
      navigateHarborPage('index');
    }
  });
  document.getElementById('projectSelect').addEventListener('change', async event => {
    const value = event.target.value;
    if (!value.startsWith('repo:')) return;
    event.stopImmediatePropagation();
    try { await switchProject(value.slice(5)); } catch (error) { showToast(redactSecrets(error.message), 'rose'); }
  }, true);
}
