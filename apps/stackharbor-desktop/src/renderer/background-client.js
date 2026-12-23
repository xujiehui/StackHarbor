'use strict';

let backgroundActive = false;
let activeSchedule = null;
let activeTaskSelection = null;
let bufferedShift = null;

function receiveShift(payload) {
  if (!modeReady) {
    bufferedShift = payload;
    return;
  }
  const snapshot = payload.snapshot;
  const profile = snapshot.repositories[snapshot.selectedRepo];
  const reconnecting = !backgroundActive || activeRepo?.repoPath !== snapshot.selectedRepo;
  const previous = state;
  repositories = Object.assign(Object.create(null), snapshot.repositories);
  activeRepo = profile.repo;
  demoMode = false;
  state = profile.queue;
  if (!reconnecting) {
    for (const field of ['activeTab', 'selectedTriageId', 'triageFilter', 'logFilter', 'selectedDiffFileIdx', 'showVerifyLog']) {
      state[field] = previous[field];
    }
    if (previous.selectedMonitorRunId) state.selectedMonitorRunId = previous.selectedMonitorRunId;
  }
  backgroundActive = state.shiftActive || Boolean(payload.batchPending);
  activeSchedule = payload.schedule ?? null;
  activeTaskSelection = backgroundActive && payload.selectedTaskIds ? new Set(payload.selectedTaskIds) : null;
  if (payload.batchPending) state.shiftActive = true;
  awakeActive = backgroundActive && state.awakeEnabled;
  inFlight.clear();
  for (const task of state.tasks) {
    if (['running', 'verifying'].includes(task.status)) inFlight.set(task.id, { task });
  }
  if (reconnecting || !backgroundActive) updateModeControls();
  document.getElementById('queueSettings').disabled = backgroundActive;
  document.getElementById('queueTaskActions').hidden = backgroundActive;
  document.getElementById('projectSelect').disabled = backgroundActive;
  lastSaveFailed = Boolean(payload.saveError);
  if (lastSaveFailed) reportStorageError(new Error(payload.saveError));
  else document.getElementById('storageWarning').hidden = true;
  showResourceNotice(payload.resourceNotice || '');
  setShiftNotice(payload.paused ? payload.message || '后台已暂停分发任务，可从菜单栏恢复。' : '');
  if (payload.message && !payload.paused) showToast(payload.message, 'sky');
  renderAll();
}

async function startBackgroundShift(execution, previousBatch) {
  clearTimeout(settingsTimer);
  const grant = fallbackGrants.get(activeRepo.repoPath);
  const fallbackGrant = grant?.tasks?.size ? { ...grant, tasks: [...grant.tasks].map(task => task.id) } : null;
  const snapshot = { version: 1, selectedRepo: activeRepo.repoPath, repositories };
  startingShift = true;
  try {
    const started = await desktop.startShift(snapshot, { ...execution, fallbackGrant });
    if (!started) Object.assign(state, previousBatch, { shiftActive: false });
    else {
      fallbackGrants.delete(activeRepo.repoPath);
      const draft = getTaskExecutionDraft();
      draft.mode = 'immediate';
      draft.date = '';
    }
  } catch (error) {
    Object.assign(state, previousBatch, { shiftActive: false });
    showToast(redactSecrets(error.message), 'rose');
  } finally {
    startingShift = false;
    renderAll();
  }
}

// A connected renderer may inspect the active queue, but cannot replace the authoritative snapshot.
document.addEventListener('click', event => {
  if (!backgroundActive && !startingShift) return;
  if (event.target.closest('[data-move-up],[data-move-down],[data-del-task],#approveTaskBtn,#retryTaskBtn,#discardTaskBtn,#submitRetryBtn,#confirmDiscardBtn,#manageWorktrees,#queueTaskActions,#queueSettings')) {
    event.preventDefault();
    event.stopImmediatePropagation();
    showToast('后台执行中，请在批次结束后修改队列或验收。', 'amber');
  }
}, true);
