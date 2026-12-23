'use strict';

const taskExecutionDrafts = new Map();
const executionModes = { immediate: '立即执行', once: '指定时间', night: '夜间一次', daily: '每天', weekly: '每周' };

function getTaskExecutionDraft() {
  const path = activeRepo.repoPath;
  if (!taskExecutionDrafts.has(path)) {
    // null follows the queue until the user explicitly chooses a subset.
    taskExecutionDrafts.set(path, { selection: null, mode: 'immediate', date: '', night: '22:00', count: '1' });
  }
  return taskExecutionDrafts.get(path);
}

function isExecutionCandidate(task) {
  return task.status === 'queued' || task.status === 'cooling_down';
}

function selectConversationTasks(taskIds) {
  if (demoMode || !activeRepo || backgroundActive || activeSchedule || state.shiftActive || startingShift) return;
  const draft = getTaskExecutionDraft();
  draft.selection = new Set(state.tasks.filter(task => isExecutionCandidate(task) && taskIds.includes(task.id)).map(task => task.id));
  draft.mode = 'immediate';
}

function readTaskExecution() {
  if (demoMode || !activeRepo) throw new Error('请先选择真实项目');
  const { selection, mode, date, night, count } = getTaskExecutionDraft();
  const selected = state.tasks.filter(task => isExecutionCandidate(task) && (!selection || selection.has(task.id)));
  if (!selected.length) throw new Error('请至少选择一个排队或冷却中的任务');
  const selectedTaskIds = selected.map(task => task.id);
  const index = new Map(state.tasks.map(task => [task.id, task]));
  for (const task of selected) {
    for (const parent of localShift.dependencyIds(task)) {
      if (!selectedTaskIds.includes(parent) && !localShift.getQueueEligibility({ status: 'queued', dependsOn: parent }, index).ready) {
        throw new Error(`任务 ${task.id} 的前置任务 ${parent} 未就绪，请先选择或处理该前置任务`);
      }
    }
  }
  const error = localShift.checkDependencies(state.tasks.filter(task => !isExecutionCandidate(task) || selectedTaskIds.includes(task.id)));
  if (error) throw new Error(error);
  if (mode === 'immediate') return { selectedTaskIds, schedule: null };
  if (!Object.hasOwn(executionModes, mode)) throw new Error('请选择有效的执行方式');
  const startAt = mode === 'night' ? localShift.getDeadline(night) : Date.parse(date);
  if (!Number.isFinite(startAt) || startAt <= Date.now()) throw new Error('请设置有效且晚于当前时间的执行时间');
  const occurrences = ['daily', 'weekly'].includes(mode) ? Number(count) : 1;
  if (!Number.isInteger(occurrences) || occurrences < 1 || occurrences > 30) throw new Error('执行总次数必须为 1 至 30 的整数');
  return { selectedTaskIds, schedule: { mode, startAt, occurrences } };
}

function renderTaskExecution() {
  const panel = document.getElementById('taskExecutionPanel');
  if (!panel) return;
  panel.replaceChildren();
  panel.hidden = demoMode || !activeRepo;
  if (panel.hidden) return;

  const draft = getTaskExecutionDraft();
  const locked = Boolean(activeSchedule || backgroundActive || state.shiftActive || startingShift || switchingRepo ||
    localActionId || stoppingLocal || inFlight.size || loadFailed || lastSaveFailed);
  const candidates = state.tasks.filter(isExecutionCandidate);
  const selection = backgroundActive ? activeTaskSelection : draft.selection;
  const chosen = candidates.filter(task => !selection || selection.has(task.id));
  const index = new Map(state.tasks.map(task => [task.id, task]));
  const rowClass = 'flex flex-wrap items-center gap-3';
  const fieldClass = 'rounded-lg border border-slate-700 bg-obsidian-900 p-2 text-sm';

  function add(parent, tag, text = '', className = '') {
    const element = document.createElement(tag);
    element.className = className;
    element.textContent = text;
    parent.append(element);
    return element;
  }

  function button(parent, text, action, disabled = locked) {
    const control = add(parent, 'button', text, 'secondary-button');
    control.type = 'button';
    control.disabled = disabled;
    control.onclick = async () => {
      control.disabled = true;
      try { await action(); }
      catch (error) { showToast(redactSecrets(error.message), 'rose'); }
      finally { control.disabled = disabled; }
    };
  }

  const content = add(panel, 'section', '', 'p-3 space-y-3 text-xs border border-slate-700 rounded-lg');
  const header = add(content, 'div', '', rowClass);
  add(header, 'strong', `执行安排 · 已选 ${chosen.length}/${candidates.length}`);
  for (const selectAll of [true, false]) {
    button(header, selectAll ? '全选' : '清空选择', () => {
      draft.selection = selectAll ? null : new Set();
      renderTaskExecution();
    });
  }
  button(header, '恢复中心', showRecoveryCenter);
  const timing = add(content, 'div', '', rowClass);
  if (activeSchedule) {
    const { mode, nextAt, remaining, paused } = activeSchedule;
    add(timing, 'strong', `${executionModes[mode]} · ${paused ? '已暂停' : '等待执行'} · 下次 ${new Date(nextAt).toLocaleString()} · 剩余 ${remaining} 次`);
    button(timing, paused ? '恢复计划' : '暂停计划', () => desktop.controlSchedule(paused ? 'resume' : 'pause'), false);
    button(timing, '取消计划', () => desktop.controlSchedule('cancel'), false);
  } else if (backgroundActive || state.shiftActive) {
    add(timing, 'span', '批次执行中，队列及执行设置已锁定。');
  } else {
    const mode = add(add(timing, 'label', '执行方式 '), 'select', '', fieldClass);
    for (const [value, label] of Object.entries(executionModes)) add(mode, 'option', label).value = value;
    mode.value = draft.mode;
    mode.disabled = locked;
    mode.onchange = () => { draft.mode = mode.value; renderTaskExecution(); };
    function input(label, type, key) {
      const field = add(add(timing, 'label', label), 'input', '', fieldClass);
      field.type = type;
      field.value = draft[key];
      field.disabled = locked;
      field.oninput = () => { draft[key] = field.value; };
      return field;
    }
    if (draft.mode === 'night') input('下一次 ', 'time', 'night');
    else if (draft.mode !== 'immediate') input('首次执行 ', 'datetime-local', 'date');
    if (['daily', 'weekly'].includes(draft.mode)) Object.assign(input('总次数 ', 'number', 'count'), { min: '1', max: '30', step: '1' });
  }
  if (activeSchedule || draft.mode !== 'immediate') add(content, 'p', '按本机时间执行，等待期间锁定队列和配置。请保持应用运行，退出或错过时间将终止计划，不自动补跑。周期计划最多 30 次，后续轮次创建独立任务。', 'text-amber-300');
  if (activeSchedule && activeTaskSelection) add(content, 'p', `计划任务：${[...activeTaskSelection].join('、')}`);

  const list = add(content, 'div', '', 'space-y-2 overflow-y-auto max-h-96');
  for (const task of state.tasks) {
    const candidate = isExecutionCandidate(task);
    const running = inFlight.has(task.id);
    const review = ['ready_for_review', 'needs_human', 'budget_halted'].includes(task.status);
    if (!candidate && !running && !review) continue;
    const entry = add(list, 'div', '', 'break-words border border-slate-700 rounded-lg p-2');
    const row = add(entry, 'div', '', rowClass);
    const title = add(row, 'label');
    if (candidate) {
      const checkbox = add(title, 'input');
      checkbox.type = 'checkbox';
      checkbox.disabled = locked;
      checkbox.checked = chosen.includes(task);
      checkbox.onchange = () => {
        draft.selection ??= new Set(chosen.map(item => item.id));
        if (checkbox.checked) draft.selection.add(task.id);
        else draft.selection.delete(task.id);
        renderTaskExecution();
      };
    }
    add(title, 'span', ` ${task.id} · ${task.title}`);
    add(row, 'span', [statusMeta[task.status]?.label || task.status, task.checkpoint, task.attempt && `第 ${task.attempt} 次尝试`].filter(Boolean).join(' · '));
    if (running) button(row, '停止此任务', () => desktop.stopTask(task.id), stoppingLocal);
    if (task.teamMerge && (backgroundActive || state.shiftActive) && (candidate || running)) {
      button(row, '停止此团队', () => desktop.stopTask(task.id), stoppingLocal);
    }
    if (review) button(row, task.status === 'ready_for_review' ? '验收 / 打回' : '人工处理 / 重试', () => {
      state.activeTab = 'triage';
      state.triageFilter = 'all';
      state.selectedTriageId = task.id;
      renderAll();
    });
    const source = [task.requirementId && `需求 ${task.requirementId}`, task.conversationId && `对话 ${task.conversationId}`].filter(Boolean);
    const dependencies = localShift.dependencyIds(task);
    add(entry, 'p', `来源：${source.join(' · ') || '快速任务'} · 依赖：${dependencies.join('、') || '无'}`, 'text-slate-400');
    if (candidate) {
      if (task.status === 'cooling_down' && task.cooldownUntil > Date.now()) add(entry, 'p', `冷却至 ${new Date(task.cooldownUntil).toLocaleString()}`, 'text-amber-300');
      for (const parent of dependencies) {
        if (localShift.getQueueEligibility({ status: 'queued', dependsOn: parent }, index).ready) continue;
        const dependency = index.get(parent);
        const reason = !dependency ? '不存在' : isExecutionCandidate(dependency) && !chosen.includes(dependency) ? '未选中' : '尚无可用提交';
        add(entry, 'p', `阻塞：前置任务 ${parent} ${reason}`, 'text-amber-300');
      }
    }
    if (task.reason) add(entry, 'p', redactSecrets(task.reason), 'text-amber-300');
  }
}
