'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');
const { redactSecrets } = require('../src/renderer/privacy');
const script = readFileSync(require.resolve('../src/renderer/model-fallback'), 'utf8');
const rendererHtml = readFileSync(require.resolve('../src/renderer/index.html'), 'utf8');
const appSource = rendererHtml.match(/<script type="text\/plain" id="nightshift-app-source">([\s\S]*?)<\/script>/)[1];
const limited = { status: 'cooling_down', costUsd: 0, costUnknown: false };

function loadAppSection(context, startMarker, endMarker) {
  const sectionStart = appSource.indexOf(startMarker);
  const sectionEnd = appSource.indexOf(endMarker, sectionStart);
  assert.ok(sectionStart >= 0 && sectionEnd > sectionStart, '找到待验证的渲染端函数');
  vm.runInContext(appSource.slice(sectionStart, sectionEnd), context);
}

function renderer() {
  const form = { elements: {
    provider: { value: 'codex' }, model: { value: 'backup' }, consent: { checked: true },
    seconds: { valueAsNumber: 30 }, limit: { valueAsNumber: 1 }, cancel: {}, disable: {},
  } };
  const context = vm.createContext({
    document: { body: { append() {} }, createElement: () => ({
      querySelector: selector => selector === 'form' ? form : {}, showModal() {}, close() {},
    }) },
    Date: { now: () => 5000 }, state: {}, activeRepo: { repoPath: '/project' },
    getAiDefaults: provider => ({ provider: provider || 'codex', model: 'backup' }),
    inFlight: new Map(), blockedProviders: new Set(), startingShift: false, pausedByUser: false,
    lastSaveFailed: false, localDeadline: 100000, redactSecrets, showToast() {},
  });
  vm.runInContext(script, context);
  const tasks = [1, 2].map(id => ({ id, status: 'queued', provider: 'claude', model: 'original',
    worktree: { branchName: `task-${id}` }, sessionId: 'original-session', feedback: '保留反馈 token=private',
    budget: 8, spent: 1, verifyCmd: 'npm test', retries: 2 }));
  function authorize() {
    context.showFallbackSettings();
    form.onsubmit({ preventDefault() {} });
  }
  function start() {
    authorize();
    const providers = [...context.fallbackProviders(tasks)];
    Object.assign(context.state, { shiftStartedAt: 4000, shiftActive: true });
    for (const task of tasks) Object.assign(task, { shiftStartedAt: 4000, status: 'cooling_down' });
    return providers;
  }
  return { context, tasks, form, authorize, start };
}

test('预授权只对所选项目生效，可撤销，未勾选不授权', () => {
  const { context, tasks, form, authorize } = renderer();
  form.elements.consent.checked = false;
  authorize();
  assert.equal(context.fallbackProviders(tasks).length, 0);
  form.elements.consent.checked = true;
  authorize();
  context.activeRepo.repoPath = '/other';
  assert.equal(context.fallbackProviders(tasks).length, 0);
  context.activeRepo.repoPath = '/project';
  assert.deepEqual([...context.fallbackProviders(tasks)], ['codex']);
  form.elements.disable.onclick();
  assert.equal(context.fallbackProviders(tasks).length, 0);
});

test('限流仅安排退避，保留现场和门禁，清会话且脱敏，受最大切换次数约束', () => {
  const { context, tasks: [task, second], start } = renderer();
  assert.deepEqual(start(), ['codex']);
  const { worktree } = task;
  assert.equal(context.scheduleFallback(task, { ...limited, summary: 'raw output' }), true);
  assert.equal(task.worktree, worktree);
  assert.deepEqual([task.provider, task.model, task.sessionId, task.status, task.cooldownUntil], ['codex', 'backup', '', 'cooling_down', 35000]);
  assert.deepEqual([task.budget, task.spent, task.verifyCmd, task.retries], [8, 1, 'npm test', 2]);
  assert.match(task.feedback, /保留反馈.*已隐藏/);
  assert.doesNotMatch(task.feedback, /private|raw output|original-session/);
  assert.equal(context.scheduleFallback(second, limited), false);
  context.state.shiftActive = false;
  assert.equal(context.fallbackProviders([task, second]).length, 0);
  assert.equal(task.status, 'needs_human');
});

test('已计费、费用未知和旧预算残留均不阻止已授权的备用模型切换', () => {
  for (const cost of [{ costUsd: null }, { costUsd: undefined }, { costUsd: 0.01 }, { costUnknown: true }]) {
    const { context, tasks: [task], start } = renderer();
    Object.assign(task, { budget: 0, spent: 5, costUnknown: true, shiftCostUnknown: true });
    Object.assign(context.state, { totalBudget: 0, budgetTripped: true });
    assert.deepEqual(start(), ['codex']);
    assert.equal(context.scheduleFallback(task, { ...limited, ...cost }), true);
    assert.deepEqual([task.budget, task.spent, task.costUnknown, task.shiftCostUnknown], [0, 5, true, true]);
  }
});

test('服务故障可切换；拒绝取消、门禁、未知故障及越权重放', () => {
  const { context, tasks: [task], start } = renderer();
  start();
  for (const patch of [{ canceled: true }, { status: 'canceled' }, { guard: { ok: false } }, { verifyPassed: false },
    { gateResults: [{}] }, { verifyOutput: '门禁日志' }, { commitSha: 'already-committed' }, { deferred: true },
    { failureKind: 'network' }, { failureKind: 'auth' }, { status: 'needs_human' }]) {
    task.status = patch.status || limited.status;
    const original = { ...task };
    assert.equal(context.scheduleFallback(task, { ...limited, ...patch }), false);
    assert.deepEqual(task, original);
  }
  const service = { ...limited, status: 'needs_human', failureKind: 'service' };
  for (const [target, field, value] of [[context, 'localDeadline', 35000], [context, 'pausedByUser', true],
    [context, 'lastSaveFailed', true], [task, 'provider', 'codex'], [task, 'shiftStartedAt', 1], [context.state, 'shiftActive', false]]) {
    const before = target[field];
    target[field] = value;
    assert.equal(context.scheduleFallback(task, service), false);
    target[field] = before;
  }
  context.inFlight.set(task.id, { canceled: true });
  assert.equal(context.scheduleFallback(task, service), false);
  context.inFlight.clear();
  context.blockedProviders.add('codex');
  assert.equal(context.scheduleFallback(task, service), false);
  context.blockedProviders.clear();
  assert.equal(context.scheduleFallback(task, service), true);
});

test('本地派单忽略旧总预算、任务预算和 Codex 限额，不改写历史中断任务', () => {
  new vm.Script(appSource, { filename: 'renderer/index.html' });
  const tasks = ['claude', 'codex'].map(provider => ({ id: provider, provider, status: 'queued', budget: 0, spent: 5, costUnknown: true }));
  tasks.push({ id: 'history', status: 'budget_halted' });
  const activeRuns = new Map();
  const dispatchedTasks = [];
  const context = vm.createContext({
    state: { shiftActive: true, tasks, totalBudget: 0, spentBudget: 10, budgetTripped: true,
      codexRuns: 1, codexMinutes: 1, pauseUnknown: true, maxConcurrency: 2 },
    Date: { now: () => 5000 }, inFlight: activeRuns, localDeadline: 100000, resourceLimit: 2,
    blockedProviders: new Set(), lastSaveFailed: false, pausedByUser: false, startingShift: false,
    pollActiveScopes() {}, updateShiftTray() {}, allowResourceDispatch: () => true, hasScopeConflict: () => false,
    localShift: { getQueueEligibility: task => ({ ready: task.status === 'queued' }) },
    dispatchLocalTask(task) { dispatchedTasks.push(task.id); activeRuns.set(task.id, { task }); },
  });
  loadAppSection(context, 'function tickLocalShift()', 'async function dispatchLocalTask(');
  context.tickLocalShift();
  assert.deepEqual(dispatchedTasks, ['claude', 'codex']);
  assert.equal(tasks[2].status, 'budget_halted');
  assert.equal(context.state.spentBudget, 10);
});

test('本地已计费或费用未知的 Claude 与 Codex 限流均保留两次退避，取消后不重试', async () => {
  for (const provider of ['claude', 'codex']) {
    const task = { id: 'retry', provider, status: 'queued', budget: 0, spent: 5, retries: 2,
      shiftStartedAt: 4000, worktree: {}, logs: [] };
    const result = { ...limited, costUsd: 0.5, costUnknown: true, reason: '限流', verifyPassed: null };
    const context = vm.createContext({
      state: { shiftActive: true, shiftStartedAt: 4000, protectedPaths: [], verifyCmd: 'npm test' },
      activeRepo: { repoPath: '/project', branch: 'main' }, inFlight: new Map(),
      Date: { now: () => 5000 }, localDeadline: 1000000, navigator: { onLine: true }, offlineSince: 0,
      lastSaveFailed: false, pausedByUser: false, persistState: async () => true,
      provideDevelopmentRules: () => '', redactSecrets, redactReport: report => report,
      recordProviderResult() {}, scheduleFallback: () => false, addLocalLog() {}, renderAll() {}, tickLocalShift() {},
      desktop: { runLocalTask: async configuration => {
        assert.equal(Object.hasOwn(configuration, 'budgetUsd'), false);
        return result;
      } },
    });
    loadAppSection(context, 'async function dispatchLocalTask(', 'function handleDesktopEvent(');
    for (const [retryCount, expectedStatus, expectedCooldown] of [[1, 'cooling_down', 65000], [2, 'cooling_down', 125000], [3, 'needs_human', 125000]]) {
      await context.dispatchLocalTask(task, {});
      assert.deepEqual([task.rateRetries, task.status, task.cooldownUntil], [retryCount, expectedStatus, expectedCooldown]);
      assert.equal(Object.hasOwn(task, 'costUnknown'), false);
      assert.equal(context.state.shiftActive, true);
    }
    task.rateRetries = 0;
    task.cooldownUntil = 0;
    result.canceled = true;
    await context.dispatchLocalTask(task, {});
    assert.equal(task.status, 'needs_human');
    assert.equal(task.cooldownUntil, 0);
  }
});

test('演示执行忽略旧预算与熔断标记，不累计费用并保留历史中断', () => {
  const task = { id: 'demo', status: 'queued', provider: 'claude', branch: 'ns/demo', attempt: 0,
    simStep: 0, simOutcome: 'budget_halt', budget: 0, spent: 5, logs: [], diffs: [] };
  const historicalTask = { id: 'history', status: 'budget_halted' };
  const context = vm.createContext({
    state: { tasks: [task, historicalTask], shiftActive: true, totalBudget: 0, budgetTripped: true,
      spentBudget: 2, maxConcurrency: 1, rateLimited: false },
    depSatisfied: () => true, nowClock: () => '00:00:00', stopEngine() {}, showToast() {}, persistState() {}, renderAll() {},
    document: { getElementById: () => ({ value: 'npm test' }) },
  });
  loadAppSection(context, 'function tickOrchestrator()', '// ==================== HELPERS');
  for (let tickCount = 0; tickCount < 3; tickCount++) context.tickOrchestrator();
  assert.equal(task.status, 'ready_for_review');
  assert.equal(task.spent, 5);
  assert.equal(context.state.spentBudget, 2);
  assert.equal(historicalTask.status, 'budget_halted');
});
