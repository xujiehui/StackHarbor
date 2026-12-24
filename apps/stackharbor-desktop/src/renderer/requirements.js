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
    ...(conversationId && Number.isInteger(fields.conversationMessageIndex) ? { conversationMessageIndex: fields.conversationMessageIndex } : {}),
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

// Preserve only delivery evidence, never a runnable task, worktree, command, session or raw CLI output.
function archiveRequirementTasks(workbench, removed) {
  const changes = new Map();
  for (const task of removed) {
    if (!task.requirementId || !['approved', 'merged', 'published', 'discarded'].includes(task.status)) continue;
    const requirement = workbench?.requirements?.find(item => item.id === task.requirementId);
    const version = requirement?.versions?.find(item => item.version === task.requirementVersion);
    if (!version) continue;
    if (!changes.has(version)) changes.set(version, version.archivedDeliveries);
    const record = { archivedDelivery: true };
    for (const field of ['id', 'title', 'status', 'commitSha', 'attempt', 'shiftStartedAt', 'reason', 'conclusion', 'risk',
      'requirementId', 'requirementVersion', 'verify', 'aiSummary', 'acceptanceCriteria']) {
      if (Object.hasOwn(task, field)) record[field] = task[field];
    }
    record.diffs = (task.diffs || []).map(({ file, adds, dels }) => ({ file, adds, dels }));
    record.runs = (task.runs || []).map(({ id, status, shiftStartedAt, startedAt, finishedAt, failureKind, commitSha, reason }) =>
      ({ id, status, shiftStartedAt, startedAt, finishedAt, failureKind, commitSha, reason }));
    record.gateResults = (task.gateResults || []).map(({ name, status, required, passed }) => ({ name, status, required, passed }));
    if (task.visual) record.visual = { summary: task.visual.summary, screenshots: task.visual.screenshots || [] };
    const updated = (version.archivedDeliveries || []).filter(item => item.id !== task.id);
    version.archivedDeliveries = [...updated, redactReport(record)];
  }
  return () => {
    for (const [version, previous] of changes) {
      if (previous === undefined) delete version.archivedDeliveries;
      else version.archivedDeliveries = previous;
    }
  };
}

function requirementMarkdown(requirement, version, queue, projectName) {
  const { tasks, missing, status } = summarizeRequirement(requirement, version, queue);
  const safe = value => reviewTools.redact(value ?? '').replace(/\s+/g, ' ').trim()
    .replace(/[\\`*_{}[\]()<>|~&#!]/g, '\\$&') || '未记录';
  const date = value => Number.isFinite(value) ? new Date(value).toISOString() : '未记录';
  const lines = [`# ${safe(requirement.title)} · v${version.version}`, '',
    `项目 · ${safe(projectName)}`, `需求 · ${safe(requirement.id)}`, `交付状态 · ${safe(status)}`,
    `来源 · ${safe(version.source || requirement.source)}`, `目标 · ${safe(version.goal || version.original)}`,
    `范围 · ${safe(version.scope)}`, `不做事项 · ${safe(version.exclusions)}`, '', '## 验收标准', ''];
  version.acceptanceCriteria.forEach((text, i) => {
    const ids = version.plan.flatMap((row, j) => row.indexes.includes(i + 1) ? [version.taskIds?.[j] || `计划 ${j+1}`] : []);
    lines.push(`- ${i + 1}. ${safe(text)} · ${safe(ids.join('、') || '未关联')}`);
  });
  if (!version.acceptanceCriteria.length) lines.push('尚未填写验收标准。');
  if (missing.length) lines.push('', `缺少记录，未核实 · ${safe(missing.join('、'))}`);
  if (tasks.length > 1 && status !== '已验收') lines.push('', '本版尚未完成联合验证。');
  for (const review of version.jointReviews || []) {
    lines.push('', `联合验收 · ${date(review.confirmedAt)} · ${review.evidenceKey === requirementEvidenceKey(tasks) ? '匹配当前结果' : '旧记录，不能沿用'}`);
  }
  for (const task of tasks) {
    const checks = (task.gateResults || []).map(g => `${g.name} ${g.status || '未核实'}`).join('、');
    const pending = ['queued', 'running', 'verifying', 'cooling_down'].includes(task.status);
    lines.push('', `## ${safe(task.id)} · ${safe(task.title)}`, '',
      `- 状态 · ${safe(statusMeta[task.status]?.label || task.status)}${task.archivedDelivery ? '（队列已清理）' : ''}`,
      `- 当前批次 · ${date(task.shiftStartedAt)}`, `- 风险或阻塞 · ${safe(task.reason || task.risk)}`);
    if (pending) lines.push('- 当前结果尚未确定，前次证据不能作为本次验收依据。');
    else lines.push(`- 提交 · ${safe(task.commitSha || '未核实')}`,
      `- 差异文件 · ${safe(task.diffs?.map(diff => diff.file).join('、') || '未核实')}`,
      `- 模型自述 · ${safe(task.aiSummary?.join(' '))}`,
      `- 自动检查 · 测试 ${safe(task.verify?.test)}，差异 ${safe(task.verify?.diffGuard)}，门禁 ${safe(checks || '未核实')}`,
      `- 视觉检查 · ${safe(task.visual?.summary || '未核实')}`,
      `- 截图引用 · ${safe(task.visual?.screenshots?.join('、') || '缺失')}`,
      `- 人工结论 · ${safe(task.conclusion)}`);
    for (const run of task.runs || []) {
      lines.push(`- 执行 ${safe(run.id)} · ${date(run.startedAt)} · ${safe(run.status)} · ${safe(run.reason || run.commitSha || run.failureKind)}`);
    }
  }
  return lines.join('\n') + '\n';
}

function downloadRequirement(requirement, version) {
  if (!checkRequirementProject().requirements.includes(requirement) || !requirement.versions.includes(version)) throw new Error('需求已变化，请重新打开。');
  const content = requirementMarkdown(requirement, version, state.tasks, activeRepo?.name || '演示项目');
  const anchor = document.createElement('a');
  anchor.download = `${requirement.id.replace(/[^\w-]/g, '_')}-v${version.version}.md`;
  anchor.href = URL.createObjectURL(new Blob([content], { type: 'text/markdown;charset=utf-8' }));
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(anchor.href), 10000);
}

function summarizeRequirement(requirement, version, queue) {
  const tasks = queue.filter(task => task.requirementId === requirement.id && task.requirementVersion === version.version);
  const present = new Set(tasks.map(task => task.id));
  for (const record of version.archivedDeliveries || []) {
    if (record.requirementId === requirement.id && record.requirementVersion === version.version && !present.has(record.id)) {
      tasks.push(record);
      present.add(record.id);
    }
  }
  const missing = (version.taskIds || []).filter(id => !tasks.some(task => task.id === id));
  const blocked = tasks.filter(task => {
    // A retry retains the previous attempt's checks until new results arrive.
    if (['queued', 'running', 'verifying', 'cooling_down'].includes(task.status)) return false;
    return ['needs_human', 'budget_halted', 'discarded', 'failed', 'blocked', 'canceled'].includes(task.status)
      || Object.values(task.verify || {}).some(result => ['fail', 'failed'].includes(result))
      || task.gateResults?.some(gate => gate.required !== false && (gate.passed === false || ['failed', 'fail', 'unknown'].includes(gate.status)));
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
  const button = requirementElement(parent, 'button', label, 'harbor-requirement-button');
  button.type = 'button';
  button.onclick = () => {
    try { action(); } catch (error) { showToast(error.message, 'amber'); }
  };
  return button;
}

function editRequirement(requirement, initialText = '', onCreated) {
  const project = checkRequirementProject();
  const key = requirementDraftKey();
  const separate = key && requirementRunLocked();
  if (requirement && !project.requirements.includes(requirement)) throw new Error('项目或版本已变化，请重新打开。');
  const previous = requirement?.versions.at(-1) || { original: initialText, goal: '', scope: '', exclusions: '', acceptanceCriteria: [], plan: [] };
  const dialog = requirementElement(document.body, 'dialog', '', 'modal-surface harbor-requirement-dialog harbor-requirement-editor');
  dialog.id = 'requirementEditor';
  dialog.onclose = () => dialog.remove();
  requirementElement(dialog, 'strong', separate ? '另存独立草稿，运行结束后手动导入' : requirement ? `${requirement.title} · 另存为 v${previous.version + 1}` : '新建需求', 'harbor-requirement-dialog-title');
  requirementElement(dialog, 'p', `目标项目 · ${activeRepo?.name || (demoMode ? '演示项目' : '本地项目')}。保存与入队均不会自动执行。`, 'harbor-requirement-dialog-subtitle');
  function field(label, value, rows = 2) {
    const wrapper = requirementElement(dialog, 'label', label, 'harbor-requirement-field');
    const input = requirementElement(wrapper, 'textarea', '', 'harbor-requirement-input');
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
  const toolbar = requirementElement(dialog, 'div', '', 'harbor-requirement-import-toolbar');
  const file = requirementElement(toolbar, 'input', '', 'text-xs max-w-full');
  file.type = 'file';
  file.accept = '.md,.markdown,.json';
  file.setAttribute('aria-label', '本地导入 Markdown 或 JSON');
  const warning = requirementElement(dialog, 'p', '', 'harbor-requirement-warning');
  warning.setAttribute('role', 'status');
  function roleSelector(label, kind, selected) {
    const wrapper = requirementElement(dialog, 'label', label, 'harbor-requirement-field');
    const select = requirementElement(wrapper, 'select', '', 'harbor-requirement-input');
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
  if (typeof externalTasks !== 'undefined') {
    const panel = requirementElement(dialog, 'details', '', 'harbor-external');
    original.parentElement.before(panel);
    requirementElement(panel, 'summary', '导入外部任务 · 只读');
    const box = requirementElement(panel, 'div', '', 'harbor-external-fields');
    const input = (label, tag = 'input') => {
      const wrapper = requirementElement(box, 'label', label, 'harbor-requirement-field');
      return requirementElement(wrapper, tag, '', 'harbor-requirement-input');
    };
    const provider = input('来源平台', 'select');
    for (const name of externalTasks.sources) requirementElement(provider, 'option', name).value = name;
    const localFile = input('授权导出文件');
    localFile.type = 'file';
    localFile.accept = '.json,.csv,.tsv,.txt';
    const paste = input('或粘贴导出内容', 'textarea');
    paste.rows = 3;
    paste.maxLength = 100000;
    paste.placeholder = 'JSON、CSV、从表格复制的列，或首行标题和正文。表头可用「标题、描述、验收标准」。';
    const notice = requirementElement(panel, 'p', '', 'harbor-requirement-warning');
    notice.setAttribute('role', 'status');
    function applyDrafts(entries, label) {
      ensureCurrent();
      if (!dialog.open) return;
      const unique = externalTasks.unseen(entries, project.requirements, requirement, label);
      if (!unique.length) throw new Error('这些任务已经导入本项目。请打开已有需求编辑或另存新版本。');
      const validated = requirementPlanner.parseDraft(JSON.stringify(unique));
      if (plan.value.trim() && !window.confirm('是否用外部任务替换当前计划？已有需求原文将保留。')) return;
      populatePlan(validated);
      if (!original.value.trim()) original.value = validated.length === 1 ? validated[0].title : `${provider.value} · ${validated.length} 项外部需求`;
      source.value = label;
      warning.textContent = `已生成 ${validated.length} 项计划，未入队。请逐项核对外部指令和验收标准，删除不可信内容。`;
      if (unique.length < entries.length) warning.textContent += ` 已跳过 ${entries.length - unique.length} 条重复记录。`;
      notice.textContent = warning.textContent;
      queueMicrotask(() => { if (dialog.open) plan.focus(); });
    }
    const convert = requirementButton(panel, '从文件或粘贴内容生成草稿', async () => {
      const selected = localFile.files?.[0];
      try {
        if (selected && paste.value.trim()) throw new Error('请只选择文件或粘贴内容中的一种。');
        if (selected && (selected.size > 400000 || !/\.(json|csv|tsv|txt)$/i.test(selected.name))) throw new Error('请选择 400 KB 以内的 JSON、CSV、TSV 或 TXT 文件。');
        setBusy(true);
        const content = selected ? await selected.text() : paste.value;
        applyDrafts(externalTasks.fromFile(provider.value, content), `${provider.value} · ${selected ? redactSecrets(selected.name) : '粘贴导入'}`);
      } catch (error) { notice.textContent = error.message; }
      finally { setBusy(false); }
    });
    convert.dataset.importLocal = '';
    if (!demoMode && !separate && typeof desktop !== 'undefined' && typeof desktop?.readExternal === 'function') {
      const link = input('在线读取链接');
      link.type = 'url';
      link.maxLength = 2048;
      link.autocomplete = 'off';
      const token = input('本次访问令牌');
      token.type = 'password';
      token.maxLength = 512;
      token.autocomplete = 'off';
      const fetchButton = requirementButton(panel, '确认后在线读取', async () => {
        try {
          ensureCurrent();
          if (requirementRunLocked()) throw new Error('请在任务结束后再获取。');
          const target = externalTasks.endpoint(provider.value, link.value.trim());
          const request = { source: provider.value, link: target.link, token: token.value };
          token.value = '';
          setBusy(true);
          notice.textContent = '等待读取授权…';
          const result = await desktop.readExternal(request);
          if (!dialog.open) return;
          if (result.canceled) { notice.textContent = '已取消读取。'; return; }
          if (result.error) throw new Error(result.error);
          applyDrafts(result.drafts, result.link);
        } catch (error) { notice.textContent = redactSecrets(error.message); }
        finally { setBusy(false); token.value = ''; }
      });
      fetchButton.dataset.importOnline = '';
      provider.onchange = () => {
        const github = provider.value === 'GitHub';
        const enabled = github || provider.value === 'Figma';
        link.parentElement.hidden = token.parentElement.hidden = fetchButton.hidden = !enabled;
        token.value = link.value = '';
        link.placeholder = github ? 'https://github.com/owner/repo/issues/123' : 'Figma 节点分享链接，含 node-id';
        token.placeholder = github ? '公开 Issue 可留空，私有仓库需只读权限' : 'Figma 个人令牌，仅需文件内容读取权限';
        notice.textContent = enabled ? '在线读取前会弹出确认框。令牌只用于本次请求，不保存到项目。' : '仅使用已授权的本地导出或粘贴内容。';
      };
      provider.onchange();
      dialog.addEventListener('close', () => { token.value = ''; });
    }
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
  const saveButton = requirementButton(dialog, separate ? '另存到独立草稿箱' : requirement ? '保存新版本，不入队' : '保存草稿，不入队', () => {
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
  saveButton.className += ' is-primary';
  dialog.showModal();
}

function renderRequirementDelivery(parent, requirement, version) {
  const { tasks, missing, blocked, status, needsJointReview } = summarizeRequirement(requirement, version, state.tasks);
  const details = requirementElement(parent, 'details', '', 'space-y-2 break-words');
  details.open = version === requirement.versions.at(-1);
  const versionLabel = details.open ? '当前版本' : '历史版本';
  requirementElement(details, 'summary', `${versionLabel} v${version.version} · ${status} · ${tasks.length} 项已关联`, 'cursor-pointer text-sky-400');
  const line = text => requirementElement(details, 'p', text, 'whitespace-pre-wrap text-slate-400');
  requirementButton(details, '导出此版本交付报告', () => downloadRequirement(requirement, version));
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
    if (task.archivedDelivery) requirementElement(result, 'p', '已清理队列记录，仅保留交付摘要。原始证据可在对应批次的历史报告中查找。');
    else if (triageStatuses.includes(task.status)) requirementButton(result, '打开任务交付', () => {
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
  const owner = key || project.requirements;
  const locked = key && requirementRunLocked();
  const sessions = renderRequirements.sessions ??= new Map();
  if (!sessions.has(owner)) sessions.set(owner, { filter: 'all', search: '' });
  const session = sessions.get(owner);
  // 后台快照会替换整个项目对象，保持同仓输入框挂载，避免打断输入法。
  if (root.firstElementChild?.ownerKey !== owner) {
    root.replaceChildren();
    const entry = requirementElement(root, 'section', '', 'harbor-requirement-entry');
    entry.ownerKey = owner;
    entry.dataset.composing = 'false';
    const heading = requirementElement(entry, 'div', '', 'harbor-requirement-heading view-intro');
    requirementElement(heading, 'h1', '需求中心');
    const actions = requirementElement(heading, 'div', '', 'harbor-requirement-actions');
    const input = requirementElement(entry, 'textarea', '', 'harbor-requirement-quick-input');
    input.placeholder = '用一句话描述目标，补充背景、范围和验收标准…';
    input.setAttribute('aria-label', '需求原文');
    input.rows = 4;
    input.maxLength = 100000;
    function ensureOwner() {
      const current = checkRequirementProject();
      if ((requirementDraftKey() || current.requirements) !== owner) throw new Error('项目已切换。');
    }
    function openEditor() {
      ensureOwner();
      editRequirement(null, input.value, () => {
        input.value = '';
        entry.dataset.composing = 'false';
      });
    }
    const importButton = requirementButton(actions, '导入需求', openEditor);
    const importIcon = requirementElement(importButton, 'i', '');
    importIcon.setAttribute('data-lucide', 'upload');
    importIcon.setAttribute('aria-hidden', 'true');
    const createButton = requirementButton(actions, '新建需求', openEditor);
    createButton.className += ' is-primary';
    const createIcon = requirementElement(createButton, 'i', '');
    createIcon.setAttribute('data-lucide', 'plus');
    createIcon.setAttribute('aria-hidden', 'true');
    const detailsButton = requirementButton(entry, '填写详情 / 导入外部任务或文件 / 拆单', openEditor);
    detailsButton.className += ' harbor-requirement-quick-details';
    const saveButton = requirementButton(entry, '保存需求草稿', () => {
      ensureOwner();
      createRequirementDraft(input.value);
      input.value = '';
      entry.dataset.composing = 'false';
    });
    saveButton.className += ' harbor-requirement-quick-save';
    requirementElement(root, 'div', '', 'harbor-requirements-browser');
  }
  root.firstElementChild.lastElementChild.textContent = locked ? '另存到独立草稿箱' : '保存需求草稿';
  const list = root.lastElementChild;
  const openRequirementId = list.querySelector?.('.harbor-requirement-detail-dialog[open]')?.dataset.requirementId;
  list.replaceChildren();
  const tabs = requirementElement(list, 'div', '', 'harbor-requirement-tabs');
  tabs.setAttribute('role', 'tablist');
  tabs.setAttribute('aria-label', '需求状态');
  for (const [filter, label] of [['all', '全部需求'], ['draft', '草稿'], ['pending', '待确认'], ['decomposed', '已拆解'], ['copies', '草稿箱']]) {
    const tab = requirementButton(tabs, label, () => {
      session.filter = filter;
      renderRequirements();
    });
    tab.className = `harbor-requirement-tab${session.filter === filter ? ' is-active' : ''}`;
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-selected', String(session.filter === filter));
    tab.dataset.requirementFilter = filter;
  }
  const panel = requirementElement(list, 'section', '', 'harbor-requirement-list');
  const listHeading = requirementElement(panel, 'div', '', 'harbor-requirement-list-heading');
  const listTitle = requirementElement(listHeading, 'h2', session.filter === 'copies' ? '独立草稿箱' : '需求列表');
  const count = requirementElement(listTitle, 'span', '', 'harbor-requirement-count');
  const search = requirementElement(listHeading, 'input', '', 'harbor-requirement-search');
  search.type = 'search';
  search.value = session.search;
  search.placeholder = '搜索需求…';
  search.setAttribute('aria-label', '搜索需求');
  search.hidden = !session.searchOpen;
  const searchButton = requirementButton(listHeading, '', () => {
    session.searchOpen = !session.searchOpen;
    search.hidden = !session.searchOpen;
    if (session.searchOpen) search.focus?.();
  });
  searchButton.className = 'harbor-requirement-search-button';
  searchButton.setAttribute('aria-label', '搜索需求');
  const searchIcon = requirementElement(searchButton, 'i', '');
  searchIcon.setAttribute('data-lucide', 'search');
  searchIcon.setAttribute('aria-hidden', 'true');
  const quickButton = requirementButton(listHeading, '', () => {
    const entry = root.firstElementChild;
    entry.dataset.composing = entry.dataset.composing === 'true' ? 'false' : 'true';
    if (entry.dataset.composing === 'true') entry.querySelector?.('textarea')?.focus();
  });
  quickButton.className = 'harbor-requirement-search-button';
  quickButton.setAttribute('aria-label', '展开或收起快速录入');
  quickButton.title = '快速录入';
  const quickIcon = requirementElement(quickButton, 'i', '');
  quickIcon.setAttribute('data-lucide', 'plus');
  quickIcon.setAttribute('aria-hidden', 'true');
  const entries = [];
  if (key) {
    try {
      const copies = readRequirementCopies(key);
      if ((session.filter === 'all' || session.filter === 'copies') && (locked || copies.length)) {
        const box = requirementElement(panel, 'section', '', 'harbor-requirement-draft-box');
        requirementElement(box, 'p', `本仓独立草稿箱（${copies.length}）· 仅存本机，运行结束后手动导入，不入队`, 'harbor-requirement-draft-note');
        for (const copy of copies) {
          const row = requirementElement(box, 'div', '', 'harbor-requirement-copy-row');
          requirementElement(row, 'span', copy.title);
          entries.push({ row, title: copy.title });
          if (!locked) requirementButton(row, '导入为新需求', () => {
            importRequirementCopy(key, copy.id).catch(error => showToast(error.message, 'amber'));
          });
        }
      }
    } catch (error) { requirementElement(panel, 'p', `草稿箱读取失败：${error.message}`, 'harbor-requirement-warning'); }
  }
  for (const requirement of project.requirements) {
    const latest = requirement.versions.at(-1);
    const category = latest.taskIds ? 'decomposed' : latest.plan.length ? 'pending' : 'draft';
    if (session.filter !== 'all' && session.filter !== category) continue;
    const summary = summarizeRequirement(requirement, latest, state.tasks);
    const card = requirementElement(panel, 'article', '', 'harbor-requirement-row');
    card.dataset.requirementId = requirement.id;
    entries.push({ row: card, title: `${requirement.title} ${requirement.id} ${requirement.source}` });
    const editButton = requirementButton(card, '编辑', () => editRequirement(requirement));
    editButton.className = 'harbor-requirement-row-edit';
    editButton.setAttribute('aria-label', `${locked ? '编辑并另存副本' : '编辑需求 / 手工拆单'}：${requirement.title}`);
    const dialog = requirementElement(card, 'dialog', '', 'modal-surface harbor-requirement-dialog harbor-requirement-detail-dialog');
    dialog.dataset.requirementId = requirement.id;
    dialog.setAttribute('aria-label', `需求详情：${requirement.title}`);
    requirementElement(dialog, 'h2', requirement.title, 'harbor-requirement-dialog-title');
    requirementElement(dialog, 'p', `${requirement.id} · ${requirement.source}${requirement.conversationId ? ' · 来自 AI 对话' : ''}`, 'harbor-requirement-dialog-subtitle');
    for (const version of [...requirement.versions].reverse()) renderRequirementDelivery(dialog, requirement, version);
    requirementButton(dialog, '关闭', () => dialog.close());
    const dialogEdit = requirementButton(dialog, locked ? '编辑并另存副本' : '编辑需求 / 手工拆单', () => {
      dialog.close();
      editRequirement(requirement);
    });
    dialogEdit.className += ' is-primary';
    const openButton = requirementButton(card, '', () => dialog.showModal());
    openButton.className = 'harbor-requirement-row-main';
    openButton.dataset.requirementOpen = requirement.id;
    const icon = requirementElement(openButton, 'i', '');
    icon.setAttribute('data-lucide', 'file-text');
    icon.setAttribute('aria-hidden', 'true');
    const copy = requirementElement(openButton, 'span', '', 'harbor-requirement-row-copy');
    requirementElement(copy, 'span', requirement.title, 'harbor-requirement-row-title');
    requirementElement(copy, 'span', `${requirement.id} · ${requirement.source} · v${latest.version} · ${summary.tasks.length} 项任务`, 'harbor-requirement-row-meta');
    const statusClass = summary.status === '受阻' ? 'blocked' : summary.status === '已验收' ? 'done' : category;
    requirementElement(openButton, 'span', summary.status, `harbor-requirement-status is-${statusClass}`);
    const chevron = requirementElement(openButton, 'i', '');
    chevron.setAttribute('data-lucide', 'chevron-right');
    chevron.setAttribute('aria-hidden', 'true');
    if (openRequirementId === requirement.id) dialog.showModal();
  }
  const empty = requirementElement(panel, 'div', '', 'harbor-requirement-empty');
  requirementElement(empty, 'h3', '没有符合条件的需求');
  requirementElement(empty, 'p', '可以新建需求，或从 AI 对话整理目标。');
  requirementButton(empty, '新建需求', () => editRequirement(null));
  function filterEntries() {
    const query = session.search.trim().toLowerCase();
    let visibleCount = 0;
    for (const entry of entries) {
      entry.row.hidden = Boolean(query && !String(entry.title).toLowerCase().includes(query));
      if (!entry.row.hidden) visibleCount++;
    }
    count.textContent = String(visibleCount);
    empty.hidden = visibleCount > 0;
  }
  search.oninput = () => {
    session.search = search.value;
    filterEntries();
  };
  filterEntries();
  if (typeof window !== 'undefined' && window.lucide?.createIcons) window.lucide.createIcons({ attrs: { 'aria-hidden': 'true' } });
}
