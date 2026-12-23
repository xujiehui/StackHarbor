'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDispatchGuard } = require('../src/dispatch-guard');
const { checkDependencies } = require('../src/renderer/local-shift');

function prepareQueue(provider) {
  const guard = createDispatchGuard();
  const config = { repoPath: '/repo', providers: [provider] };
  const tasks = ['first', 'second'].map(identifier => ({ id: identifier, provider, status: 'running', budget: 2, spent: 0 }));
  const queue = { tasks, shiftActive: true, spentBudget: 0, totalBudget: 2, maxConcurrency: 2, codexRuns: 2 };
  guard.prepare(config);
  guard.observeSave({ selectedRepo: '/repo', repositories: { '/repo': { queue } } });
  return { guard, config };
}

test('等待计划禁止派发，周期换轮只允许新白名单并重新锚定截止时间', async () => {
  let now = new Date(2026, 11, 20, 12).getTime();
  const guard = createDispatchGuard(() => now);
  const config = { repoPath: '/repo', providers: ['codex'] };
  const tasks = ['first', 'second'].map(identifier => ({ id: identifier, provider: 'codex', status: 'running', spent: 0 }));
  const queue = { shiftActive: true, shiftStartedAt: now, stopTime: '13:00', maxConcurrency: 1, tasks };
  const snapshot = { selectedRepo: '/repo', repositories: { '/repo': { queue } } };
  const engine = { runLocalTask: task => task.id };
  guard.prepare(config);
  guard.observeSave(structuredClone(snapshot), []);
  await assert.rejects(guard.run(engine, { id: 'first', runtime: 'codex' }, config));
  now += 86400000;
  queue.shiftStartedAt = now;
  guard.observeSave(snapshot, ['second']);
  await assert.rejects(guard.run(engine, { id: 'first', runtime: 'codex' }, config));
  assert.equal(await guard.run(engine, { id: 'second', runtime: 'codex' }, config), 'second');
});

test('跨午夜写盘跨过截止点：保留队列，不滚动至次日，也不影响在途任务', async () => {
  let currentTime = new Date(2026, 11, 20, 23, 59).getTime();
  const guard = createDispatchGuard(() => currentTime);
  const config = { repoPath: '/repo', providers: ['codex'] };
  const tasks = ['first', 'second'].map(identifier => ({ id: identifier, provider: 'codex', status: 'running', spent: 0 }));
  const queue = { shiftActive: true, shiftStartedAt: currentTime, stopTime: '00:01', maxConcurrency: 2, tasks };
  const snapshot = { selectedRepo: '/repo', repositories: { '/repo': { queue } } };
  guard.prepare(config);
  guard.observeSave(snapshot);
  const launched = [];
  let finish;
  const engine = { runLocalTask(task) {
    launched.push(task.id);
    return new Promise(resolve => { finish = resolve; });
  } };
  const active = guard.run(engine, { id: 'first', runtime: 'codex' }, config);
  currentTime += 120000;
  guard.observeSave(snapshot);
  const nextTask = { id: 'second', runtime: 'codex' };
  assert.equal((await guard.run(engine, nextTask, config)).deferred, true);
  finish('completed');
  assert.equal(await active, 'completed');
  guard.prepare(config);
  guard.observeSave(snapshot);
  assert.equal((await guard.run(engine, nextTask, config)).deferred, true);
  assert.deepEqual(launched, ['first']);
});

test('旧预算不限制派单，仍拒绝重复任务、超出并发和写盘失败后的派单', async () => {
  const { guard, config } = prepareQueue('claude');
  const completions = [];
  const engine = { runLocalTask: () => new Promise(resolve => completions.push(resolve)) };
  const first = { id: 'first', runtime: 'claude', budgetUsd: 100 };
  const second = { id: 'second', runtime: 'claude', budgetUsd: 100 };
  const running = [guard.run(engine, first, config), guard.run(engine, second, config)];
  assert.equal(completions.length, 2);
  await assert.rejects(guard.run(engine, first, config), /重复分发|并发上限/);
  completions.forEach(complete => complete());
  await Promise.all(running);
  guard.observeSave(null);
  await assert.rejects(guard.run(engine, second, config), /尚未保存/);
});

test('Codex 重试和其它任务不受旧执行次数限制，不再向引擎传递限额函数', async () => {
  const { guard, config } = prepareQueue('codex');
  const engine = { runLocalTask: (task, options) => {
    assert.equal(options.claimCodexAttempt, undefined);
    return task.id;
  } };
  const task = { id: 'first', runtime: 'codex', budgetUsd: 0 };
  for (let attempt = 0; attempt < 4; attempt++) assert.equal(await guard.run(engine, task, config), 'first');
  assert.equal(await guard.run(engine, { ...task, id: 'second' }, config), 'second');
});

test('启动前识别缺失依赖和循环依赖', () => {
  const first = { id: 'first', status: 'queued', dependsOn: 'second' };
  assert.match(checkDependencies([first]), /不存在/);
  assert.match(checkDependencies([first, { id: 'second', status: 'queued', dependsOn: 'first' }]), /循环/);
});
