'use strict';

const { test, mock } = require('node:test');
const macGitTest = process.platform === 'darwin' ? test : test.skip;
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { NightShiftDesktopEngine } = require('../src/engine');
const { createDispatchGuard } = require('../src/dispatch-guard');
const { loadTeam, saveTeamEntry, saveProjectGrant, compileRolePolicy } = require('../src/team-store');
const { wrapCommand } = require('../src/execution-policy');
const { prepareTeamQueue } = require('../src/team-preparation');
const { listReports } = require('../src/shift-history');

// The scheduler captures these imports. Keep real state, dispatch, Git and gates.
mock.method(require('../src/diagnostics'), 'sampleResources', async () => ({ limit: 2, reason: 'Test capacity' }));
mock.method(require('../src/preflight'), 'preflight', async () => ({ errors: [], warnings: [] }));
const { createShiftScheduler } = require('../src/shift-scheduler');
mock.restoreAll();

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function makeGrant(overrides = {}) {
  return {
    roleIds: ['planner', 'developer', 'reviewer'], providers: ['codex', 'claude'],
    accountIds: ['codex-cli', 'claude-cli'], skillIds: [], mcpTools: [],
    permissions: { read: true, write: true, commands: [] }, ...overrides,
  };
}

function saveGrant(fixture, overrides) {
  return saveProjectGrant(fixture.engine.userDataDir, fixture.repoPath, makeGrant(overrides),
    loadTeam(fixture.engine.userDataDir).revision);
}

function createFixture(context, authorized = true) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-team-integration-')));
  const repoPath = path.join(root, 'repository');
  fs.mkdirSync(repoPath);
  const identity = {
    GIT_AUTHOR_NAME: 'Team Integration Test', GIT_AUTHOR_EMAIL: 'team-integration@example.invalid',
    GIT_COMMITTER_NAME: 'Team Integration Test', GIT_COMMITTER_EMAIL: 'team-integration@example.invalid',
  };
  const previousEnvironment = Object.fromEntries(Object.keys(identity).map(name => [name, process.env[name]]));
  Object.assign(process.env, identity);
  const git = (...argumentsValue) => execFileSync('git', argumentsValue, {
    cwd: repoPath, encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...identity },
  }).trim();
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repoPath, 'README.md'), 'Integration fixture\n');
  git('add', 'README.md');
  git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'Initial integration fixture');
  const engine = new NightShiftDesktopEngine(path.join(root, 'data'));
  const events = [];
  engine.on('event', event => events.push(structuredClone(event)));
  const spawnWithTimeout = engine._spawnWithTimeout;
  context.mock.method(engine, '_spawnWithTimeout', function (command, ...argumentsValue) {
    assert.equal(command, '/bin/sh', 'Integration tests must never launch a real model CLI');
    return spawnWithTimeout.call(this, command, ...argumentsValue);
  });
  context.after(() => {
    engine.stopAll();
    fs.rmSync(root, { recursive: true, force: true });
    for (const [name, value] of Object.entries(previousEnvironment)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const fixture = { root, repoPath, engine, git, events, originalHead: git('rev-parse', 'HEAD') };
  if (authorized) saveGrant(fixture);
  return fixture;
}

function assertNoCostFields(value, location = 'result') {
  if (!value || typeof value !== 'object') return;
  for (const [field, child] of Object.entries(value)) {
    assert.doesNotMatch(field, /cost|budget|billing|price|spent/i, `${location}.${field} must not track cost`);
    assertNoCostFields(child, `${location}.${field}`);
  }
}

function installRoleModels(fixture, options = {}) {
  const metrics = { created: [], closed: [], active: 0, peak: 0, calls: [] };
  fixture.engine.roleModelFactory = async ({ policy, signal }) => {
    const adapter = { roleId: policy.role.id, provider: policy.provider, index: metrics.created.length };
    metrics.created.push(adapter);
    metrics.active++;
    metrics.peak = Math.max(metrics.peak, metrics.active);
    let closed = false;
    return {
      async callModel(request) {
        const input = JSON.parse(request.input);
        metrics.calls.push({ roleId: policy.role.id, provider: policy.provider, input });
        assert.equal(request.signal, signal);
        if (options.respond) return options.respond({ policy, signal, input, adapter, request });
        if (policy.role.kind === 'plan') return JSON.stringify({ type: 'final', summary: 'Plan: implement the two independent files.' });
        if (policy.role.kind === 'review') return JSON.stringify({ type: 'final', summary: 'Review found no blocking issues.', severity: 'none' });
        const filename = options.filename || (input.task.includes('WRITE left.txt') ? 'left.txt' : 'right.txt');
        if (!input.history.length) {
          await options.beforeWrite?.({ filename, policy, signal });
          return JSON.stringify({ type: 'tool', name: 'write_file', arguments: { path: filename, content: `${filename} implemented\n` } });
        }
        assert.equal(input.history.length, 1);
        assert.equal(input.history[0].tool, 'write_file');
        assert.deepEqual(input.history[0].result, {
          path: filename, bytes: Buffer.byteLength(`${filename} implemented\n`), written: true,
        });
        return JSON.stringify({ type: 'final', summary: `Implemented ${filename} using the approved host tool.` });
      },
      async close() {
        assert.equal(closed, false, 'Each model adapter must close exactly once');
        closed = true;
        metrics.active--;
        metrics.closed.push(adapter);
      },
    };
  };
  return metrics;
}

const crossReview = { enabled: true, roleId: 'reviewer', provider: 'claude', rounds: 1, blockLevel: 'high' };

macGitTest('developer uses host write_file, passes real gates and role review, and commits only to its worktree', { timeout: 15000 }, async context => {
  const fixture = createFixture(context);
  const metrics = installRoleModels(fixture, { filename: 'implementation.txt' });
  const result = await fixture.engine.runLocalTask({
    id: 'developer-task', runtime: 'codex', roleId: 'developer', title: 'Implement a scoped file', prompt: 'Write the approved file.',
  }, { repoPath: fixture.repoPath, verifyCmd: 'test -f implementation.txt', crossReview });
  assert.equal(result.status, 'pr_ready', result.reason);
  assert.match(result.commitSha, /^[a-f0-9]{40,64}$/);
  assert.equal(result.verifyPassed, true);
  assert.equal(result.gateResults.length, 1);
  assert.equal(result.gateResults[0].passed, true);
  assert.equal(result.roleSnapshot.role.id, 'developer');
  assert.equal(result.roleSnapshot.repoPath, fixture.repoPath);
  assert.equal(result.roleSnapshot.permissions.write, true);
  assert.deepEqual(result.roleSnapshot, compileRolePolicy(fixture.engine.userDataDir, fixture.repoPath, { roleId: 'developer' }));
  assert.deepEqual(result.changedFiles, ['implementation.txt']);
  assert.equal(fixture.git('show', `${result.commitSha}:implementation.txt`), 'implementation.txt implemented');
  assert.equal(fixture.git('-C', result.worktreePath, 'status', '--porcelain'), '');
  assert.equal(fixture.git('rev-parse', 'HEAD'), fixture.originalHead);
  assert.equal(fs.existsSync(path.join(fixture.repoPath, 'implementation.txt')), false);
  assert.ok(fixture.events.some(event => event.type === 'role_tool' && event.tool === 'write_file' && event.status === 'completed'));
  assert.deepEqual(metrics.created.map(adapter => [adapter.roleId, adapter.provider]), [['developer', 'codex'], ['reviewer', 'claude']]);
  assert.equal(result.reviewResults[0].severity, 'none');
  assert.equal(result.reviewResults[0].status, 'passed');
  assert.equal(metrics.active, 0);
  assert.equal(metrics.closed.length, metrics.created.length);
  assertNoCostFields(result);
  assertNoCostFields(fixture.events);
});

macGitTest('read-only planner delivers a persisted report artifact without a commit or fabricated test pass', { timeout: 15000 }, async context => {
  const fixture = createFixture(context);
  const metrics = installRoleModels(fixture);
  const result = await fixture.engine.runLocalTask({
    id: 'planner-task', runtime: 'codex', roleId: 'planner', title: 'Plan without modifying code',
  }, { repoPath: fixture.repoPath, verifyCmd: 'exit 89' });
  assert.equal(result.status, 'pr_ready', result.reason);
  assert.equal(result.reportOnly, true);
  assert.equal(result.commitSha, '');
  assert.equal(result.verifyPassed, null);
  assert.deepEqual(result.gateResults, []);
  assert.deepEqual(result.changedFiles, []);
  assert.equal(result.artifact.kind, 'plan');
  assert.equal(result.artifact.roleId, 'planner');
  assert.equal(result.artifact.summary, result.summary);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fixture.engine.userDataDir, 'role-artifacts', `${result.artifact.id}.json`), 'utf8')), result.artifact);
  assert.equal(fixture.git('-C', result.worktreePath, 'rev-parse', 'HEAD'), fixture.originalHead);
  assert.equal(fixture.events.some(event => event.type === 'verify_started'), false);
  assert.equal(metrics.created.length, 1);
  assert.equal(metrics.active, 0);
  assertNoCostFields(result);
});

test('missing project authorization rejects before creating a model or worktree', { timeout: 15000 }, async context => {
  const fixture = createFixture(context, false);
  const metrics = installRoleModels(fixture);
  const originalWorktrees = fixture.git('worktree', 'list', '--porcelain');
  await assert.rejects(fixture.engine.runLocalTask({
    id: 'unauthorized-task', runtime: 'codex', roleId: 'developer', title: 'Must not start',
  }, { repoPath: fixture.repoPath, verifyCmd: 'true' }), { code: 'TEAM_NOT_AUTHORIZED' });
  assert.equal(metrics.created.length, 0);
  assert.equal(fixture.engine.activeRuns.size, 0);
  assert.equal(fixture.git('worktree', 'list', '--porcelain'), originalWorktrees);
  assert.equal(fixture.events.length, 0);
});

macGitTest('authorization revoked after gates blocks staging and commit, not just delivery of the result', async context => {
  const fixture = createFixture(context);
  installRoleModels(fixture, { filename: 'not-committed.txt' });
  fixture.engine.on('event', event => {
    if (event.type === 'verify_finished') saveGrant(fixture, { roleIds: [] });
  });
  const result = await fixture.engine.runLocalTask({ id: 'revoked-before-commit', runtime: 'codex', roleId: 'developer', title: 'Do not commit' },
    { repoPath: fixture.repoPath, verifyCmd: 'true' });
  assert.equal(result.status, 'needs_human');
  assert.equal(result.commitSha, '');
  assert.equal(fixture.git('-C', result.worktreePath, 'rev-parse', 'HEAD'), fixture.originalHead);
  assert.equal(fixture.git('-C', result.worktreePath, 'diff', '--cached', '--name-only'), '');
});

test('service failure after an approved command is marked for manual review instead of automatic fallback or replay',
  { skip: process.platform !== 'darwin' }, async context => {
    const fixture = createFixture(context);
    const command = 'printf requested > side-effect.txt';
    const source = loadTeam(fixture.engine.userDataDir).roles.find(role => role.id === 'developer');
    saveTeamEntry(fixture.engine.userDataDir, 'roles', { ...source, id: 'command-role', preset: false,
      permissions: { read: true, write: true, commands: [command] } }, loadTeam(fixture.engine.userDataDir).revision);
    saveGrant(fixture, { roleIds: ['command-role'], permissions: { read: true, write: true, commands: [command] } });
    fixture.engine.wrapCommand = wrapCommand;
    const metrics = installRoleModels(fixture, { respond: ({ input }) => {
      if (!input.history.length) return JSON.stringify({ type: 'tool', name: 'run_command', arguments: { command } });
      throw Object.assign(new Error('Service is temporarily unavailable'), { kind: 'service' });
    } });
    const result = await fixture.engine.runLocalTask({ id: 'external-operation', runtime: 'codex', roleId: 'command-role', retries: 2, title: 'Single operation' },
      { repoPath: fixture.repoPath, verifyCmd: 'true' });
    assert.equal(result.status, 'needs_human');
    assert.equal(result.sideEffects, true);
    assert.equal(result.failureKind, 'external_uncertain');
    assert.equal(metrics.created.length, 1);
    assert.equal(fs.readFileSync(path.join(result.worktreePath, 'side-effect.txt'), 'utf8'), 'requested');
    assert.ok(fixture.events.some(event => event.sideEffects === true));
  });

macGitTest('revoking the real grant after a model turn blocks its pending write_file request', { timeout: 15000 }, async context => {
  const fixture = createFixture(context);
  const metrics = installRoleModels(fixture, {
    respond() {
      saveGrant(fixture, { roleIds: [] });
      return JSON.stringify({ type: 'tool', name: 'write_file', arguments: { path: 'revoked.txt', content: 'must not be written\n' } });
    },
  });
  const result = await fixture.engine.runLocalTask({
    id: 'revoked-task', runtime: 'codex', roleId: 'developer', title: 'Revoke before the host tool',
  }, { repoPath: fixture.repoPath, verifyCmd: 'true' });
  assert.equal(result.status, 'needs_human');
  assert.match(result.reason, /authoriz|policy|grant/i);
  assert.equal(metrics.calls.length, 1);
  assert.equal(metrics.active, 0);
  assert.equal(result.commitSha, '');
  assert.equal(result.verifyPassed, null);
  assert.equal(fs.existsSync(path.join(result.worktreePath, 'revoked.txt')), false);
  assert.equal(fixture.events.some(event => event.type === 'role_tool'), false);
  assert.equal(fixture.git('-C', result.worktreePath, 'rev-parse', 'HEAD'), fixture.originalHead);
  assertNoCostFields(result);
});

macGitTest('canceling an in-flight role aborts the model, closes it and prevents late tool execution', { timeout: 15000 }, async context => {
  const fixture = createFixture(context);
  const started = createDeferred();
  const lateResponse = createDeferred();
  let modelSignal;
  const metrics = installRoleModels(fixture, {
    respond({ signal }) {
      modelSignal = signal;
      started.resolve();
      return lateResponse.promise;
    },
  });
  const completion = fixture.engine.runLocalTask({
    id: 'canceled-task', runtime: 'codex', roleId: 'developer', title: 'Cancel a pending model request',
  }, { repoPath: fixture.repoPath, verifyCmd: 'true' });
  await started.promise;
  assert.deepEqual(fixture.engine.stopTask('canceled-task'), { ok: true });
  const result = await completion;
  assert.equal(result.status, 'canceled', result.reason);
  assert.equal(modelSignal.aborted, true);
  assert.equal(metrics.active, 0);
  assert.equal(metrics.closed.length, 1);
  assert.equal(fixture.engine.activeRuns.size, 0);
  lateResponse.resolve(JSON.stringify({ type: 'tool', name: 'write_file', arguments: { path: 'late.txt', content: 'must not be written\n' } }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fs.existsSync(path.join(result.worktreePath, 'late.txt')), false);
  assert.equal(fixture.events.some(event => event.type === 'role_tool'), false);
  assert.equal(result.commitSha, '');
  assert.equal(result.verifyPassed, null);
  assertNoCostFields(result);
});

function createScheduledTeam(context, fixture) {
  const startedAt = Date.now();
  const queue = {
    shiftActive: true, shiftStartedAt: startedAt,
    stopTime: new Date(startedAt + 3600000).toTimeString().slice(0, 5), maxConcurrency: 2,
    protectedPaths: ['.env*', 'migrations/*', 'package-lock.json'], crossReview,
    tasks: [{
      id: 'team-task', title: 'Parallel team delivery', prompt: 'Implement both approved files',
      status: 'queued', provider: 'codex', model: '', attempt: 0, retries: 0,
      verifyCmd: 'test -f left.txt && test -f right.txt',
      teamPlan: { steps: [
        { stepId: 'plan', roleId: 'planner', title: 'Plan', prompt: 'Plan the independent work.', dependsOn: [] },
        { stepId: 'left', roleId: 'developer', title: 'Left', prompt: 'WRITE left.txt', dependsOn: ['plan'] },
        { stepId: 'right', roleId: 'developer', title: 'Right', prompt: 'WRITE right.txt', dependsOn: ['plan'] },
      ] },
    }],
  };
  const options = prepareTeamQueue(fixture.engine.userDataDir, fixture.repoPath, queue, { selectedTaskIds: ['team-task'], globalLimit: 2 });
  // Expansion inherits the parent's command; independent branches cannot see each other's file.
  for (const child of queue.tasks.filter(task => task.parentTaskId)) child.verifyCmd = 'true';
  const state = { version: 1, selectedRepo: fixture.repoPath, repositories: {
    [fixture.repoPath]: { repo: { name: 'Integration repository', repoPath: fixture.repoPath, branch: 'main' }, queue },
  } };
  assert.deepEqual(fixture.engine.saveState(state), { ok: true });
  const dispatchGuard = createDispatchGuard();
  dispatchGuard.prepare({ repoPath: fixture.repoPath, providers: ['codex', 'claude'] });
  const finished = createDeferred();
  const messages = [];
  const operations = new Set();
  const scheduler = createShiftScheduler({
    engine: fixture.engine, dispatchGuard, isOnline: () => true,
    send(message) {
      messages.push(message);
      if (message.snapshot.repositories[fixture.repoPath].queue.shiftActive === false) finished.resolve(message);
    },
    trackOperation(operation) {
      const completion = Promise.resolve().then(operation);
      operations.add(completion);
      completion.then(() => operations.delete(completion), () => operations.delete(completion));
      return completion;
    },
  });
  context.after(async () => {
    await scheduler.stop();
    await Promise.allSettled([...operations]);
  });
  return { scheduler, state, options, messages, finished, operations };
}

macGitTest('real scheduler dispatches developers once, archives handoffs and keeps main unchanged until manual acceptance', { timeout: 30000 }, async context => {
  const fixture = createFixture(context);
  const developersReady = createDeferred();
  const pendingDevelopers = new Set();
  const metrics = installRoleModels(fixture, {
    async beforeWrite({ filename }) {
      pendingDevelopers.add(filename);
      if (pendingDevelopers.size === 2) developersReady.resolve();
      await developersReady.promise;
    },
  });
  const scheduled = createScheduledTeam(context, fixture);
  scheduled.scheduler.start(scheduled.state, scheduled.options);
  const message = await scheduled.finished.promise;
  await Promise.all([...scheduled.operations]);
  const queue = message.snapshot.repositories[fixture.repoPath].queue;
  const parent = queue.tasks.find(task => task.id === 'team-task');
  const children = queue.tasks.filter(task => task.parentTaskId === parent.id);
  assert.equal(queue.shiftActive, false);
  assert.equal(parent.status, 'ready_for_review', JSON.stringify(queue.tasks.map(task => ({ id: task.id, status: task.status, reason: task.reason }))));
  assert.equal(parent.verify.test, 'pass');
  assert.match(parent.commitSha, /^[a-f0-9]{40,64}$/);
  assert.equal(fixture.git('show', `${parent.commitSha}:left.txt`), 'left.txt implemented');
  assert.equal(fixture.git('show', `${parent.commitSha}:right.txt`), 'right.txt implemented');
  assert.equal(fixture.git('rev-parse', 'HEAD'), fixture.originalHead);
  assert.equal(fixture.git('symbolic-ref', 'HEAD'), 'refs/heads/main');
  assert.equal(fs.existsSync(path.join(fixture.repoPath, 'left.txt')), false);
  assert.equal(fs.existsSync(path.join(fixture.repoPath, 'right.txt')), false);
  assert.equal(new Set([...children, parent].map(task => task.worktree.worktreePath)).size, children.length + 1);
  const planner = children.find(task => task.stepId === 'plan');
  assert.equal(planner.reportOnly, true);
  assert.equal(planner.commitSha, '');
  assert.equal(planner.verify.test, 'pending');
  for (const child of children.filter(task => task.roleId === 'developer')) {
    assert.equal(child.status, 'ready_for_review', child.reason);
    assert.equal(child.roleSnapshot.role.id, 'developer');
    assert.equal(child.runs.length, 1, `${child.id} must never be dispatched twice`);
    assert.equal(child.handoffs.length, 1);
    assert.equal(child.handoffs[0].sourceTaskId, planner.id);
    assert.equal(child.handoffs[0].artifactId, planner.artifact.id);
    assert.equal(child.handoffs[0].state, 'completed');
    assert.match(child.artifactInputs[0].summary, /Plan:/);
    assert.deepEqual(child.runs[0].handoffs, child.handoffs);
    assert.equal(fixture.git('merge-base', '--is-ancestor', child.commitSha, parent.commitSha), '');
  }
  assert.equal(parent.handoffs.length, 2);
  assert.ok(parent.handoffs.every(handoff => handoff.state === 'completed'));
  assert.equal(metrics.created.filter(adapter => adapter.roleId === 'developer').length, 2);
  assert.equal(metrics.created.filter(adapter => adapter.roleId === 'planner').length, 1);
  assert.equal(metrics.created.filter(adapter => adapter.roleId === 'reviewer').length, 3);
  assert.equal(metrics.peak, 2, 'Two developer models must actually overlap');
  assert.equal(metrics.active, 0);
  assert.equal(metrics.closed.length, metrics.created.length);
  for (const snapshot of scheduled.messages.map(entry => entry.snapshot.repositories[fixture.repoPath].queue)) {
    assert.ok(snapshot.tasks.filter(task => ['running', 'verifying'].includes(task.status)).length <= 2, 'Global task concurrency must include reviews');
  }
  assert.equal(fixture.engine.activeRuns.size, 0);
  assert.equal(scheduled.scheduler.snapshot(), null);
  // Persisted JSON omits optional undefined properties present in live snapshots.
  assert.deepEqual(fixture.engine.loadState().repositories[fixture.repoPath].queue, JSON.parse(JSON.stringify(queue)));
  assert.equal(queue.lastShiftReport.rows.length, children.length + 1);
  assert.equal(queue.lastShiftReport.rows.find(row => row.id === planner.id).test, 'pending');
  const archived = listReports(fixture.engine.userDataDir, fixture.repoPath);
  assert.equal(archived.length, 1);
  assert.deepEqual(archived[0].rows.map(row => row.id), queue.lastShiftReport.rows.map(row => row.id));
  assertNoCostFields(queue);
  assertNoCostFields(archived);
  assert.deepEqual(queue.lastShiftReport.rows.find(row => row.id === parent.id).handoffs, parent.handoffs,
    'The final shift report must retain the completed team handoffs');
  assert.deepEqual(archived[0].rows.find(row => row.id === parent.id).handoffs, parent.handoffs,
    'Archived shift reports must retain the completed team handoffs');
  const archivedParent = archived[0].rows.find(row => row.id === parent.id);
  assert.equal(archivedParent.commitSha, parent.commitSha);
  assert.equal(archivedParent.baseSha, parent.worktree.baseSha);
  assert.deepEqual(archivedParent.codeSourceIds, parent.codeSourceIds);
  assert.deepEqual(archivedParent.teamCheckpoint.sourceCommits, parent.teamCheckpoint.sourceCommits);
  const accepted = fixture.engine.mergeReviewedTask(parent.id, fixture.repoPath, parent.worktree, parent.commitSha,
    queue.protectedPaths, 'main');
  assert.equal(accepted.worktreeRemoved, true);
  assert.equal(fixture.git('rev-parse', 'main'), parent.commitSha);
  assert.equal(fs.readFileSync(path.join(fixture.repoPath, 'left.txt'), 'utf8'), 'left.txt implemented\n');
});

macGitTest('recurring team plans create fresh task, worktree, collaboration and handoff identities for the next round', { timeout: 30000 }, async context => {
  let now = Date.now();
  context.mock.method(Date, 'now', () => now);
  const fixture = createFixture(context);
  const metrics = installRoleModels(fixture);
  const scheduled = createScheduledTeam(context, fixture);
  const queue = scheduled.state.repositories[fixture.repoPath].queue;
  queue.tasks = [{ id: 'recurring-team', title: 'Recurring planning team', prompt: 'Plan only', provider: 'codex', status: 'queued',
    teamPlan: { steps: [{ stepId: 'plan', roleId: 'planner', title: 'Plan', prompt: 'Report only', dependsOn: [] }] } }];
  const options = prepareTeamQueue(fixture.engine.userDataDir, fixture.repoPath, queue, { selectedTaskIds: ['recurring-team'],
    schedule: { mode: 'daily', startAt: now + 60000, occurrences: 2 } });
  scheduled.scheduler.start(scheduled.state, options);
  assert.equal(metrics.created.length, 0);
  now += 60000;
  scheduled.scheduler.resume();
  for (let attempt = 0; attempt < 500 && scheduled.messages.at(-1)?.schedule?.remaining !== 1; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const waiting = scheduled.messages.at(-1);
  assert.equal(waiting.schedule?.remaining, 1, 'First round must finish and return to the schedule wait state');
  const firstQueue = waiting.snapshot.repositories[fixture.repoPath].queue;
  const firstParent = firstQueue.tasks.find(task => task.id === 'recurring-team');
  const firstStep = firstQueue.tasks.find(task => task.parentTaskId === firstParent.id);
  now = waiting.schedule.nextAt;
  scheduled.scheduler.resume();
  const finished = await scheduled.finished.promise;
  await Promise.allSettled([...scheduled.operations]);
  const completed = finished.snapshot.repositories[fixture.repoPath].queue;
  assert.equal(completed.tasks.length, 4);
  const nextParent = completed.tasks.find(task => task.teamMerge && task.id !== firstParent.id);
  const nextStep = completed.tasks.find(task => task.parentTaskId === nextParent.id);
  assert.equal(nextParent.status, 'ready_for_review', nextParent.reason);
  assert.notEqual(nextParent.collaborationId, firstParent.collaborationId);
  assert.notEqual(nextStep.worktree.worktreePath, firstStep.worktree.worktreePath);
  assert.notEqual(nextStep.artifact.id, firstStep.artifact.id);
  assert.notEqual(nextParent.handoffs[0].id, firstParent.handoffs[0].id);
  assert.equal(nextStep.runs.length, 1);
  assert.equal(nextStep.roleVersion, firstStep.roleVersion);
  assert.equal(metrics.created.length, 2);
  assert.equal(fixture.git('rev-parse', 'main'), fixture.originalHead);
});
