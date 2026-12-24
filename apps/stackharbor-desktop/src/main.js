'use strict';

const path = require('path');
const { app, BrowserWindow, ipcMain, dialog, Tray, Menu, Notification, nativeImage, shell, clipboard, powerSaveBlocker } = require('electron');
const { NightShiftDesktopEngine, inspectGitRepo } = require('./engine');
const { preflight } = require('./preflight');
const { listWorktrees, assertCleanupAllowed } = require('./worktree-manager');
const { createDispatchGuard } = require('./dispatch-guard');
const { diagnose, sampleResources } = require('./diagnostics');
const { readRules } = require('./project-rules');
const { previewMerge, readActiveScope } = require('./conflicts');
const { resolveDependencyBase } = require('./dependency-base');
const { generatePlan } = require('./plan-generator');
const { askConversation } = require('./conversation');
const { loadAiSettings, saveAiSettings, testAiConnection } = require('./ai-settings');
const { resolveDefaults } = require('./renderer/ai-config');
const historyStore = require('./shift-history');
const { redactSecrets, redactReport } = require('./renderer/privacy');
const { listBackups, restoreBackup } = require('./state-store');
const { createShiftScheduler } = require('./shift-scheduler');
const { prepareShiftPlan } = require('./shift-plan');
const { inspectRecovery } = require('./recovery');
const { initializeCredentials, configureCredentials, wrapCommand } = require('./execution-policy');
const { net } = require('electron');
const { registerAcceptance } = require('./acceptance-ipc');
const { prepareBatch, startNextProject } = require('./project-batch');
const { registerTeamIpc } = require('./team-ipc');
const { prepareTeamQueue, describeTeamTask } = require('./team-preparation');
const { compileRolePolicy } = require('./team-store');
let acceptance;
let remainingProjects = [];
let scheduler;
let latestShift;
let confirmingShift = false;
let conversationPending = false;
let preparedRepository;

function publishShift(payload) {
  const queue = payload.snapshot.repositories[payload.snapshot.selectedRepo].queue;
  latestShift = queue.shiftActive ? payload : null;
  if (!queue.shiftActive) engine.keepAwake.release();
  if (!queue.shiftActive && remainingProjects.length && !app.isQuitting) {
    try {
      startNextProject(payload.snapshot, remainingProjects, engine, scheduler, dispatchGuard, inspectGitRepo);
      return;
    } catch (error) {
      remainingProjects = [];
      engine.keepAwake.release();
      payload.message = `后续批次未启动：${redactSecrets(error.message)}`;
    }
  }
  const scope = new Set(payload.selectedTaskIds);
  const tasks = queue.tasks.filter(task => scope.has(task.id));
  const running = tasks.filter(task => ['running', 'verifying'].includes(task.status)).length;
  const waiting = tasks.filter(task => ['queued', 'cooling_down'].includes(task.status)).length;
  const finished = tasks.filter(task => task.shiftStartedAt === queue.shiftStartedAt && !['running', 'verifying', 'queued', 'cooling_down'].includes(task.status)).length;
  if (process.platform === 'darwin') tray?.setTitle(queue.shiftActive
    ? payload.schedule ? ` ${payload.paused ? '暂停' : '计划'} · ${new Date(payload.schedule.nextAt).toLocaleString()} · 剩 ${payload.schedule.remaining} 次`
    : ` ${payload.paused || payload.saveError ? '暂停 · ' : ''}运行 ${running} · 待 ${waiting} · 完 ${finished}` : ' StackHarbor');
  if (payload.message && !queue.shiftActive && Notification.isSupported()) new Notification({ title: 'StackHarbor', body: payload.message }).show();
  sendEngineEvent(payload);
}

let mainWindow = null;
let tray = null;
let engine = null;
let allowQuit = false;
let restoring = false;
let dispatchPaused = false;
const dispatchGuard = createDispatchGuard();
const pendingOperations = new Set();

function trackOperation(operation) {
  const completion = Promise.resolve().then(operation);
  pendingOperations.add(completion);
  return completion.finally(() => pendingOperations.delete(completion));
}

function sendEngineEvent(payload) {
  if (payload.message) payload = { ...payload, message: redactSecrets(payload.message) };
  const contents = mainWindow?.webContents;
  if (!contents || contents.isDestroyed() || contents.isCrashed() || contents.isLoadingMainFrame()) return;
  try { contents.send('nightshift:engine-event', payload); } catch { /* Reconnect from the main-process snapshot. */ }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1024,
    minHeight: 680,
    backgroundColor: '#090b0f',
    icon: path.join(__dirname, 'guizhan.png'),
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 16, y: 18 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', event => event.preventDefault());
  mainWindow.webContents.on('render-process-gone', () => {
    if (!app.isQuitting && mainWindow && !mainWindow.isDestroyed()) mainWindow.reload();
  });
  mainWindow.on('closed', () => { mainWindow = null; });

  mainWindow.on('close', (event) => {
    if (tray && !app.isQuitting) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
}

function createTray() {
  const macOs = process.platform === 'darwin';
  const icon = nativeImage.createFromPath(path.join(__dirname, macOs ? 'guizhanTemplate.png' : 'guizhan.png'))
    .resize({ width: macOs ? 18 : 20, height: macOs ? 18 : 20 });
  icon.setTemplateImage(macOs);
  tray = new Tray(icon);
  tray.setToolTip('StackHarbor · 归栈研发工作台');
  if (process.platform === 'darwin') {
    tray.setTitle(' StackHarbor');
  }
  const contextMenu = Menu.buildFromTemplate([
    { label: '暂停分发任务', click: () => {
      dispatchPaused = true;
      if (latestShift) return scheduler.pause();
      sendEngineEvent({ type: 'pause_requested' });
    } },
    { label: '恢复分发任务', click: () => {
      dispatchPaused = false;
      if (latestShift) return scheduler.resume();
      sendEngineEvent({ type: 'resume_requested' });
    } },
    ...['交付中心', '最近失败任务'].map((label, index) => ({ label, click: () => {
      mainWindow?.show();
      sendEngineEvent({ type: index ? 'show_failure' : 'show_triage' });
    } })),
    {
      label: '打开 StackHarbor 主窗口',
      click: () => {
        if (!mainWindow) createWindow();
        if (mainWindow) {
          mainWindow.show();
          mainWindow.focus();
        }
      },
    },
    { type: 'separator' },
    {
      label: '停止所有任务并释放防休眠',
      click: () => {
        remainingProjects = [];
        if (latestShift) return scheduler.stop('已从菜单栏停止执行');
        dispatchGuard.stop();
        if (engine) engine.stopAll();
        sendEngineEvent({ type: 'stop_requested', message: '已从菜单栏停止执行' });
        if (tray && process.platform === 'darwin') tray.setTitle(' StackHarbor');
      },
    },
    {
      label: '退出 StackHarbor',
      click: () => {
        app.isQuitting = true;
        if (engine) engine.stopAll();
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(contextMenu);
  tray.on('double-click', () => {
    if (!mainWindow) createWindow();
    mainWindow.show();
    mainWindow.focus();
  });
}

function registerIpc() {
  registerTeamIpc({ engine, getWindow: () => mainWindow,
    isBusy: () => Boolean(app.isQuitting || restoring || latestShift || confirmingShift || pendingOperations.size), trackOperation });
  function assertAiOperationAllowed(event) {
    if (event.sender !== mainWindow?.webContents || app.isQuitting || restoring || latestShift || confirmingShift || pendingOperations.size) {
      throw new Error('请等待当前操作或批次结束后再更改 AI 设置或测试模型。');
    }
  }
  function withAiDefaults(options) {
    const defaults = resolveDefaults(loadAiSettings(engine.userDataDir), options?.provider);
    const result = { ...defaults, ...options };
    delete result.rolePolicy;
    delete result.roleDataDir;
    if (options?.roleId) {
      if (!engine.loadState()?.repositories?.[options.repoPath]) throw new Error('角色请求必须属于已保存的本地项目。');
      const policy = compileRolePolicy(engine.userDataDir, options.repoPath, { roleId: options.roleId,
        ...(options.roleVersion ? { roleVersion: options.roleVersion } : {}),
        ...(options.provider ? { provider: options.provider } : {}), ...(options.model ? { model: options.model } : {}) }, defaults);
      if (policy.role.kind === 'execute') throw new Error('请将执行角色用于任务；对话与需求拆解只能选择只读角色。');
      Object.assign(result, { provider: policy.provider, model: policy.model, rolePolicy: policy, roleDataDir: engine.userDataDir });
    }
    return result;
  }
  ipcMain.handle('nightshift:load-ai-settings', event => {
    if (event.sender !== mainWindow?.webContents) throw new Error('无效的设置读取来源。');
    return loadAiSettings(engine.userDataDir);
  });
  ipcMain.handle('nightshift:save-ai-settings', (event, settings) => {
    assertAiOperationAllowed(event);
    return saveAiSettings(engine.userDataDir, settings);
  });
  ipcMain.handle('nightshift:test-ai-connection', (event, settings) => {
    assertAiOperationAllowed(event);
    return trackOperation(() => testAiConnection(settings, async confirmation => {
      const { response } = await dialog.showMessageBox(mainWindow, confirmation);
      return response === 1 && !app.isQuitting && !restoring && !latestShift && !confirmingShift;
    }));
  });
  acceptance = registerAcceptance(engine, () => mainWindow, () => Boolean(latestShift || confirmingShift || restoring || app.isQuitting), trackOperation);
  ipcMain.handle('nightshift:inspect-project', (_event, repoPath) => inspectGitRepo(repoPath));
  ipcMain.handle('nightshift:batch', async (_event, paths, limit) => {
    if (latestShift || confirmingShift || restoring || pendingOperations.size || app.isQuitting) throw new Error('请等待当前操作结束');
    confirmingShift = true;
    dispatchPaused = false;
    try {
      const snapshot = engine.loadState();
      for (const repoPath of paths) {
        const profile = snapshot?.repositories?.[repoPath];
        if (profile) prepareTeamQueue(engine.userDataDir, repoPath, profile.queue);
      }
      const plans = await prepareBatch(snapshot, paths, limit, preflight);
      const approval = await dialog.showMessageBox(mainWindow, {
        type: 'warning', message: `按顺序执行 ${plans.length} 个项目，全局并发上限 ${limit}？`,
        detail: `仅执行可信仓库。本次不自动切换备用模型。\n\n${plans.map(plan => plan.detail).join('\n\n')}`,
        buttons: ['取消', '信任并执行'], defaultId: 0, cancelId: 0,
      });
      if (approval.response !== 1 || app.isQuitting || dispatchPaused) return false;
      remainingProjects = plans;
      startNextProject(snapshot, plans, engine, scheduler, dispatchGuard, inspectGitRepo);
      return true;
    } finally {
      confirmingShift = false;
      if (!latestShift) { remainingProjects = []; engine.keepAwake.release(); }
    }
  });
  ipcMain.handle('nightshift:pick-repo', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择本地 Git 仓库',
      properties: ['openDirectory'],
    });
    if (res.canceled || !res.filePaths.length) {
      return { canceled: true };
    }
    const info = inspectGitRepo(res.filePaths[0]);
    return { canceled: false, ...info };
  });

  ipcMain.handle('nightshift:load-state', () => engine.loadState());
  ipcMain.handle('nightshift:diagnose', () => diagnose(engine));
  ipcMain.handle('nightshift:resources', () => sampleResources(engine));
  ipcMain.handle('nightshift:rules', (_event, repoPath) => readRules(repoPath));
  ipcMain.handle('nightshift:active-scope', async (_event, repoPath, taskId, worktree) => {
    const currentRun = engine.activeRuns.get(taskId);
    if (!currentRun || currentRun.canceled) return null;
    try {
      return await readActiveScope(engine, repoPath, taskId, worktree);
    } catch (error) {
      if (currentRun.canceled || engine.activeRuns.get(taskId) !== currentRun) return null;
      throw error;
    }
  });
  ipcMain.handle('nightshift:dependency-base', (_event, repoPath, commits) => resolveDependencyBase(repoPath, commits));
  ipcMain.handle('nightshift:generate-plan', (_event, options) => {
    if (app.isQuitting || restoring || pendingOperations.size) throw new Error('请等待当前操作完成后再拆解需求');
    return trackOperation(() => generatePlan(withAiDefaults(options)));
  });
  ipcMain.handle('nightshift:ask-conversation', (event, options) => {
    const unavailable = () => app.isQuitting || restoring || latestShift || confirmingShift || event.sender !== mainWindow?.webContents;
    if (unavailable() || pendingOperations.size) throw new Error('请等待当前操作完成后再发送。');
    conversationPending = true;
    return trackOperation(() => askConversation(withAiDefaults(options), async confirmation => {
      const { response } = await dialog.showMessageBox(mainWindow, confirmation);
      return response === 1 && !unavailable();
    })).finally(() => { conversationPending = false; });
  });
  ipcMain.handle('nightshift:read-external', (event, request) => {
    if (event.sender !== mainWindow?.webContents || event.senderFrame !== mainWindow.webContents.mainFrame ||
        app.isQuitting || restoring || latestShift || confirmingShift || pendingOperations.size) throw new Error('请等待当前操作结束后再读取。');
    return trackOperation(() => require('./external-reader').readExternal(request, async options => {
      const { response } = await dialog.showMessageBox(mainWindow, options);
      return response === 1 && !app.isQuitting && !restoring && !latestShift && !confirmingShift;
    }));
  });
  ipcMain.handle('nightshift:preview-merge', (_event, ...args) => previewMerge(...args));
  ipcMain.handle('nightshift:reports', (_event, repoPath) => historyStore.listReports(engine.userDataDir, repoPath));
  ipcMain.handle('nightshift:update-reports', (_event, repoPath, options) => historyStore.updateReports(engine.userDataDir, repoPath, options));
  ipcMain.handle('nightshift:save-report', (_event, repoPath, report) => trackOperation(() => historyStore.saveReport(engine.userDataDir, repoPath, redactReport(report))));
  ipcMain.handle('nightshift:check-connection', (_event, config) => preflight(config));
  ipcMain.handle('nightshift:save-state', (_event, state) => {
    if (latestShift || confirmingShift) return { ok: false, error: '后台正在管理队列' };
    if (restoring) return { ok: false, error: '正在恢复备份' };
    const result = engine.saveState(state);
    dispatchGuard.observeSave(result.ok ? state : null);
    return result;
  });
  ipcMain.handle('nightshift:preflight', async (_event, config) => {
    if (latestShift || confirmingShift) throw new Error('已有批次正在执行');
    const result = await preflight(config);
    if (latestShift || confirmingShift) throw new Error('已有批次正在执行');
    if (!result.errors.length) {
      dispatchGuard.prepare(config);
      preparedRepository = config.repoPath;
      dispatchPaused = false;
    }
    return result;
  });
  ipcMain.handle('nightshift:list-worktrees', (_event, repoPath) => listWorktrees(engine, repoPath));
  ipcMain.handle('nightshift:restore-state', async () => {
    if (restoring || pendingOperations.size || latestShift || confirmingShift) throw new Error('请等待当前操作完成');
    restoring = true;
    try {
      const backups = listBackups(engine.stateFile);
      if (!backups.length) throw new Error('没有可恢复的有效备份，原文件未修改');
      const { response } = await dialog.showMessageBox(mainWindow, {
        type: 'warning', message: '选择要恢复的队列备份', detail: '将替换所有仓库的队列并重新加载。Git 文件及提交不会回滚，请重新核对。',
        buttons: ['取消', ...backups.map(backup => new Date(backup.date).toLocaleString())], defaultId: 0, cancelId: 0,
      });
      if (!response) return false;
      restoreBackup(engine.stateFile, backups[response - 1].index);
      dispatchGuard.stop();
      return true;
    } finally { restoring = false; }
  });

  ipcMain.handle('nightshift:set-keep-awake', (_e, enabled) => {
    return enabled ? engine.keepAwake.acquire() : engine.keepAwake.release();
  });

  ipcMain.handle('nightshift:credentials', (_event, provider, value) => {
    if (latestShift || confirmingShift) throw new Error('请先停止执行');
    configureCredentials(engine.userDataDir, provider, value);
  });
  ipcMain.handle('nightshift:inspect-recovery', (_event, repoPath, taskId) => {
    const task = engine.loadState()?.repositories?.[repoPath]?.queue.tasks.find(candidate => candidate.id === taskId);
    if (!task) throw new Error('未找到该任务的保存记录');
    return inspectRecovery(engine, repoPath, task);
  });
  ipcMain.handle('nightshift:current-shift', () => latestShift);
  ipcMain.handle('nightshift:control-schedule', (_event, action) => scheduler.controlSchedule(action));
  ipcMain.handle('nightshift:retry-shift-save', () => scheduler.retrySave());
  ipcMain.handle('nightshift:start-shift', async (_event, snapshot, options) => {
    if (conversationPending) throw new Error('请等待当前对话完成后再执行任务。');
    const repository = snapshot.repositories[snapshot.selectedRepo];
    if (!repository || repository.repo.repoPath !== preparedRepository || snapshot.selectedRepo !== preparedRepository ||
        latestShift || confirmingShift || pendingOperations.size || app.isQuitting || restoring || dispatchPaused || acceptance.running()) throw new Error('请重新进行执行前检查');
    confirmingShift = true;
    try {
      const queue = repository.queue;
      options = prepareTeamQueue(engine.userDataDir, snapshot.selectedRepo, queue, options || {});
      const { tasks, dates } = prepareShiftPlan(queue, options);
      const roleProviders = [...new Set(tasks.filter(task => task.roleId).map(task => task.provider))];
      if (roleProviders.length) {
        const roleCheck = await preflight({ ...repository.repo, providers: roleProviders, verifyCmd: queue.verifyCmd });
        if (roleCheck.errors.length) throw new Error(roleCheck.errors.join('；'));
        dispatchGuard.prepare({ ...repository.repo, providers: [...new Set([...tasks.map(task => task.provider), ...roleProviders])] });
      }
      const mode = { once: '单次', night: '夜间', daily: '每天', weekly: '每周' }[options?.schedule?.mode];
      const commands = queue.gates?.length ? queue.gates.map(stage => stage.command) :
        [...new Set(tasks.map(task => task.verifyCmd || queue.verifyCmd))];
      const approval = await dialog.showMessageBox(mainWindow, {
        type: 'warning', message: '信任此仓库并执行本批次任务？', buttons: ['取消', '信任并执行'], cancelId: 0, defaultId: 0,
        detail: [
          `${snapshot.selectedRepo} · ${repository.repo.branch}`,
          dates.length ? `${mode} · 首次 ${new Date(dates[0]).toLocaleString()} · 共 ${dates.length} 次；错过终止，不补跑，退出不续跑。` : '立即执行 · 共 1 次',
          dates.length > 1 && '后续轮次新建任务，保留各轮成果和执行记录。',
          `并发上限 ${queue.maxConcurrency} · ${queue.stopTime} 停止派发`,
          queue.crossReview?.enabled && `交叉审查 ${queue.crossReview.provider || 'claude'}/${queue.crossReview.model || 'CLI 默认模型'}`,
          options?.fallbackGrant && `备用模型 ${options.fallbackGrant.provider}/${options.fallbackGrant.model} · 最多 ${options.fallbackGrant.limit} 次`,
          `任务范围（${tasks.length} 项）：${tasks.map(task => `#${task.id} ${redactSecrets(task.title)} [${task.verifyOnly ? '仅门禁' : `${task.provider}/${task.model}`}]`).join('；')}`,
          tasks.map(describeTeamTask).filter(Boolean).join('\n'),
          tasks.some(task => task.sideEffects || task.handoffs?.some(handoff => ['running', 'uncertain'].includes(handoff.state))) &&
            '本批含外部操作或结果待核实的步骤。请先核对命令与远端数据；确认后表示明确授权重试未完成步骤，而不是自动补跑。',
          `保护路径：${queue.protectedPaths?.join('、') || '无'}`,
          `质量检查：${redactSecrets(commands.join('\n'))}`,
          '仅对可信项目执行。写入范围受限，但仍能读取本机文件及访问网络。',
        ].filter(Boolean).join('\n'),
      });
      if (approval.response !== 1 || app.isQuitting || dispatchPaused) return false;
      for (const task of tasks) {
        const uncertain = task.handoffs?.some(handoff => ['running', 'uncertain'].includes(handoff.state));
        if (!uncertain) continue;
        if (task.worktree || task.processInfo) {
          const inspection = await inspectRecovery(engine, snapshot.selectedRepo, task);
          if (!inspection.safe) throw new Error(inspection.message);
        }
        task.recoveryConfirmedAt = Date.now();
        for (const handoff of task.handoffs) if (['running', 'uncertain'].includes(handoff.state)) handoff.state = 'reserved';
      }
      if (queue.awakeEnabled && !engine.keepAwake.acquire().active) throw new Error('未获得防休眠锁');
      scheduler.start(snapshot, options);
      return true;
    } finally {
      if (!latestShift) engine.keepAwake.release();
      preparedRepository = null;
      confirmingShift = false;
    }
  });

  ipcMain.handle('nightshift:stop-all', () => {
    remainingProjects = [];
    if (latestShift) return scheduler.stop('已停止执行，保留工作区。');
    dispatchGuard.stop();
    return engine.stopAll();
  });
  ipcMain.handle('nightshift:stop-task', (_event, taskId) => latestShift ? scheduler.stopTask(taskId) : engine.stopTask(taskId));
  function assertQueueUnlocked() {
    if (latestShift || confirmingShift) throw new Error('后台正在管理队列');
  }
  ipcMain.handle('nightshift:discard-task', (_event, ...args) => {
    assertQueueUnlocked();
    return trackOperation(() => engine.discardLocalTask(...args));
  });
  ipcMain.handle('nightshift:review-task', async (_event, taskId, repoPath, worktree, commitSha, protectedPaths, targetBranch, cleanupOnly) => {
    assertQueueUnlocked();
    if (typeof targetBranch !== 'string' || !targetBranch || targetBranch === 'HEAD') throw new Error('没有可用的本地目标分支');
    const confirmation = await dialog.showMessageBox(mainWindow, {
      type: 'warning', buttons: ['取消', cleanupOnly ? '确认清理' : '确认合并并清理'], defaultId: 0, cancelId: 0,
      message: `确认验收任务 ${taskId}？`,
      detail: cleanupOnly ? `确认本地分支 ${targetBranch} 仍含任务提交后，移除任务 Worktree。`
        : `将把已验证的提交快进合并到本地分支 ${targetBranch}，确认合入后移除任务 Worktree。不推送远程。`,
    });
    if (confirmation.response !== 1 || app.isQuitting) return { canceled: true };
    assertQueueUnlocked();
    if (cleanupOnly) protectedPaths = assertCleanupAllowed(engine, taskId, repoPath, worktree, commitSha, targetBranch);
    return trackOperation(() => engine.mergeReviewedTask(taskId, repoPath, worktree, commitSha, protectedPaths, targetBranch, cleanupOnly));
  });
  ipcMain.handle('nightshift:publish-task', async (_event, taskId, repoPath, worktree, commitSha, protectedPaths, baseBranch, title) => {
    assertQueueUnlocked();
    const destination = engine.getPublishDestination(repoPath, baseBranch);
    const response = await dialog.showMessageBox(mainWindow, {
      type: 'warning', buttons: ['取消', '推送并创建 PR'], defaultId: 0, cancelId: 0,
      message: '确认发布此任务到 GitHub？',
      detail: `将向 ${destination.repository} 推送分支 ${worktree.branchName}，并向 ${baseBranch} 创建 PR。不会合并。`,
    });
    if (response.response !== 1 || app.isQuitting) return { canceled: true };
    assertQueueUnlocked();
    return trackOperation(() => engine.publishTask(taskId, repoPath, worktree, commitSha, protectedPaths, baseBranch, title, destination));
  });
  ipcMain.handle('nightshift:open-worktree', (_event, repoPath, worktree) => shell.openPath(engine.getWorktreePath(repoPath, worktree)));
  ipcMain.handle('nightshift:copy-text', (_event, text) => clipboard.writeText(String(text)));

  ipcMain.handle('nightshift:notify', (_e, { title, body }) => {
    if (Notification.isSupported()) {
      new Notification({ title: title || 'StackHarbor', body: body || '' }).show();
    }
    return { ok: true };
  });

  ipcMain.handle('nightshift:update-tray', (_e, text) => {
    if (tray && process.platform === 'darwin') {
      tray.setTitle(text ? ` ${text}` : ' StackHarbor');
    }
    return { ok: true };
  });
}

// Keep the original profile across product renames without overriding custom test profiles.
const defaultProfileNames = ['归栈', 'StackHarbor'];
if (defaultProfileNames.some(profileName => app.getPath('userData') === path.join(app.getPath('appData'), profileName))) {
  const legacyProfile = path.join(app.getPath('appData'), 'NightShift');
  require('fs').mkdirSync(legacyProfile, { recursive: true });
  app.setPath('userData', legacyProfile);
  app.setPath('sessionData', legacyProfile);
}
if (!app.requestSingleInstanceLock()) app.quit();
else app.whenReady().then(() => {
  if (!app.isPackaged) app.dock?.setIcon(path.join(__dirname, 'guizhan.png'));
  if (process.platform === 'win32') app.setAppUserModelId('com.nightshift.desktop');
  engine = new NightShiftDesktopEngine(app.getPath('userData'), { powerSaveBlocker });
  engine.wrapCommand = wrapCommand;
  try { initializeCredentials(engine.userDataDir); } catch (error) { dialog.showErrorBox('凭据不可用', error.message); }
  scheduler = createShiftScheduler({ engine, dispatchGuard, send: publishShift, isOnline: () => net.isOnline(), trackOperation });
  registerIpc();
  createWindow();
  createTray();

  app.on('second-instance', () => {
    if (mainWindow) {
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.on('activate', () => {
    if (mainWindow) {
      mainWindow.show();
    } else {
      createWindow();
    }
  });
});

app.on('before-quit', event => {
  app.isQuitting = true;
  remainingProjects = [];
  acceptance?.cancel();
  if (latestShift) scheduler.stop('应用退出，停止执行');
  if (engine) engine.stopAll();
  if (!pendingOperations.size || allowQuit) return;
  event.preventDefault();
  Promise.allSettled([...pendingOperations]).then(() => {
    allowQuit = true;
    app.quit();
  });
});
