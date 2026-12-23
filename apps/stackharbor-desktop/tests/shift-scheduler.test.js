'use strict';

const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { setImmediate: flush } = require('node:timers/promises');

// Capture stubs when the scheduler loads; no real CLI, Git, or filesystem access.
mock.method(require('../src/diagnostics'), 'sampleResources', async engine => ({ limit: engine.limit, reason: '资源限制' }));
mock.method(require('../src/preflight'), 'preflight', async () => ({ errors: [], warnings: [] }));
const archive = mock.method(require('../src/shift-history'), 'saveReport', () => {});
const { createShiftScheduler } = require('../src/shift-scheduler');
mock.restoreAll();

function fixture(tasks, settings = {}) {
  const queue = { shiftActive: true, shiftStartedAt: Date.now(), stopTime: new Date(Date.now() + 3600000).toTimeString().slice(0, 5),
    maxConcurrency: 3, ...settings,
    tasks: tasks.map((task, index) => ({ id: String(index), status: 'queued', provider: 'claude', attempt: 0, ...task })) };
  const state = { version: 1, selectedRepo: '/repo', repositories: {
    '/repo': { repo: { name: '项目', repoPath: '/repo', branch: 'main' }, queue }, '/other': { untouched: true },
  } };
  const messages = [];
  const calls = [];
  const operations = new Set();
  const engine = Object.assign(new EventEmitter(), {
    online: true, limit: 3, stopAll: mock.fn(), stopTask: mock.fn(),
    saveState(saved) { this.saved = saved; return { ok: true }; },
    loadState() { return this.saved; },
  });
  const guard = {
    observeSave(saved) { this.saved = saved; }, stop: mock.fn(),
    run(engine, task, config) {
      const saved = this.saved.repositories['/repo'].queue.tasks.find(candidate => candidate.id === task.id);
      assert.equal(saved.status, 'running');
      return new Promise(resolve => calls.push({ task, config, resolve }));
    },
  };
  const scheduler = createShiftScheduler({ engine, dispatchGuard: guard, isOnline: () => engine.online,
    send: payload => messages.push(payload), trackOperation(operation) {
      const completion = Promise.resolve().then(operation);
      operations.add(completion);
      return completion.finally(() => operations.delete(completion));
    } });
  return { engine, guard, scheduler, messages, calls, operations, start: options => scheduler.start(state, options),
    latest: () => messages.at(-1).snapshot.repositories['/repo'].queue,
    event: (type, data) => engine.emit('event', { type, taskId: '0', ...data }) };
}

const success = { status: 'pr_ready', commitSha: 'abc', verifyPassed: true, guard: { ok: true } };

function assertNoCostFields(...records) {
  const costFields = ['budget', 'budgetUsd', 'totalBudget', 'spent', 'spentBudget', 'shiftCostUsd',
    'costUsd', 'costUnknown', 'reviewCostUsd'];
  for (const record of records) {
    for (const field of costFields) {
      assert.equal(Object.hasOwn(record, field), false, `不应生成费用字段 ${field}`);
    }
  }
}

test('仅派发并报告已选任务，不产生费用，未选退避任务和无关循环依赖不受影响', async () => {
  const shiftStartedAt = Date.now();
  const { start, calls, latest, scheduler, event } = fixture([
    { status: 'cooling_down', shiftStartedAt, dependsOn: '0' }, { dependsOn: '2' },
    { status: 'approved', commitSha: 'accepted' }, {},
  ], { shiftStartedAt });
  start({ selectedTaskIds: ['1'], schedule: null });
  const original = latest().tasks[0];
  await flush();
  assert.deepEqual(calls.map(call => call.task.id), ['1']);
  assert.equal(calls[0].task.baseRef, 'accepted');
  assert.equal(scheduler.stopTask('0'), false);
  event('cost', { costUsd: 5 });
  calls[0].resolve({ ...success, costUsd: 1 });
  await flush();
  assert.equal(latest().shiftActive, false);
  assertNoCostFields(latest(), ...latest().tasks, ...latest().tasks.flatMap(task => task.runs || []));
  assert.deepEqual(latest().tasks[0], original);
  assert.equal(latest().tasks[3].status, 'queued');
  assert.deepEqual(latest().lastShiftReport.rows.map(row => row.id), ['1']);
});

test('拒绝非法范围、未选前置、循环、过期时间和超限周期', () => {
  const { start } = fixture([{ dependsOn: '1' }, { dependsOn: '0' }]);
  for (const selectedTaskIds of [[], ['0', '0'], ['missing'], ['0'], ['0', '1']]) assert.throws(() => start({ selectedTaskIds }));
  const single = fixture([{}]);
  for (const occurrences of [0, 31, 1.5]) assert.throws(() => single.start({ schedule: { mode: 'weekly', startAt: Date.now() + 60000, occurrences } }));
  assert.throws(() => single.start({ schedule: { mode: 'once', startAt: Date.now(), occurrences: 1 } }));
});

test('计划等待保持锁，暂停错过、休眠错过及取消均不执行', async context => {
  let now = Date.now();
  context.mock.method(Date, 'now', () => now);
  for (const action of ['pause', 'sleep', 'cancel']) {
    const { scheduler, start, latest, calls, messages } = fixture([{}]);
    const startAt = now + 10000;
    start({ schedule: { mode: 'night', startAt, occurrences: 1 } });
    assert.throws(start, /尚未结束/);
    assert.equal(latest().shiftActive, true);
    assert.equal(scheduler.controlSchedule('pause'), true);
    assert.deepEqual(messages.at(-1).schedule, { mode: 'night', nextAt: startAt, remaining: 1, paused: true });
    if (action === 'cancel') scheduler.controlSchedule('cancel');
    else {
      if (action === 'sleep') scheduler.controlSchedule('resume');
      now = startAt + (action === 'sleep' ? 60000 : 1);
      scheduler.resume();
    }
    await flush();
    assert.equal(calls.length, 0);
    assert.equal(latest().shiftActive, false);
    assert.equal(latest().tasks[0].status, 'queued');
    assert.equal(scheduler.controlSchedule('resume'), false);
  }
});

test('周期计划新建任务并重映射依赖，保留首轮工作区，忽略旧费用结果并继续后续轮次', async context => {
  let now = Date.now();
  context.mock.method(Date, 'now', () => now);
  const { scheduler, start, latest, event, calls, messages } = fixture([{}, { dependsOn: '0' }, { id: 'T-01' }]);
  const startAt = now + 10000;
  start({ selectedTaskIds: ['0', '1'], schedule: { mode: 'daily', startAt, occurrences: 2 } });
  assert.equal(calls.length, 0);
  now = startAt;
  scheduler.resume();
  await flush();
  event('worktree_created', { worktree: { branchName: 'first' } });
  calls[0].resolve({ ...success, costUsd: 2, costUnknown: true });
  await flush();
  calls[1].resolve({ ...success, costUsd: 1 });
  await flush();
  const firstRound = latest().tasks;
  assert.equal(messages.at(-1).schedule.remaining, 1);
  now = messages.at(-1).schedule.nextAt;
  scheduler.resume();
  await flush();
  assert.equal(calls[2].task.id, 'T-02');
  assert.equal(calls[2].task.worktree, undefined);
  assert.equal(Object.hasOwn(calls[2].task, 'budgetUsd'), false);
  calls[2].resolve({ ...success, commitSha: 'second' });
  await flush();
  assert.equal(calls[3].task.baseRef, 'second');
  calls[3].resolve(success);
  await flush();
  assert.deepEqual(latest().tasks.slice(0, 3), firstRound);
  assert.equal(latest().shiftActive, false);
  assertNoCostFields(latest(), ...latest().tasks, ...latest().tasks.flatMap(task => task.runs || []));
  assert.deepEqual(latest().lastShiftReport.rows.map(row => row.id), ['T-02', 'T-03']);
});

test('路径冲突串行并等待前置提交，不传预算参数且忽略旧费用事件', async () => {
  const { start, scheduler, calls, operations, event, latest, messages, engine } = fixture([
    { plannedFiles: ['src'] }, { plannedFiles: ['src/app.js'] }, {}, { dependsOn: '0' },
  ]);
  start();
  assert.throws(start, /尚未结束/);
  await flush();
  scheduler.resume();
  scheduler.resume();
  await flush();
  assert.deepEqual(calls.map(({ task }) => task.id), ['0', '2']);
  assert.ok(calls.every(({ task }) => !Object.hasOwn(task, 'budgetUsd')));
  assert.equal(operations.size, 2);
  const processInfo = { pid: 100, pgid: 99, phase: 'agent' };
  event('process_started', processInfo);
  assert.deepEqual(latest().tasks[0].processInfo, processInfo);
  event('process_finished');
  assert.equal(latest().tasks[0].processInfo, undefined);
  event('cost', { costUsd: 1.25 });
  event('review_cost', { costUsd: 0.5 });
  scheduler.pause();
  calls.forEach(call => call.resolve(success));
  await flush();
  assert.equal(calls.length, 2);
  scheduler.resume();
  await flush();
  assert.equal(calls[3].task.baseRef, 'abc');
  calls.slice(2).forEach(call => call.resolve(success));
  await flush();
  assert.equal(scheduler.snapshot(), null);
  assertNoCostFields(latest(), ...latest().tasks, ...latest().tasks.flatMap(task => task.runs || []));
  assert.equal(latest().lastShiftReport.rows.length, 4);
  assert.equal(latest().shiftActive, false);
  assert.equal(messages.at(-1).snapshot.repositories['/other'].untouched, true);
  assert.equal(engine.listenerCount('event'), 0);
  assert.equal(operations.size, 0);
});

test('failed start and final writes stay active until retry, without replay or duplicate archive', async () => {
  const { engine, start, scheduler, calls, messages, latest, guard } = fixture([{}]);
  const before = archive.mock.callCount();
  engine.saveState = () => ({ ok: false, error: '磁盘已满' });
  start();
  await flush();
  assert.equal(calls.length, 0);
  assert.equal(guard.saved, null);
  assert.match(messages.at(-1).saveError, /磁盘已满/);
  engine.saveState = saved => ({ ok: saved.repositories['/repo'].queue.shiftActive });
  scheduler.retrySave();
  await flush();
  calls[0].resolve(success);
  await flush();
  assert.ok(scheduler.snapshot());
  assert.equal(latest().shiftActive, true);
  assert.equal(archive.mock.callCount(), before);
  engine.saveState = () => ({ ok: true });
  assert.equal(scheduler.retrySave(), true);
  assert.equal(calls.length, 1);
  assert.equal(scheduler.snapshot(), null);
  assert.equal(archive.mock.callCount(), before + 1);
});

test('仅验证不调用模型也不修改尝试次数，不传预算参数', async () => {
  const processInfo = { pid: 417, pgid: 417, phase: 'verify' };
  const { start, calls, latest, event } = fixture([{ verifyOnly: true, attempt: 4, processInfo }, { verifyOnly: true, provider: 'codex' }]);
  start();
  await flush();
  assert.deepEqual(calls[0].task.processInfo, processInfo);
  assert.ok(calls.every(({ task }) => task.verifyOnly && !Object.hasOwn(task, 'budgetUsd')));
  event('verify_started');
  assert.equal(latest().tasks[0].status, 'verifying');
  calls.forEach(call => call.resolve({ ...success, attempt: 8 }));
  await flush();
  assert.equal(latest().tasks[0].attempt, 4);
  assert.equal(latest().tasks[0].verifyOnly, undefined);
  assertNoCostFields(latest(), ...latest().tasks, ...latest().tasks.flatMap(task => task.runs || []));
});

test('忽略旧预算、熔断、Codex 次数用时及费用未知暂停配置，新记录不含费用', async context => {
  let now = Date.now();
  context.mock.method(Date, 'now', () => now);
  const { start, calls, latest, event, engine, scheduler } = fixture([
    { budget: 0, spent: 5 }, { provider: 'codex' }, { provider: 'codex' },
  ], { maxConcurrency: 1, totalBudget: 0, spentBudget: 10, budgetTripped: true, pauseUnknown: true, codexRuns: 1, codexMinutes: 1 });
  start();
  await flush();
  assert.equal(calls.length, 1);
  assert.equal(Object.hasOwn(calls[0].task, 'budgetUsd'), false);
  event('cost', { costUsd: 100 });
  event('review_cost', { costUsd: 50 });
  assert.equal(engine.stopAll.mock.callCount(), 0);
  calls[0].resolve({ ...success, costUsd: 100, costUnknown: true, reviewCostUsd: 50 });
  await flush();
  assert.equal(calls.length, 2);
  now += 61000;
  scheduler.resume();
  await flush();
  assert.equal(engine.stopTask.mock.callCount(), 0);
  calls[1].resolve({ ...success, costUsd: null });
  await flush();
  assert.equal(calls.length, 3);
  calls[2].resolve(success);
  await flush();
  assert.equal(scheduler.snapshot(), null);
  assert.ok(latest().tasks.every(task => task.status === 'ready_for_review'));
  assertNoCostFields(...latest().tasks.slice(1), ...latest().tasks.flatMap(task => task.runs || []));
  assert.equal(Object.hasOwn(latest().tasks[0], 'costUnknown'), false);
  assert.equal(Object.hasOwn(latest().tasks[0], 'reviewCostUsd'), false);
});

test('offline recovery checks saved state, honors resource limit and stops only requested task', async () => {
  const { start, engine, calls, scheduler, latest } = fixture([{}, {}]);
  engine.online = false;
  engine.limit = 1;
  start();
  assert.equal(calls.length, 0);
  engine.online = true;
  scheduler.resume();
  await flush();
  assert.equal(calls.length, 1);
  scheduler.stopTask('0');
  assert.equal(engine.stopTask.mock.calls[0].arguments[0], '0');
  calls[0].resolve({ status: 'canceled' });
  await flush();
  calls[1].resolve(success);
  await flush();
  assert.deepEqual(latest().tasks.map(task => task.status), ['needs_human', 'ready_for_review']);
});

test('仅授权任务可切换备用模型，忽略旧费用结果且不生成费用字段', async () => {
  const { start, calls, latest, scheduler } = fixture([{}, {}].map(() => ({ worktree: { branchName: 'nightshift/test' } })));
  start({ fallbackGrant: { tasks: ['0', '1'], seconds: 60, limit: 2, provider: 'codex', model: 'fallback' } });
  await flush();
  calls.forEach((call, index) => call.resolve({ status: 'cooling_down', costUnknown: index > 0, costUsd: index, sessionId: 'old' }));
  await flush();
  assert.equal(latest().tasks[0].provider, 'codex');
  assert.equal(latest().tasks[0].sessionId, '');
  assert.equal(latest().tasks[1].provider, 'codex');
  assert.equal(latest().tasks[1].status, 'cooling_down');
  await scheduler.stop();
  assert.equal(latest().tasks[0].status, 'needs_human');
  assertNoCostFields(latest(), ...latest().tasks, ...latest().tasks.flatMap(task => task.runs || []));
});

test('Codex 和 Claude 均按退避次数重试服务端限流，旧费用结果不暂停队列也不写入记录', async context => {
  let now = Date.now();
  context.mock.method(Date, 'now', () => now);
  const { start, calls, latest, scheduler } = fixture([{ provider: 'codex' }, { provider: 'claude' }], { pauseUnknown: true });
  start();
  await flush();
  for (let round = 0; round < 3; round++) {
    const attempts = calls.slice(round * 2);
    assert.equal(attempts.length, 2);
    attempts.forEach(call => call.resolve({ status: 'cooling_down', costUnknown: true, costUsd: 1 }));
    await flush();
    if (round < 2) {
      assert.ok(latest().tasks.every(task => task.status === 'cooling_down'));
      now += (round === 0 ? 60000 : 120000) + 1;
      scheduler.resume();
      await flush();
    }
  }
  assert.equal(scheduler.snapshot(), null);
  assert.ok(latest().tasks.every(task => task.status === 'needs_human' && task.rateRetries === 3));
  assert.ok(latest().tasks.every(task => /两次退避/.test(task.reason)));
  assertNoCostFields(...latest().tasks, ...latest().tasks.flatMap(task => task.runs || []));
});

test('stopping a team cancels its active members and pending integration, without stopping unrelated work', async () => {
  const { start, scheduler, calls, engine, latest } = fixture([
    { id: 'team', teamMerge: true, collaborationId: 'group', dependsOn: ['left', 'right'], mergeSourceIds: ['left', 'right'] },
    { id: 'left', collaborationId: 'group', parentTaskId: 'team' },
    { id: 'right', collaborationId: 'group', parentTaskId: 'team' },
    { id: 'separate' },
  ]);
  start();
  await flush();
  assert.deepEqual(calls.map(call => call.task.id), ['left', 'right', 'separate']);
  assert.equal(scheduler.stopTask('team'), true);
  assert.deepEqual(engine.stopTask.mock.calls.map(call => call.arguments[0]), ['left', 'right']);
  assert.equal(engine.stopAll.mock.callCount(), 0);
  for (const call of calls) call.resolve(call.task.id === 'separate' ? success : { status: 'canceled' });
  await flush();
  assert.equal(latest().shiftActive, false);
  assert.equal(latest().tasks.find(task => task.id === 'team').status, 'needs_human');
  assert.equal(latest().tasks.find(task => task.id === 'separate').status, 'ready_for_review');
  assert.equal(calls.length, 3, 'The integration must not launch after team cancellation');
});
