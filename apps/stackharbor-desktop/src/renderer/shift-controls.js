'use strict';

let startingShift = false;
let loadFailed = false;
let pausedByUser = false;
let settingsTimer;
let lastTrayTitle = '';
const blockedProviders = new Set();
const providerFailures = new Map();

function scheduleSettingsSave() {
  clearTimeout(settingsTimer);
  settingsTimer = setTimeout(persistState, 300);
}

function reportStorageError(error) {
  lastSaveFailed = true;
  const warning = document.getElementById('storageWarning');
  warning.hidden = false;
  warning.querySelector('span').textContent = loadFailed ? `队列读取失败，已禁止写入，请恢复备份：${error.message}` : `保存失败，暂停分发新任务：${error.message}`;
  document.getElementById('retrySave').hidden = loadFailed;
}

function setShiftNotice(message) {
  const notice = document.getElementById('shiftNotice');
  notice.hidden = !message;
  notice.textContent = message;
}

function updateLocalTools() {
  document.getElementById('localTools').hidden = !desktop || demoMode;
  document.getElementById('manageWorktrees').hidden = !activeRepo;
  setShiftNotice('');
}

function bindLocalTools() {
  document.getElementById('cfgVerifyCmd').addEventListener('change', () => persistState());
  document.getElementById('manageWorktrees').addEventListener('click', () => showWorktreeManager());
  document.getElementById('retrySave').addEventListener('click', async () => {
    if (backgroundActive) {
      try { await desktop.retryShiftSave(); } catch (error) { reportStorageError(error); }
      return;
    }
    if (await persistState()) {
      lastSaveFailed = false;
      document.getElementById('storageWarning').hidden = true;
      tickLocalShift();
      renderAll();
    }
  });
  document.getElementById('restoreQueue').addEventListener('click', async () => {
    if (startingShift || state.shiftActive || inFlight.size || localActionId || switchingRepo) return showToast('请先结束当前批次及当前操作', 'amber');
    try {
      clearTimeout(settingsTimer);
      if (await desktop.restoreState()) location.reload();
    } catch (error) { showToast(error.message, 'rose'); }
  });
}

async function checkShiftStart(queuedTasks) {
  startingShift = true;
  setShiftNotice('正在检查仓库、分支、磁盘与 CLI 登录状态…');
  try {
    const agentTasks = queuedTasks.filter(task => !task.verifyOnly);
    const providers = [...new Set([...agentTasks.map(task => task.provider), ...fallbackProviders(agentTasks)])];
    const reviewProvider = state.crossReview?.provider || 'claude';
    if (agentTasks.length && state.crossReview?.enabled && !providers.includes(reviewProvider)) providers.push(reviewProvider);
    const verifyCmd = getPreflightCommands(queuedTasks);
    const { errors, warnings } = await desktop.preflight({ ...activeRepo, providers, verifyCmd });
    const dependencyError = localShift.checkDependencies(state.tasks.filter(task =>
      !['queued', 'cooling_down'].includes(task.status) || queuedTasks.includes(task)));
    if (dependencyError) errors.push(dependencyError);
    if (!verifyCmd.trim()) errors.push('门禁命令为空');
    if (!Number.isFinite(localShift.getDeadline(state.stopTime))) errors.push('请设置有效的停止时间');
    if (errors.length) throw new Error(errors.join('；'));
    if (warnings.length && !window.confirm(`预检警告：\n${warnings.join('\n')}\n仍要继续吗？`)) {
      setShiftNotice('已取消启动');
      return false;
    }
    setShiftNotice('');
    return !lastSaveFailed && startingShift;
  } catch (error) {
    setShiftNotice(`禁止启动：${error.message}`);
    return false;
  } finally { startingShift = false; }
}

function resetShiftControls() {
  state.shiftStartedAt = Date.now();
  blockedProviders.clear();
  providerFailures.clear();
  pausedByUser = false;
  lastTrayTitle = '';
}

function updateShiftTray() {
  const queued = state.tasks.filter(task => ['queued', 'cooling_down'].includes(task.status)).length;
  const finished = state.tasks.filter(task => task.shiftStartedAt === state.shiftStartedAt && !pendingStatuses.includes(task.status)).length;
  const title = `${pausedByUser || lastSaveFailed ? '暂停 ' : ''}运行 ${inFlight.size} · 待 ${queued} · 完 ${finished}`;
  if (title !== lastTrayTitle) desktop.updateTray(title).catch(() => {});
  lastTrayTitle = title;
}

function recordProviderResult(task, result) {
  const failures = result.failureKind ? (providerFailures.get(task.provider) || 0) + 1 : 0;
  providerFailures.set(task.provider, failures);
  if (['auth', 'missing', 'proxy', 'service', 'network'].includes(result.failureKind) || failures >= 3) {
    blockedProviders.add(task.provider);
    setShiftNotice(`${task.provider} 已暂停分发任务：${task.reason || result.failureKind}。处理后重新开始执行。`);
  }
}

function handleTrayAction(type) {
  if (type === 'stop_requested') startingShift = false;
  if (!activeRepo) return false;
  if (type === 'pause_requested' || type === 'resume_requested') {
    if (!state.shiftActive) return true;
    pausedByUser = type === 'pause_requested';
    setShiftNotice(pausedByUser ? '已暂停分发任务，在途任务继续执行。可从菜单栏恢复。' : '');
    tickLocalShift();
    return true;
  }
  if (!['show_failure', 'show_triage'].includes(type)) return false;
  state.activeTab = 'triage';
  state.triageFilter = 'all';
  if (type === 'show_failure') {
    const latest = state.tasks.filter(task => ['needs_human', 'budget_halted'].includes(task.status))
      .sort((first, second) => (second.finishedAt || 0) - (first.finishedAt || 0))[0];
    if (latest) state.selectedTriageId = latest.id;
    else showToast('暂无失败任务', 'sky');
  }
  renderAll();
  return true;
}
