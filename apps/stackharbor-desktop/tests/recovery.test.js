'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { randomUUID } = require('crypto');
const { execFileSync } = require('child_process');
const { NightShiftDesktopEngine } = require('../src/engine');
const { inspectRecovery } = require('../src/recovery');

function fixture(context) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-recovery-'));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repoPath = path.join(root, 'repo');
  fs.mkdirSync(repoPath);
  const git = (...args) => execFileSync('git', args, { cwd: repoPath, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  git('commit', '-qm', 'base', '--allow-empty');
  const engine = new NightShiftDesktopEngine(root);
  const slug = `task-${randomUUID()}`;
  const worktreePath = path.join(engine._worktreeRoot(), slug);
  const branchName = `nightshift/${slug}`;
  const baseSha = git('rev-parse', 'HEAD');
  git('worktree', 'add', '-q', '-b', branchName, worktreePath, baseSha);
  fs.writeFileSync(path.join(worktreePath, 'result'), 'change');
  const task = { id: 'recovery', worktree: { worktreePath, branchName, baseSha }, verifyOnly: true, attempt: 2, retries: 3 };
  const config = { repoPath, verifyCmd: 'true', claudeCmd: '/usr/bin/false', codexCmd: '/usr/bin/false' };
  const events = [];
  engine.on('event', event => events.push(event));
  return { engine, task, config, events, git, worktreePath };
}

test('仅验证复用已有改动，记录基线及门禁进程，提交后仍需人工验收', async context => {
  const { engine, task, config, events, git } = fixture(context);
  const result = await engine.runLocalTask(task, { ...config, baselineEnabled: true });
  assert.equal(result.status, 'pr_ready', result.reason);
  assert.equal(result.attempt, 2);
  assert.equal(git('rev-parse', 'HEAD'), task.worktree.baseSha);
  assert.equal(git('show', `${result.commitSha}:result`), 'change');
  assert.equal(engine.confirmReview(task.id, config.repoPath, task.worktree, result.commitSha).ok, true);
  const lifecycle = events.filter(event => event.type.startsWith('process_'));
  assert.deepEqual(lifecycle.map(event => [event.type, event.phase]), [
    ['process_started', 'baseline'], ['process_finished', 'baseline'],
    ['process_started', 'verify'], ['process_finished', 'verify'],
  ]);
  for (const [start, end] of [[lifecycle[0], lifecycle[1]], [lifecycle[2], lifecycle[3]]]) {
    assert.ok(start.pid > 1);
    assert.equal(start.pid, start.pgid);
    assert.equal(end.pid, start.pid);
    assert.equal(end.pgid, start.pgid);
  }
});

test('仅验证失败不修复，交叉审查开启时不调用模型也不进入验收', async context => {
  const { engine, task, config, events, git } = fixture(context);
  const failure = await engine.runLocalTask(task, { ...config, verifyCmd: 'echo failed; exit 1' });
  assert.equal(failure.status, 'needs_human');
  assert.equal(failure.verifyPassed, false);
  const review = await engine.runLocalTask(task, { ...config, crossReview: { enabled: true } });
  assert.equal(review.status, 'needs_human');
  assert.match(review.reason, /交叉审查/);
  assert.equal(git('rev-parse', task.worktree.branchName), task.worktree.baseSha);
  assert.deepEqual(events.filter(event => event.type === 'process_started').map(event => event.phase), ['verify', 'verify']);
});

test('仅验证拒绝缺失或非法 Worktree、受保护路径及门禁改写', async context => {
  const { engine, task, config, events, worktreePath, git } = fixture(context);
  for (const worktree of [null, { ...task.worktree, worktreePath: config.repoPath }]) {
    await assert.rejects(engine.runLocalTask({ ...task, worktree }, config), /Worktree/);
  }
  const blocked = await engine.runLocalTask(task, { ...config, protectedPaths: ['result'] });
  assert.equal(blocked.guard.ok, false);
  assert.equal(events.some(event => event.type === 'process_started'), false);
  const mutated = await engine.runLocalTask(task, { ...config, verifyCmd: 'echo changed > result' });
  assert.equal(mutated.status, 'needs_human');
  assert.match(mutated.reason, /修改了代码/);
  assert.equal(git('-C', worktreePath, 'rev-parse', 'HEAD'), task.worktree.baseSha);
});

test('CLI 事件可供恢复复核；存活、未知或无权限的进程组阻止普通续跑和仅验证', async context => {
  const { engine, task, config, events } = fixture(context);
  await engine._spawnWithTimeout('/bin/sh', ['-c', 'true'], config.repoPath, { taskId: task.id }, 5000, 'agent');
  const [start, end] = events;
  assert.equal(start.type, 'process_started');
  assert.equal(end.type, 'process_finished');
  assert.equal(start.phase, 'agent');
  assert.equal((await inspectRecovery(engine, config.repoPath, { ...task, processInfo: end })).safe, true);
  for (const processInfo of [{ pid: process.pid, pgid: process.pid }, {}, { pid: 1, pgid: 1 }]) {
    for (const verifyOnly of [false, true]) {
      await assert.rejects(engine.runLocalTask({ ...task, processInfo, verifyOnly }, config), /进程/);
    }
  }
  const probes = [];
  context.mock.method(process, 'kill', (target, signal) => {
    probes.push([target, signal]);
    throw Object.assign(new Error('permission denied'), { code: 'EPERM' });
  });
  assert.equal((await inspectRecovery(engine, config.repoPath, { ...task, processInfo: start })).safe, false);
  assert.deepEqual(probes, [[-start.pgid, 0]]);
});
