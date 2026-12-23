'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const source = require('node:fs').readFileSync(require.resolve('../src/renderer/projects.js'), 'utf8');

function fixture() {
  const repositories = {};
  for (const name of ['web', 'api']) {
    const repoPath = `/${name}`;
    repositories[repoPath] = { repo: { name, repoPath, branch: 'main' },
      queue: { tasks: [{ status: 'queued' }], activeTab: 'monitor', verifyCmd: `test-${name}` } };
  }
  const context = {
    repositories, state: repositories['/web'].queue, activeRepo: repositories['/web'].repo,
    modeReady: true, switchingRepo: false, demoMode: false, backgroundActive: false,
    startingShift: false, stoppingLocal: false, inFlight: new Map(), localActionId: null,
    loadFailed: false, lastSaveFailed: false, persistState: async () => true,
    desktop: { inspectProject: async repoPath => ({ valid: true, repoPath, branch: 'main' }) },
    document: { getElementById: () => ({}) }, updateModeControls() {}, renderAll() {},
    batches: [], startProjectBatch(paths, limit) { context.batches.push([[...paths], limit]); },
  };
  vm.runInNewContext(source, context);
  return context;
}

test('最近访问倒序，收藏、分组与搜索可以组合筛选', () => {
  const context = fixture();
  Object.assign(context.repositories['/api'], { favorite: true, group: '服务', lastVisitedAt: 100 });
  const names = (...filters) => Array.from(context.listProjects(...filters), profile => profile.repo.name);
  assert.deepEqual(names(''), ['api', 'web']);
  assert.deepEqual(names(' API ', true, '服务'), ['api']);
  assert.deepEqual(names('web', true), []);
  assert.deepEqual(names('服务', false, '其他'), []);
});

test('切换恢复目标项目队列并记录最近访问，保存失败时还原', async () => {
  const context = fixture();
  context.persistState = async () => false;
  await assert.rejects(context.switchProject('/api'), /保存/);
  assert.equal(context.state, context.repositories['/web'].queue);
  assert.equal(context.repositories['/api'].lastVisitedAt, undefined);
  context.persistState = async () => true;
  await context.switchProject('/api');
  assert.equal(context.state, context.repositories['/api'].queue);
  assert.equal(context.state.verifyCmd, 'test-api');
  assert.equal(context.repositories['/web'].queue.activeTab, 'monitor');
  assert.ok(context.repositories['/api'].lastVisitedAt > 0);
});

test('批次正在执行或检查期间开始执行均拒绝切换', async () => {
  const context = fixture();
  context.state.shiftActive = true;
  await assert.rejects(context.switchProject('/api'), /请先结束当前批次/);
  context.state.shiftActive = false;
  context.desktop.inspectProject = async repoPath => {
    context.backgroundActive = true;
    return { valid: true, repoPath, branch: 'main' };
  };
  await assert.rejects(context.switchProject('/api'), /请先结束当前批次/);
  assert.equal(context.activeRepo.repoPath, '/web');
  assert.equal(context.switchingRepo, false);
});

test('仓库路径或分支变化阻止切换和整批排班', async () => {
  const context = fixture();
  for (const change of [{ repoPath: '/other' }, { branch: 'dev' }, { valid: false }]) {
    context.desktop.inspectProject = async repoPath => ({ valid: true, repoPath, branch: 'main',
      ...(repoPath === '/api' ? change : {}) });
    await assert.rejects(context.switchProject('/api'), /路径|分支/);
    await assert.rejects(context.scheduleProjects(['/web', '/api'], 2), /路径|分支/);
  }
  assert.deepEqual(context.batches, []);
  assert.equal(context.activeRepo.repoPath, '/web');
});

test('仅提交非空排班和 1–3 整数上限，保持选择顺序', async () => {
  const context = fixture();
  const selection = new Set(['/api', '/web']);
  for (const limit of [0, 1.5, 4, NaN]) await assert.rejects(context.scheduleProjects(selection, limit), /上限/);
  await assert.rejects(context.scheduleProjects([], 2), /请选择/);
  await context.scheduleProjects(selection, 3);
  assert.deepEqual(context.batches, [[['/api', '/web'], 3]]);
});
