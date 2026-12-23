'use strict';

const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setImmediate: flush } = require('node:timers/promises');
const { listReports, updateEvidence } = require('../src/shift-history');
mock.method(require('../src/diagnostics'), 'sampleResources', async () => ({ limit: 1 }));
const { createShiftScheduler } = require('../src/shift-scheduler');
mock.restoreAll();

function assertNoCostFields(...records) {
  const costFields = ['budget', 'budgetUsd', 'totalBudget', 'spent', 'spentBudget', 'shiftCostUsd',
    'costUsd', 'costUnknown', 'reviewCostUsd', 'known', 'unknown'];
  for (const record of records) {
    for (const field of costFields) {
      assert.equal(Object.hasOwn(record, field), false, `不应生成费用字段 ${field}`);
    }
  }
}

async function execute(context, fields, simulate) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-runs-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const engine = Object.assign(new EventEmitter(), { userDataDir: directory, saveState: () => ({ ok: true }) });
  const task = { id: 'task', provider: 'claude', status: 'queued', attempt: 0, ...fields };
  const queue = { shiftStartedAt: Date.now(), shiftActive: true, maxConcurrency: 1,
    tasks: [task], stopTime: new Date(Date.now() + 3600000).toTimeString().slice(0, 5) };
  let latest;
  const scheduler = createShiftScheduler({ engine, isOnline: () => true, trackOperation: operation => Promise.resolve().then(operation),
    send: message => { latest = message.snapshot.repositories.repo.queue; },
    dispatchGuard: { observeSave() {}, stop() {}, run: (engine, input) => simulate(input, (type, details) =>
      engine.emit('event', { type, taskId: task.id, ...details })) } });
  scheduler.start({ selectedRepo: 'repo', repositories: { repo: { repo: { repoPath: '/repo', branch: 'main' }, queue } } });
  await flush();
  assert.equal(latest.shiftActive, false);
  return { latest, task: latest.tasks[0], directory };
}

test('自动修复分轮保留执行证据，忽略旧费用事件和最终汇总', async context => {
  const source = { requirementId: 'R1', requirementVersion: 2, conversationId: 'C1' };
  const { task, latest, directory } = await execute(context, source, (input, emit) => {
    emit('worktree_created', { worktree: { baseSha: 'base', branchName: 'feature' } });
    for (const attempt of [1, 1, 2]) {
      emit('agent_started', { attempt });
      emit('cost', { costUsd: 0.75 });
    }
    emit('cost', { runId: input.runId, costUsd: 3 });
    emit('review_cost', { costUsd: 2 });
    return { status: 'pr_ready', costUsd: 1.5, costUnknown: true, reviewCostUsd: 2,
      commitSha: 'new', changedFiles: ['index.js'], verifyPassed: true, guard: { ok: true } };
  });
  assertNoCostFields(latest, task, ...task.runs);
  assert.deepEqual(task.runs.map(record => record.attempt), [1, 2]);
  assert.deepEqual(task.runs.map(record => record.status), ['failed', 'ready_for_review']);
  const [first, last] = task.runs;
  assert.notEqual(first.id, last.id);
  for (const record of task.runs) {
    assert.equal(record.runId, record.id);
    assert.equal(record.taskId, task.id);
    for (const [field, value] of Object.entries(source)) assert.equal(record[field], value);
  }
  assert.equal(first.failureKind, 'verify');
  assert.equal(last.baseSha, 'base');
  assert.equal(last.commitSha, 'new');
  assert.deepEqual(last.verify, { test: 'pass', diffGuard: 'pass' });
  assert.deepEqual(last.changedFiles, ['index.js']);
  updateEvidence(directory, '/repo', latest.shiftStartedAt, task.id, { statusCode: 'approved' });
  const [row] = listReports(directory, '/repo')[0].rows;
  assert.deepEqual(row.runIds, [first.id, last.id]);
  assertNoCostFields(row);
  for (const [field, value] of Object.entries(source)) assert.equal(row[field], value);
});

test('快速任务保留旧记录，只有返回值时补全状态而不记录费用', async context => {
  const { task, latest } = await execute(context, { runs: [{ id: 'old' }] }, () => ({
    status: 'pr_ready', costUsd: 1, costUnknown: true, reviewCostUsd: 2,
  }));
  assert.equal(task.runs.length, 2);
  assert.deepEqual(task.runs[0], { id: 'old' });
  assert.equal(task.runs[1].requirementId, null);
  assert.equal(task.runs[1].status, 'ready_for_review');
  assertNoCostFields(latest, task, ...task.runs);
});

test('未实际派单不产生运行记录', async context => {
  const { task, latest } = await execute(context, {}, () => ({ deferred: true }));
  assert.deepEqual(task.runs, []);
  assertNoCostFields(latest, task);
});
