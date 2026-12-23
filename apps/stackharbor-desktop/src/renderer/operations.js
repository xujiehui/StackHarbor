'use strict';

let resourceLimit = 0;
let nextSampleAt = 0;
let protectionGeneration = 0;
let offlineSince = 0;
let reconnectAttempts = 0;

function getPreflightCommands(tasks) {
  const commands = state.gates?.length ? state.gates.map(stage => stage.command) : tasks.map(task => task.verifyCmd || state.verifyCmd);
  return [...new Set(commands)].join('\n');
}

function resetRunProtection() {
  protectionGeneration++;
  resourceLimit = nextSampleAt = offlineSince = reconnectAttempts = 0;
  document.getElementById('resourceNotice').hidden = true;
}

function showResourceNotice(message) {
  const notice = document.getElementById('resourceNotice');
  notice.hidden = !message;
  notice.textContent = message;
}

function allowResourceDispatch(now) {
  if (!inFlight.size && !state.tasks.some(task => ['queued', 'cooling_down'].includes(task.status))) return true;
  if (!navigator.onLine) {
    if (!offlineSince) {
      offlineSince = now;
      nextSampleAt = 0;
      protectionGeneration++;
    }
    resourceLimit = 0;
    showResourceNotice('设备离线，暂停分发新任务。在途任务不会自动重跑。');
    if (!inFlight.size && now - offlineSince >= 30 * 60000) finishLocalShift('离线超过 30 分钟，已保留队列。');
    return false;
  }
  if (now >= nextSampleAt) {
    nextSampleAt = Infinity;
    sampleDispatchConditions(protectionGeneration);
  }
  return resourceLimit > 0;
}

async function sampleDispatchConditions(generation) {
  try {
    if (offlineSince) {
      const waiting = state.tasks.filter(task => ['queued', 'cooling_down'].includes(task.status));
      if (!waiting.length || inFlight.size) return;
      const providers = [...new Set(waiting.map(task => task.provider))];
      const check = await desktop.checkConnection({ ...activeRepo, verifyCmd: getPreflightCommands(waiting), providers });
      if (generation !== protectionGeneration || !navigator.onLine) return;
      if (check.errors.length || check.warnings.length) throw new Error([...check.errors, ...check.warnings].join('；'));
      const snapshot = await desktop.loadState();
      if (generation !== protectionGeneration || !navigator.onLine) return;
      const savedQueue = snapshot?.repositories?.[activeRepo.repoPath]?.queue;
      const savedTasks = new Map(savedQueue?.tasks.map(task => [task.id, task]));
      if (!savedQueue?.shiftActive || savedQueue.shiftStartedAt !== state.shiftStartedAt || waiting.some(task => {
        const saved = savedTasks.get(task.id);
        return saved?.status !== task.status || saved.attempt !== task.attempt;
      })) throw new Error('恢复时队列与已保存的执行记录不一致，暂停分发任务');
      offlineSince = 0;
    }
    const sample = await desktop.sampleResources();
    if (generation !== protectionGeneration || !navigator.onLine || offlineSince) return;
    resourceLimit = sample.limit;
    reconnectAttempts = 0;
    nextSampleAt = Date.now() + 15000;
    showResourceNotice(sample.limit < state.maxConcurrency ? `${sample.reason} · 当前并发上限 ${sample.limit}` : '');
    if (resourceLimit) tickLocalShift();
  } catch (error) {
    if (generation !== protectionGeneration) return;
    resourceLimit = 0;
    reconnectAttempts++;
    if (reconnectAttempts >= 5) {
      pausedByUser = true;
      reconnectAttempts = 0;
    }
    nextSampleAt = Date.now() + 5000 * (2 ** reconnectAttempts);
    showResourceNotice(`${redactSecrets(error.message)} · ${pausedByUser ? '请检查后从菜单栏恢复' : '等待复查'}`);
  } finally {
    if (generation === protectionGeneration && nextSampleAt === Infinity) nextSampleAt = 0;
  }
}

function renderGateEvidence(task, container) {
  if (!task.gateResults?.length) return;
  const details = document.createElement('details');
  details.className = 'p-3 text-xs';
  const summary = document.createElement('summary');
  summary.textContent = '门禁结果与基线对比';
  const results = document.createElement('pre');
  results.className = 'whitespace-pre-wrap break-words';
  results.textContent = JSON.stringify(redactReport(task.gateResults), null, 2);
  details.append(summary, results);
  container.append(details);
}

function showRecoveryCenter() {
  const repoPath = activeRepo?.repoPath;
  const interrupted = state.tasks.filter(task => ['needs_human', 'budget_halted'].includes(task.status));
  if (!interrupted.length) return showToast('当前没有需要人工恢复的任务', 'sky');
  const dialog = document.createElement('dialog');
  dialog.className = 'modal-surface p-5 space-y-3 text-xs';
  const close = document.createElement('button');
  close.textContent = '关闭恢复中心';
  close.onclick = () => dialog.close();
  dialog.append(close);
  for (const task of interrupted) {
    const entry = document.createElement('div');
    entry.className = 'p-3 border rounded-lg';
    const description = document.createElement('p');
    const workspace = [task.worktree?.branchName, task.worktree?.worktreePath].filter(Boolean).join(' · ');
    description.className = 'break-words';
    description.textContent = `${task.id} · ${task.title} · 阶段：${task.checkpoint || '未记录'} · 工作区：${workspace || '未记录'} · 提交：${task.commitSha || '未记录'}`;
    const inspect = document.createElement('button');
    inspect.className = 'underline';
    inspect.textContent = '检查现场及打回选项';
    inspect.onclick = () => {
      dialog.close();
      state.activeTab = 'triage';
      state.triageFilter = 'all';
      state.selectedTriageId = task.id;
      renderAll();
    };
    entry.append(description, inspect);
    if (repoPath) {
      const notice = document.createElement('p');
      entry.append(notice);
      const originalStatus = task.status;
      for (const verifyOnly of [false, true]) {
        const action = document.createElement('button');
        action.className = 'underline mr-3';
        action.textContent = verifyOnly ? '仅重跑门禁（无 AI）' : '原工作区续跑';
        action.onclick = async () => {
          if (localActionId || state.shiftActive || startingShift || switchingRepo || inFlight.size) return;
          localActionId = task.id;
          notice.textContent = '正在核实原工作区…';
          try {
            const result = await desktop.inspectRecovery(repoPath, task.id);
            if (!dialog.open || activeRepo?.repoPath !== repoPath || !state.tasks.includes(task) ||
                task.status !== originalStatus || state.shiftActive || startingShift || switchingRepo || inFlight.size) return;
            notice.textContent = redactSecrets(result.message || '未提供核实说明');
            if (result.safe !== true) return;
            const warning = verifyOnly && state.crossReview?.enabled ? '交叉审查已开启，门禁通过也不会直接进入验收。' : '';
            if (!window.confirm(`${task.id} · ${notice.textContent}\n确认${action.textContent}？${warning}仅加入队列，需手动开始执行。`)) return;
            const previous = { ...task };
            Object.assign(task, { verifyOnly, status: 'queued', commitSha: '' });
            let saved = false;
            try {
              saved = await persistState();
            } finally {
              if (!saved) {
                Object.assign(task, previous);
                if (!('verifyOnly' in previous)) delete task.verifyOnly;
                if (!('commitSha' in previous)) delete task.commitSha;
              }
            }
            if (!saved) {
              notice.textContent = '保存失败，未加入队列';
              return;
            }
          } catch (error) {
            notice.textContent = redactSecrets(error.message);
            return;
          } finally {
            localActionId = null;
          }
          dialog.close();
          renderAll();
          showToast('已加入队列，请手动开始执行', 'sky');
        };
        entry.append(action);
      }
    }
    dialog.append(entry);
  }
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  dialog.showModal();
}

function showCredentialsSettings() {
  const dialog = document.createElement('dialog');
  dialog.className = 'modal-surface p-5 space-y-3 text-xs';
  const notice = document.createElement('p');
  notice.textContent = 'API Key 可选，由系统钥匙串保护。已保存的密钥不会回显。';
  dialog.append(notice);
  const inputs = [];
  for (const provider of ['claude', 'codex']) {
    const name = provider === 'claude' ? 'Claude' : 'Codex';
    const row = document.createElement('div');
    row.className = 'space-x-3';
    const input = document.createElement('input');
    input.type = 'password';
    input.autocomplete = 'off';
    input.placeholder = `${name} API Key`;
    inputs.push(input);
    const save = document.createElement('button');
    const remove = document.createElement('button');
    save.textContent = `保存 ${name}`;
    remove.textContent = `删除 ${name}`;
    async function configure(deleting) {
      if (deleting && !window.confirm(`确认删除 ${name} API Key？`)) return;
      const value = deleting ? '' : input.value.trim();
      input.value = '';
      if (!deleting && !value) {
        notice.textContent = `请输入 ${name} API Key`;
        return;
      }
      save.disabled = remove.disabled = true;
      try {
        const result = await desktop.configureCredentials(provider, value);
        if (result === false || result?.ok === false) throw new Error();
        notice.textContent = `${name} API Key 已${deleting ? '删除' : '保存'}`;
      } catch {
        notice.textContent = `${name} 凭据操作失败，请检查钥匙串权限`;
      } finally {
        save.disabled = remove.disabled = false;
      }
    }
    save.onclick = () => configure(false);
    remove.onclick = () => configure(true);
    row.append(input, save, remove);
    dialog.append(row);
  }
  const close = document.createElement('button');
  close.textContent = '关闭';
  close.onclick = () => dialog.close();
  dialog.append(close);
  dialog.onclose = () => {
    for (const input of inputs) input.value = '';
    dialog.remove();
  };
  document.body.append(dialog);
  dialog.showModal();
}

function bindOperations() {
  const actions = {
    crossReviewButton: showCrossReviewSettings, fallbackButton: showFallbackSettings,
    diagnosticsButton: showDiagnostics, gatesButton: showGateSettings, plannerButton: showPlanner,
    projectSettingsButton: showProjectSettings, historyButton: showShiftHistory, recoveryButton: showRecoveryCenter,
    credentialsButton: showCredentialsSettings,
    projectsButton: showProjects,
  };
  for (const [identifier, action] of Object.entries(actions)) {
    document.getElementById(identifier).addEventListener('click', async () => {
      if (identifier !== 'diagnosticsButton' && (state.shiftActive || startingShift || switchingRepo || inFlight.size || localActionId)) {
        return showToast('请等待当前批次或操作结束', 'amber');
      }
      try { await action(); } catch (error) { showToast(redactSecrets(error.message), 'rose'); }
    });
  }
}
