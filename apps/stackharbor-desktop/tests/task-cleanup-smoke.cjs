'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const fileSystem = require('node:fs');
const operatingSystem = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { app, BrowserWindow } = require('electron');
const stateStore = require('../src/state-store');
const historyStore = require('../src/shift-history');

const fixtureDirectory = fileSystem.realpathSync(fileSystem.mkdtempSync(path.join(operatingSystem.tmpdir(), 'nightshift-cleanup-smoke-')));
const repoDirectory = path.join(fixtureDirectory, 'repository');
const userDataDirectory = path.join(fixtureDirectory, 'user-data');
const otherRepoPath = path.join(fixtureDirectory, 'other-project');
fileSystem.mkdirSync(repoDirectory);
fileSystem.mkdirSync(userDataDirectory);
app.setPath('userData', userDataDirectory);
app.dock?.hide();
process.env.GIT_AUTHOR_NAME = process.env.GIT_COMMITTER_NAME = 'NightShift Cleanup Smoke';
process.env.GIT_AUTHOR_EMAIL = process.env.GIT_COMMITTER_EMAIL = 'cleanup@example.invalid';

const git = (...argumentsList) => execFileSync('git', argumentsList, {
  cwd: repoDirectory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
});
git('init', '-b', 'main');
fileSystem.writeFileSync(path.join(repoDirectory, 'README.md'), 'Preserved project contents\n');
git('add', 'README.md');
git('commit', '-m', 'Cleanup fixture');
const worktreePath = path.join(fixtureDirectory, 'preserved-worktree');
git('worktree', 'add', '-b', 'cleanup-fixture', worktreePath);

function createTask(identifier, status, properties = {}) {
  return {
    id: identifier, title: identifier, prompt: 'Cleanup fixture only; never execute', provider: 'codex', model: '',
    status, dependsOn: '', attempt: 1, retries: 0, duration: '0m 1s', commitSha: git('rev-parse', 'HEAD').trim(),
    verify: { test: 'pass', diffGuard: 'pass' }, diffs: [], aiSummary: [], logs: [], ...properties,
  };
}

const tasks = [
  createTask('single', 'merged'),
  createTask('parent', 'merged'),
  createTask('child', 'approved', { dependsOn: 'parent' }),
  createTask('retained', 'merged'),
  createTask('queued', 'queued', { dependsOn: 'retained' }),
  createTask('review', 'ready_for_review', { worktree: { worktreePath, branchName: 'cleanup-fixture' } }),
  createTask('worktree-history', 'merged', { worktree: { worktreePath, branchName: 'cleanup-fixture' } }),
];
const stateFile = path.join(userDataDirectory, 'nightshift-state.json');
assert.equal(stateStore.saveState(stateFile, {
  version: 1, selectedRepo: repoDirectory, repositories: {
    [repoDirectory]: {
      repo: { repoPath: repoDirectory, name: 'Cleanup fixture', branch: 'main' },
      queue: { tasks, awakeEnabled: false, verifyCmd: 'true', nextIdNum: 10 },
    },
    [otherRepoPath]: {
      repo: { repoPath: otherRepoPath, name: 'Untouched project', branch: 'main' },
      queue: { tasks: [createTask('other-history', 'merged')] },
    },
  },
}).ok, true);
historyStore.saveReport(userDataDirectory, repoDirectory, {
  shiftStartedAt: 1, finishedAt: 2, project: 'Cleanup fixture',
  rows: tasks.map(task => ({ id: task.id, title: task.title, statusCode: task.status })),
});

let failCleanupSave = false;
const originalSave = stateStore.saveState;
stateStore.saveState = (filename, snapshot) => failCleanupSave
  ? { ok: false, error: 'Cleanup save failure fixture' }
  : originalSave(filename, snapshot);
const rendererErrors = [];
app.on('browser-window-created', (_event, window) => {
  window.webContents.on('console-message', (_messageEvent, details) => {
    if (details.level === 'error') rendererErrors.push(details.message);
  });
});
app.on('quit', () => fileSystem.rmSync(fixtureDirectory, { recursive: true, force: true }));
require('../src/main.js');

async function waitFor(window, expression) {
  for (let attempt = 0; attempt < 60; attempt++) {
    if (await window.webContents.executeJavaScript(expression)) return;
    await delay(100);
  }
  throw new Error(`Cleanup renderer did not satisfy: ${expression}\n${rendererErrors.join('\n')}`);
}

function loadSavedQueue() {
  return stateStore.loadState(stateFile).repositories[repoDirectory].queue;
}

app.whenReady().then(async () => {
  const window = BrowserWindow.getAllWindows()[0];
  const evaluate = expression => window.webContents.executeJavaScript(expression);
  await waitFor(window, 'modeReady && activeRepo !== null');
  await evaluate(`(async () => { switchTab('queue'); await persistState(); })()`);
  const originalQueue = loadSavedQueue();
  const originalOtherProject = stateStore.loadState(stateFile).repositories[otherRepoPath];
  const originalReports = historyStore.listReports(userDataDirectory, repoDirectory);
  const originalBranches = git('show-ref', '--heads');
  const originalWorktrees = git('worktree', 'list', '--porcelain');

  for (const [lock, unlock] of [
    ['state.shiftActive = true', 'state.shiftActive = false'],
    ['backgroundActive = true', 'backgroundActive = false'],
    ["activeSchedule = { mode: 'once', nextAt: Date.now() + 60000, remaining: 1 }", 'activeSchedule = null'],
    ['startingShift = true', 'startingShift = false'],
  ]) {
    await evaluate(`${lock}; renderAll();`);
    assert.equal(await evaluate(`document.getElementById('clearHistoryTasksBtn').disabled &&
      [...document.querySelectorAll('[data-del-task]')].every(button => button.disabled)`), true);
    await evaluate(`removeQueueTasks(['single'])`);
    await evaluate(`${unlock}; renderAll();`);
  }
  assert.deepEqual(loadSavedQueue(), originalQueue, 'Execution and schedule locks must prevent cleanup');

  await evaluate(`{
    state.selectedTriageId = 'single';
    state.selectedMonitorRunId = 'single';
    window.confirm = message => { window.cleanupConfirmation = message; return false; };
    document.querySelector('[data-del-task="single"]').click();
  }`);
  assert.match(await evaluate('window.cleanupConfirmation'), /#single/);
  assert.deepEqual(loadSavedQueue(), originalQueue, 'Canceling single cleanup must not save');

  failCleanupSave = true;
  await evaluate(`{ window.confirm = () => true; document.querySelector('[data-del-task="single"]').click(); }`);
  await waitFor(window, `!localActionId && lastSaveFailed && document.getElementById('storageWarning').textContent.includes('Cleanup save failure fixture')`);
  assert.deepEqual(loadSavedQueue(), originalQueue);
  assert.equal(await evaluate(`state.tasks.some(task => task.id === 'single') &&
    state.selectedTriageId === 'single' && state.selectedMonitorRunId === 'single'`), true, 'Failed saves restore records and selections');
  failCleanupSave = false;
  await evaluate(`document.getElementById('retrySave').click()`);
  await waitFor(window, `!lastSaveFailed && !document.querySelector('[data-del-task="single"]').disabled`);
  await evaluate(`document.querySelector('[data-del-task="single"]').click()`);
  await waitFor(window, `!localActionId && !state.tasks.some(task => task.id === 'single')`);
  assert.equal(loadSavedQueue().tasks.some(task => task.id === 'single'), false);

  await evaluate(`{
    window.confirm = message => { window.cleanupConfirmation = message; return false; };
    document.getElementById('clearHistoryTasksBtn').click();
  }`);
  assert.match(await evaluate('window.cleanupConfirmation'), /2/);
  assert.equal(loadSavedQueue().tasks.length, tasks.length - 1, 'Canceling bulk cleanup must retain all remaining tasks');
  assert.equal(await evaluate(`['retained', 'review', 'worktree-history'].every(identifier =>
    document.querySelector('[data-del-task="' + identifier + '"]').disabled)`), true);
  for (const width of [1024, 720]) {
    window.webContents.enableDeviceEmulation({ screenPosition: 'desktop', viewSize: { width, height: 680 } });
    await waitFor(window, `window.innerWidth === ${width}`);
    assert.equal(await evaluate(`document.documentElement.scrollWidth <= window.innerWidth &&
      document.getElementById('clearHistoryTasksBtn').getBoundingClientRect().right <= window.innerWidth`), true);
    window.webContents.disableDeviceEmulation();
  }
  await evaluate(`{ window.confirm = () => true; document.getElementById('clearHistoryTasksBtn').click(); }`);
  await waitFor(window, `!localActionId && !state.tasks.some(task => ['parent', 'child'].includes(task.id))`);
  assert.deepEqual(loadSavedQueue().tasks.map(task => task.id), ['retained', 'queued', 'review', 'worktree-history']);
  assert.equal(await evaluate(`document.getElementById('clearHistoryTasksBtn').disabled`), true);
  assert.deepEqual(historyStore.listReports(userDataDirectory, repoDirectory), originalReports);
  assert.deepEqual(stateStore.loadState(stateFile).repositories[otherRepoPath], originalOtherProject);
  assert.equal(git('show-ref', '--heads'), originalBranches);
  assert.equal(git('worktree', 'list', '--porcelain'), originalWorktrees);
  assert.equal(fileSystem.readFileSync(path.join(repoDirectory, 'README.md'), 'utf8'), 'Preserved project contents\n');

  const reloaded = once(window.webContents, 'did-finish-load');
  window.reload();
  await reloaded;
  await waitFor(window, 'modeReady && activeRepo !== null');
  assert.deepEqual(await evaluate('state.tasks.map(task => task.id)'), loadSavedQueue().tasks.map(task => task.id));
  assert.deepEqual(rendererErrors, []);
  console.log('NightShift task cleanup Electron smoke test passed');
  app.quit();
}).catch(error => {
  console.error(error);
  app.exit(1);
});
