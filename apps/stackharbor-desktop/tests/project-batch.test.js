'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { prepareBatch, startNextProject } = require('../src/project-batch');

test('跨仓库按选择顺序启动，保留独立限额，分支变化时不启动下一仓库', async () => {
  const repositories = {};
  for (const repoPath of ['/first', '/second']) {
    repositories[repoPath] = { repo: { repoPath, branch: 'main' }, queue: {
      maxConcurrency: 3, stopTime: '07:30', verifyCmd: 'true', totalBudget: 10,
      tasks: [{ id: 'T-01', status: 'queued', provider: 'claude' }],
    } };
  }
  const snapshot = { repositories };
  const now = new Date(2026, 11, 20, 23).getTime();
  const check = async () => ({ errors: [], warnings: [] });
  const plans = await prepareBatch(snapshot, ['/second', '/first'], 1, check, now);
  const launches = [];
  const scheduler = { start: (state, options) => launches.push({ state, options }) };
  const inspect = repoPath => ({ valid: true, repoPath, branch: 'main' });
  const guard = { prepare() {} };
  startNextProject(snapshot, plans, {}, scheduler, guard, inspect, now);
  assert.equal(launches[0].state.selectedRepo, '/second');
  assert.equal(launches[0].options.globalLimit, 1);
  assert.equal(launches[0].state.repositories['/second'].queue.maxConcurrency, 3);
  assert.throws(() => startNextProject(snapshot, plans, {}, scheduler, guard, () => ({...inspect('/first'), branch: 'other'}), now), /分支/);
  assert.equal(launches.length, 1);
  await assert.rejects(prepareBatch(snapshot, ['/first', '/first'], 1, check), /不同/);
  await assert.rejects(prepareBatch(snapshot, ['/first'], 4, check), /槽位/);
});

test('Codex 任务与 Codex 交叉审查的预检不要求安装 Claude，旧审查保持 Claude', async () => {
  const profile = { repo: { repoPath: '/repo', branch: 'main', name: 'repo' }, queue: {
    stopTime: '07:30', verifyCmd: 'true', totalBudget: 10, tasks: [{ id: 'T-01', status: 'queued', provider: 'codex' }],
    crossReview: { enabled: true, provider: 'codex', model: 'configured-model' },
  } };
  const snapshot = { repositories: { '/repo': profile } };
  const checked = [];
  const preflight = async config => { checked.push(config.providers); return { errors: [], warnings: [] }; };
  const plans = await prepareBatch(snapshot, ['/repo'], 1, preflight);
  assert.deepEqual(checked[0], ['codex']);
  assert.match(plans[0].detail, /交叉审查 codex\/configured-model/);
  assert.doesNotMatch(plans[0].detail, /预算|限额|美元/);
  delete profile.queue.crossReview.provider;
  await prepareBatch(snapshot, ['/repo'], 1, preflight);
  assert.deepEqual(checked[1], ['codex', 'claude']);
});
