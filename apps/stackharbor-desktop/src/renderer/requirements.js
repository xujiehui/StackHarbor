'use strict';

function checkRequirementProject() {
  if (!modeReady || switchingRepo || (!demoMode && (!activeRepo || loadFailed)) || (demoMode && activeRepo)) {
    throw new Error('请先选择已正常加载的项目。');
  }
  return getWorkbenchData();
}

function saveRequirementChanges() {
  Promise.resolve(persistState()).then(saved => {
    if (saved === false) showToast('变更仅在内存中，尚未保存，请勿重复入队。', 'amber');
  }).catch(error => showToast(error.message, 'rose'));
  renderAll();
}

function requirementRunLocked() {
  return Boolean(state.shiftActive || startingShift || backgroundActive || inFlight.size || localActionId || stoppingLocal);
}

function requirementDraftKey() {
  if (demoMode) return null;
  if (!activeRepo?.repoPath) throw new Error('无法识别当前仓库。');
  return `nightshift:requirement-drafts:v1:${activeRepo.repoPath}`;
}

function readRequirementCopies(key) {
  const copies = JSON.parse(localStorage.getItem(key) ?? '[]');
  if (!Array.isArray(copies) || copies.some(copy => !copy?.id || copy.versions?.length !== 1 ||
    !copy.versions[0]?.original?.trim() || !Array.isArray(copy.versions[0].plan) || !Array.isArray(copy.versions[0].acceptanceCriteria))) {
    throw new Error('草稿箱格式异常，未覆盖原数据。');
  }
  return copies;
}

const importingRequirementCopies = new Set();

async function importRequirementCopy(key, id) {
  const project = checkRequirementProject();
  if (!key || key !== requirementDraftKey() || requirementRunLocked()) throw new Error('请在原仓库运行结束后导入。');
  if (importingRequirementCopies.has(id)) return;
  const copy = readRequirementCopies(key).find(item => item.id === id);
  if (!copy) throw new Error('草稿已变化，请刷新。');
  if (copy.conversationId && !project.conversations.some(item => item.id === copy.conversationId)) throw new Error('原对话已不存在，草稿已保留。');
  importingRequirementCopies.add(id);
  try {
    // 上次可能已持久化，但清理草稿箱失败。沿用副本 ID，避免重复导入。
    if (!project.requirements.some(item => item.id === id)) project.requirements.unshift(copy);
    try {
      if (await persistState() !== true) throw new Error('导入未保存，草稿已保留。');
    } catch (error) {
      const index = project.requirements.indexOf(copy);
      if (index !== -1) project.requirements.splice(index, 1);
      throw error;
    }
    localStorage.setItem(key, JSON.stringify(readRequirementCopies(key).filter(item => item.id !== id)));
  } finally {
    importingRequirementCopies.delete(id);
    renderAll();
  }
}

function createRequirementDraft(text, conversationId = null, fields = {}, separate = false) {
  const project = checkRequirementProject();
  if (typeof text !== 'string' || !text.trim() || text.length > 100000) throw new Error('需求原文应为 1–100000 字符。');
  if (conversationId && !project.conversations.some(item => item.id === conversationId)) throw new Error('对话不属于当前项目。');
  const source = fields.source?.trim() || (conversationId ? 'AI 对话' : '手工录入');
  const requirement = {
    id: `R-${crypto.randomUUID()}`, conversationId, source,
    title: text.trim().split('\n')[0].slice(0, 80),
    versions: [{ version: 1, original: text, source, goal: fields.goal || '', scope: fields.scope || '',
      exclusions: fields.exclusions || '', sharedCriteria: fields.sharedCriteria, acceptanceCriteria: fields.acceptanceCriteria || [],
      ...(fields.executionRoleId ? { executionRoleId: fields.executionRoleId } : {}),
      ...(fields.planningRoleId ? { planningRoleId: fields.planningRoleId } : {}),
      plan: fields.plan || [], createdAt: Date.now() }],
  };
  if (!demoMode && (separate || requirementRunLocked())) {
    const key = requirementDraftKey();
    localStorage.setItem(key, JSON.stringify([requirement, ...readRequirementCopies(key)]));
    renderAll();
    return requirement;
  }
  project.requirements.unshift(requirement);
  saveRequirementChanges();
  return requirement;
}

function parseRequirementPlan(source, criteria) {
  if (source.trimStart().startsWith('[')) {
    const drafts = requirementPlanner.parseDraft(source);
    const positions = new Map(drafts.map((draft, index) => [draft.id, index + 1]));
    const sharedCriteria = criteria.map((criterion, index) => index + 1);
    return drafts.map(draft => {
      const parents = [draft.dependsOn].flat().filter(Boolean).map(identifier => positions.get(identifier));
      const indexes = [...sharedCriteria];
      for (const criterion of draft.acceptance.split('\n').map(line => line.trim()).filter(Boolean)) {
        if (!criteria.includes(criterion)) criteria.push(criterion);
        const number = criteria.indexOf(criterion) + 1;
        if (!indexes.includes(number)) indexes.push(number);
      }
      return { title: draft.title, risk: draft.risk, parent: parents.join(','), indexes, draft };
    });
  }
  const lines = source.split('\n').map(line => line.trim()).filter(Boolean);
  if (lines.length > 100) throw new Error('每版最多拆分 100 项任务。');
  return lines.map((line, index) => {
    const [title, parent = '', risk = '', numbers = '', extra] = line.split('|').map(field => field.trim());
    const fail = message => { throw new Error(`任务 ${index + 1}：${message}`); };
    if (!title || title.length > 200 || extra !== undefined) fail('请检查标题或分隔符。');
    if (parent && (!/^\d+$/.test(parent) || Number(parent) < 1 || Number(parent) > index)) fail('前置须填写此前的任务行号。');
    const indexes = numbers ? [...new Set(numbers.split(/[,，]/).map(Number))] : criteria.map((item, position) => position + 1);
    if (indexes.some(number => !Number.isInteger(number) || number < 1 || number > criteria.length)) fail('验收条目编号无效。');
    return { title, parent: Number(parent), risk, indexes };
  });
}

function enqueueRequirement(requirement, version) {
  const project = checkRequirementProject();
  if (!project.requirements.includes(requirement) || requirement.versions.at(-1) !== version || version.taskIds || !version.plan.length) {
    throw new Error('请确认当前项目最新且未入队的计划。');
  }
  if (requirementRunLocked() || (!demoMode && lastSaveFailed)) {
    throw new Error('队列锁定或保存异常，请稍后再确认。');
  }
  if (!version.acceptanceCriteria.length || version.acceptanceCriteria.some((item, index) => !version.plan.some(row => row.indexes.includes(index + 1)))) {
    throw new Error('请填写验收标准，并为每条标准安排任务。');
  }
  const tasks = [];
  for (const row of version.plan) {
    const acceptanceCriteria = row.indexes.map(number => version.acceptanceCriteria[number - 1]);
    const draft = row.draft && { ...row.draft, plannedFiles: [...row.draft.plannedFiles] };
    if (draft) delete draft.budget;
    const predecessors = row.parent ? String(row.parent).split(',').map(number => tasks[Number(number) - 1].id) : [];
    const prompt = [draft?.prompt || row.title, `需求原文：${version.original}`, `目标：${version.goal}`, `范围：${version.scope}`,
      draft && `任务范围：${draft.scope}`, draft?.plannedFiles.length && `计划文件：${draft.plannedFiles.join('、')}`,
      `不做：${version.exclusions}`, `风险：${row.risk || '未评估'}`, `验收：\n${acceptanceCriteria.join('\n')}`].filter(Boolean).join('\n');
    const config = {
      ...getAiDefaults(), ...draft, id: allocateTaskId(), title: row.title, prompt, acceptanceCriteria, risk: row.risk, retries: 2,
      ...(version.executionRoleId ? { roleId: version.executionRoleId, model: '' } : {}),
      dependsOn: predecessors.length > 1 ? predecessors : predecessors[0] || '', requirementId: requirement.id,
      requirementVersion: version.version, conversationId: requirement.conversationId,
    };
    tasks.push(demoMode ? {
      ...config, model: config.model || 'claude-sonnet-4', attempt: 0, simStep: 0, simOutcome: 'pass', duration: '—',
      branch: `ns/${config.id.toLowerCase()}-task`, sessionId: `sess_${config.id}`, status: 'queued',
      verify: { typecheck: 'pending', test: 'pending', lint: 'pending', diffGuard: 'pending' },
      verifyTail: '', aiSummary: [], diffs: [], logs: [],
    } : createLocalTask(config));
  }
  state.tasks.push(...tasks);
  version.taskIds = tasks.map(task => task.id);
  saveRequirementChanges();
}

function requirementEvidenceKey(tasks) {
  return JSON.stringify(tasks.map(task => [task.id, task.commitSha, task.runs?.at(-1)?.id, task.shiftStartedAt, task.attempt])
    .sort(([first], [second]) => first.localeCompare(second)));
}

function summarizeRequirement(requirement, version, queue) {
  const tasks = queue.filter(task => task.requirementId === requirement.id && task.requirementVersion === version.version);
  const missing = (version.taskIds || []).filter(id => !tasks.some(task => task.id === id));
  const blocked = tasks.filter(task => {
    // A retry retains the previous attempt's checks until new results arrive.
    if (['queued', 'running', 'verifying', 'cooling_down'].includes(task.status)) return false;
    return ['needs_human', 'budget_halted', 'discarded', 'failed', 'blocked', 'canceled'].includes(task.status)
      || Object.values(task.verify || {}).some(result => ['fail', 'failed'].includes(result))
      || task.gateResults?.some(gate => gate.required !== false && (gate.passed === false || gate.status === 'failed'));
  });
  let status = version.plan.length ? '待确认' : '草稿';
  let needsJointReview = false;
  if (missing.length || blocked.length) status = '受阻';
  else if (tasks.length) {
    if (tasks.every(task => ['approved', 'merged', 'published'].includes(task.status))) {
      needsJointReview = tasks.length > 1 && version.jointReviews?.at(-1)?.evidenceKey !== requirementEvidenceKey(tasks);
      status = needsJointReview ? '待验收（任务已验收，待联合验证）' : '已验收';
    }
    else if (tasks.every(task => ['ready_for_review', 'approved', 'merged', 'published'].includes(task.status))) status = '待验收';
    else if (tasks.some(task => ['running', 'verifying', 'cooling_down'].includes(task.status))) status = '执行中';
    else status = '待执行';
  }
  return { tasks, missing, blocked, status, needsJointReview };
}

function confirmRequirementReview(requirement, version, evidenceKey) {
  const project = checkRequirementProject();
  if (!project.requirements.includes(requirement) || !requirement.versions.includes(version) || requirementRunLocked() || (!demoMode && lastSaveFailed)) {
    throw new Error('项目已变化或队列已锁定，请重新核对。');
  }
  const summary = summarizeRequirement(requirement, version, state.tasks);
  if (!summary.needsJointReview || requirementEvidenceKey(summary.tasks) !== evidenceKey) throw new Error('执行结果已变化，请重新核对。');
  if (!window.confirm(`确认已人工联合验证「${version.original.slice(0, 80)}」v${version.version} 的全部验收标准？此操作只记录验收，不合并或推送代码。`)) return;
  version.jointReviews ??= [];
  version.jointReviews.push({ evidenceKey, confirmedAt: Date.now() });
  saveRequirementChanges();
}

function requirementElement(parent, tag, text, className = '') {
  const element = document.createElement(tag);
  element.className = className;
  element.textContent = text;
  parent.append(element);
  return element;
}

function requirementButton(parent, label, action) {
  const button = requirementElement(parent, 'button', label, 'rounded-lg border border-slate-700 px-3 py-2 text-sky-400');
  button.type = 'button';
  button.onclick = () => {
    try { action(); } catch (error) { showToast(error.message, 'amber'); }
  };
}

function editRequirement(requirement, initialText = '', onCreated) {
  const project = checkRequirementProject();
  const key = requirementDraftKey();
  const separate = key && requirementRunLocked();
  if (requirement && !project.requirements.includes(requirement)) throw new Error('项目或版本已变化，请重新打开。');
  const previous = requirement?.versions.at(-1) || { original: initialText, goal: '', scope: '', exclusions: '', acceptanceCriteria: [], plan: [] };
  const dialog = requirementElement(document.body, 'dialog', '', 'modal-surface m-auto max-w-2xl p-5 text-sm text-slate-200 space-y-3');
  dialog.id = 'requirementEditor';
  dialog.onclose = () => dialog.remove();
  requirementElement(dialog, 'strong', separate ? '另存独立草稿，运行结束后手动导入' : requirement ? `${requirement.title} · 另存为 v${previous.version + 1}` : '新建需求草稿');
  function field(label, value, rows = 2) {
    const wrapper = requirementElement(dialog, 'label', label, 'block text-slate-400');
    const input = requirementElement(wrapper, 'textarea', '', 'block w-full rounded-lg bg-obsidian-950 p-2 text-slate-200');
    input.rows = rows;
    input.maxLength = 100000;
    input.value = value;
    return input;
  }
  const original = field('需求原文（必填）', previous.original, 4);
  const source = field('来源', previous.source || requirement?.source || '手工录入', 1);
  const goal = field('目标', previous.goal);
  const scope = field('范围', previous.scope);
  const exclusions = field('不做事项', previous.exclusions);
  const structured = previous.plan.some(row => row.draft);
  const criteria = field('验收标准（每行一条，从 1 编号；JSON 计划另含各任务 acceptance）',
    (previous.sharedCriteria || previous.acceptanceCriteria).join('\n'), 3);
  const plan = field('可选：填写 JSON 任务数组，或手工拆单（每行一项）：任务 | 前置行号 | 风险 | 验收编号（逗号分隔，默认全部）',
    structured ? JSON.stringify(previous.plan.map(row => row.draft), null, 2) :
      previous.plan.map(row => [row.title, row.parent || '', row.risk, row.indexes.join(',')].join(' | ')).join('\n'), 5);
  plan.placeholder = '列表按状态筛选 | | 分页重置 | 1\n导出遵循筛选 | 1 | 参数一致性 | 2';
  const toolbar = requirementElement(dialog, 'div', '', 'flex flex-wrap gap-2 items-center');
  const file = requirementElement(toolbar, 'input', '', 'text-xs max-w-full');
  file.type = 'file';
  file.accept = '.md,.markdown,.json';
  file.setAttribute('aria-label', '本地导入 Markdown 或 JSON');
  const warning = requirementElement(dialog, 'p', '', 'text-amber-400');
  warning.setAttribute('role', 'status');
  function roleSelector(label, kind, selected) {
    const wrapper = requirementElement(dialog, 'label', label, 'block text-xs text-slate-400');
    const select = requirementElement(wrapper, 'select', '', 'block w-full rounded-lg bg-obsidian-950 border border-slate-700 p-2');
    requirementElement(select, 'option', '不选择角色').value = '';
    const roles = typeof aiTeam !== 'undefined' ? aiTeam.getRoles(kind) : [];
    for (const role of roles) requirementElement(select, 'option', `${role.name} v${role.version}`).value = role.id;
    select.value = selected || '';
    return select;
  }
  const planningRole = roleSelector('拆解角色（仅讨论与生成草稿）', 'plan', previous.planningRoleId);
  const executionRole = roleSelector('计划入队时的执行角色（独立授权）', 'execute', previous.executionRoleId);
  function ensureCurrent() {
    const current = checkRequirementProject();
    if (key !== requirementDraftKey() || (!(separate || (key && requirementRunLocked())) &&
      (current.requirements !== project.requirements || (requirement && requirement.versions.at(-1) !== previous)))) {
      throw new Error('项目或版本已变化，请重新打开。');
    }
  }
  function populatePlan(drafts) {
    const normalized = JSON.stringify(drafts, null, 2);
    if (normalized.length > plan.maxLength) throw new Error('计划超过 10 万字符，请分批导入。');
    plan.value = normalized;
    warning.textContent = `已生成 ${drafts.length} 项可编辑计划，请核对指令、范围与验收标准。尚未保存或入队。`;
  }
  function setBusy(busy) {
    for (const control of dialog.querySelectorAll('textarea, input, select, button')) control.disabled = busy;
  }
  file.onchange = async () => {
    const selected = file.files[0];
    if (!selected) return;
    file.value = '';
    try {
      if (!/\.(md|markdown|json)$/i.test(selected.name) || selected.size > 400000) throw new Error('请选择不超过 400 KB 的 Markdown 或 JSON 文件。');
      setBusy(true);
      const content = await selected.text();
      if (!dialog.open) return;
      ensureCurrent();
      if (/\.json$/i.test(selected.name)) JSON.parse(content);
      const drafts = requirementPlanner.parseDraft(content);
      if (plan.value.trim() && !window.confirm('用本地文件替换当前计划？原有需求原文将保留。')) return;
      populatePlan(drafts);
      if (!original.value.trim()) original.value = content;
      source.value = `本地文件 · ${selected.name}`;
    } catch (error) { warning.textContent = error.message; }
    finally { setBusy(false); }
  };
  if (!demoMode && !separate) {
    const defaults = getAiDefaults();
    requirementButton(toolbar, `${defaults.provider === 'codex' ? 'Codex' : 'Claude'} 拆解需求`, async () => {
      try {
        ensureCurrent();
        if (!original.value.trim()) throw new Error('请先填写需求原文。');
        if (requirementRunLocked()) throw new Error('请等待执行结束后再分析。');
        const requirements = [original.value, `目标：${goal.value}`, `范围：${scope.value}`, `不做事项：${exclusions.value}`, `验收标准：${criteria.value}`].join('\n');
        const selectedRole = typeof aiTeam !== 'undefined' && aiTeam.getRoles('plan').find(role => role.id === planningRole.value);
        const planningDefaults = selectedRole ? { provider: selectedRole.provider, model: selectedRole.model } : defaults;
        if (!requirementPlanner.confirmAnalysis(requirements, planningDefaults)) return;
        setBusy(true);
        warning.textContent = '正在拆解，关闭窗口不会取消已发送的请求。';
        const drafts = await desktop.generatePlan({ requirements, ...planningDefaults, confirmed: true,
          ...(selectedRole ? { repoPath: activeRepo.repoPath, roleId: selectedRole.id, roleVersion: selectedRole.version } : {}) });
        if (!dialog.open) return;
        ensureCurrent();
        populatePlan(requirementPlanner.parseDraft(JSON.stringify(drafts), true));
      } catch (error) { warning.textContent = error.message; }
      finally { setBusy(false); }
    });
  }
  requirementButton(dialog, '取消', () => dialog.close());
  requirementButton(dialog, separate ? '另存到独立草稿箱' : requirement ? '保存新版本，不入队' : '保存草稿，不入队', () => {
    try {
      ensureCurrent();
      if (!original.value.trim()) throw new Error('请填写需求原文。');
      const acceptanceCriteria = criteria.value.split('\n').map(line => line.trim()).filter(Boolean);
      const version = { version: (previous.version || 0) + 1, original: original.value, source: source.value.trim() || '手工录入', goal: goal.value, scope: scope.value,
        exclusions: exclusions.value, sharedCriteria: [...acceptanceCriteria], acceptanceCriteria, plan: parseRequirementPlan(plan.value, acceptanceCriteria), createdAt: Date.now(),
        ...(planningRole.value ? { planningRoleId: planningRole.value } : {}), ...(executionRole.value ? { executionRoleId: executionRole.value } : {}) };
      if (!requirement || separate || (key && requirementRunLocked())) {
        createRequirementDraft(original.value, requirement?.conversationId, version, separate);
        onCreated?.();
        return dialog.close();
      }
      previous.source ??= requirement.source;
      requirement.versions.push(version);
      requirement.source = version.source;
      requirement.title = version.original.trim().split('\n')[0].slice(0, 80);
      dialog.close();
      saveRequirementChanges();
    } catch (error) { warning.textContent = error.message; }
  });
  dialog.showModal();
}

function renderRequirementDelivery(parent, requirement, version) {
  const { tasks, missing, blocked, status, needsJointReview } = summarizeRequirement(requirement, version, state.tasks);
  const details = requirementElement(parent, 'details', '', 'space-y-2 break-words');
  details.open = version === requirement.versions.at(-1);
  const versionLabel = details.open ? '当前版本' : '历史版本';
  requirementElement(details, 'summary', `${versionLabel} v${version.version} · ${status} · ${tasks.length} 项已关联`, 'cursor-pointer text-sky-400');
  const line = text => requirementElement(details, 'p', text, 'whitespace-pre-wrap text-slate-400');
  if (version.source) line(`来源：${version.source}`);
  line(`原文：${version.original}\n目标：${version.goal || '未填写'}　范围：${version.scope || '未填写'}　不做：${version.exclusions || '未填写'}`);
  version.acceptanceCriteria.forEach((criterion, index) => {
    const linked = version.plan.flatMap((row, position) => row.indexes.includes(index + 1) ? [version.taskIds?.[position] || `计划 ${position + 1}`] : []);
    line(`验收 ${index + 1}：${criterion} → ${linked.join('、') || '未关联'}`);
  });
  version.plan.forEach((row, index) => {
    line(`${index + 1}. ${row.title} · 前置：${row.parent || '无'} · 风险：${row.risk || '未评估'} · 验收：${row.indexes.join('、') || '未指定'}`);
    const draft = row.draft;
    if (draft) line(`${draft.provider} · ${draft.model || '默认模型'} · ${draft.estimateMinutes} 分钟\n指令：${draft.prompt}\n范围：${draft.scope} ${draft.plannedFiles.join('、')}`);
    else {
      const defaults = getAiDefaults();
      line(`${defaults.provider} · ${defaults.model || 'CLI 默认模型'}`);
    }
  });
  if (details.open && version.plan.length && !version.taskIds) {
    requirementButton(details, `确认计划并加入${demoMode ? '演示' : '本地'}队列（不执行）`, () => enqueueRequirement(requirement, version));
  }
  if (missing.length) line(`缺少任务记录：${missing.join('、')}，未核实`);
  for (const task of blocked) line(`受阻 · ${task.id}：${task.reason || task.blockedReason || '请核对任务状态和必选检查'}`);
  if (tasks.length > 1 && status !== '已验收') line('当前结果尚未联合验证，单项通过不代表整体通过。');
  if (needsJointReview && !requirementRunLocked()) {
    const evidenceKey = requirementEvidenceKey(tasks);
    requirementButton(details, '确认已完成联合验收', () => confirmRequirementReview(requirement, version, evidenceKey));
  }
  for (const review of version.jointReviews || []) {
    line(`人工联合验收记录：${new Date(review.confirmedAt).toLocaleString()} · ${JSON.parse(review.evidenceKey).map(([identifier, commit]) => `${identifier} ${commit || '无提交号'}`).join('、')}`);
  }
  for (const task of tasks) {
    const result = requirementElement(details, 'details', '', 'rounded-lg bg-obsidian-950 p-3');
    requirementElement(result, 'summary', `${task.id} · ${task.title} · ${statusMeta[task.status]?.label || task.status} ${task.reason || ''}`, 'cursor-pointer');
    const checks = task.gateResults?.map(gate => `${gate.name}：${gate.status || '未核实'}`).join('、');
    requirementElement(result, 'p', [
      `提交：${task.commitSha || '未核实'}　Diff：${task.diffs?.map(diff => diff.file).join('、') || '未核实'}`,
      `模型自述：${task.aiSummary?.join('\n') || '未核实'}`,
      `自动检查：测试 ${task.verify?.test || '未核实'} · 差异 ${task.verify?.diffGuard || '未核实'} · 门禁 ${checks || '未核实'}`,
      `截图：${task.visual?.summary || '未核实'}　人工结论：${task.conclusion || '未记录'}`,
    ].join('\n'), 'whitespace-pre-wrap text-slate-400');
    if (triageStatuses.includes(task.status)) requirementButton(result, '打开任务交付', () => {
      state.triageFilter = 'all';
      state.selectedTriageId = task.id;
      state.selectedDiffFileIdx = 0;
      state.activeTab = 'triage';
      renderAll();
    });
  }
}

function renderRequirements() {
  const root = document.getElementById('requirementsContent');
  if (!root) return;
  let project, key;
  try {
    project = checkRequirementProject();
    key = requirementDraftKey();
  } catch (error) { root.textContent = error.message; return; }
  const panel = 'rounded-xl border border-slate-700 bg-obsidian-900 p-4 space-y-3 text-sm text-slate-200';
  const owner = key || project.requirements;
  const locked = key && requirementRunLocked();
  // 后台快照会替换整个项目对象，保持同仓输入框挂载，避免打断输入法。
  if (root.firstElementChild?.ownerKey !== owner) {
    root.replaceChildren();
    const entry = requirementElement(root, 'section', '', panel);
    entry.ownerKey = owner;
    requirementElement(entry, 'strong', `新建需求 · ${demoMode ? '演示项目' : '本地项目'}`);
    const input = requirementElement(entry, 'textarea', '', 'block w-full rounded-lg bg-obsidian-950 p-3');
    input.placeholder = '描述需求，例如：订单列表按状态筛选，导出也遵循筛选条件';
    input.maxLength = 100000;
    function ensureOwner() {
      const current = checkRequirementProject();
      if ((requirementDraftKey() || current.requirements) !== owner) throw new Error('项目已切换。');
    }
    requirementButton(entry, '填写详情 / 导入 Markdown、JSON / 拆单', () => {
      ensureOwner();
      editRequirement(null, input.value, () => { input.value = ''; });
    });
    requirementButton(entry, '保存需求草稿', () => {
      ensureOwner();
      createRequirementDraft(input.value);
      input.value = '';
    });
    requirementElement(root, 'div', '', 'space-y-4');
  }
  root.firstElementChild.lastElementChild.textContent = locked ? '另存到独立草稿箱' : '保存需求草稿';
  const list = root.lastElementChild;
  list.replaceChildren();
  if (key) {
    try {
      const copies = readRequirementCopies(key);
      if (locked || copies.length) {
        const box = requirementElement(list, 'section', '', panel);
        requirementElement(box, 'strong', `本仓独立草稿箱（${copies.length}）· 仅存本机，运行结束后手动导入，不入队`);
        for (const copy of copies) {
          const row = requirementElement(box, 'div', copy.title, 'break-words');
          if (!locked) requirementButton(row, '导入为新需求', () => {
            importRequirementCopy(key, copy.id).catch(error => showToast(error.message, 'amber'));
          });
        }
      }
    } catch (error) { requirementElement(list, 'p', `草稿箱读取失败：${error.message}`, 'text-amber-400'); }
  }
  for (const requirement of project.requirements) {
    const card = requirementElement(list, 'article', '', panel);
    card.dataset.requirementId = requirement.id;
    requirementElement(card, 'h3', requirement.title, 'font-semibold break-words');
    requirementElement(card, 'p', `${requirement.source} ${requirement.conversationId || ''}`, 'text-xs text-slate-400');
    requirementButton(card, locked ? '编辑并另存副本' : '编辑需求 / 手工拆单', () => editRequirement(requirement));
    for (const version of [...requirement.versions].reverse()) renderRequirementDelivery(card, requirement, version);
  }
}
