'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { resolveDependencyBase } = require('../src/dependency-base');
const { dependencyIds, checkDependencies, getQueueEligibility } = require('../src/renderer/local-shift');

test('兼容单前置，多前置全部通过后按声明顺序返回提交', () => {
  const first = { id: 'first', status: 'approved', commitSha: 'one' };
  const second = { id: 'second', status: 'merged', commitSha: 'two' };
  const task = { status: 'queued', dependsOn: ['second', 'first'] };
  assert.deepEqual(dependencyIds({}), []);
  assert.deepEqual(dependencyIds({ dependsOn: 'first' }), ['first']);
  assert.deepEqual(getQueueEligibility({ ...task, dependsOn: [] }, []), { ready: true });
  for (const dependsOn of ['first', ['first']]) {
    assert.deepEqual(getQueueEligibility({ ...task, dependsOn }, [first]), { ready: true, baseRef: 'one' });
  }
  const index = new Map([first, second].map(candidate => [candidate.id, candidate]));
  assert.deepEqual(getQueueEligibility(task, index), { ready: true, baseRefs: ['two', 'one'] });
  for (const tasks of [[second], [second, { ...first, status: 'running' }], [second, { ...first, commitSha: '' }]]) {
    assert.deepEqual(getQueueEligibility(task, tasks), { blocked: true });
  }
});

test('共享前置不误判，第二条依赖路径也检查循环、缺失和丢弃', () => {
  const root = { id: 'root', status: 'queued', dependsOn: ['left', 'right'] };
  const left = { id: 'left', status: 'queued', dependsOn: 'shared' };
  const right = { id: 'right', status: 'cooling_down', dependsOn: ['shared', 'root'] };
  const tasks = [root, left, { id: 'shared', status: 'queued' }];
  assert.equal(checkDependencies([...tasks, { ...right, dependsOn: 'shared' }]), '');
  assert.match(checkDependencies([...tasks, right]), /循环/);
  assert.match(checkDependencies(tasks), /不存在/);
  assert.match(checkDependencies([...tasks, { ...right, status: 'discarded' }]), /丢弃/);
});

test('仅选择包含全部前置的输入提交，分叉要求人工汇合且不修改目标', async context => {
  const repo = mkdtempSync(join(tmpdir(), 'nightshift-dependencies-'));
  context.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  const file = join(repo, 'file');
  writeFileSync(file, 'base');
  git('add', 'file');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  const tree = git('rev-parse', 'HEAD^{tree}');
  const left = git('commit-tree', tree, '-p', base, '-m', 'left');
  const right = git('commit-tree', tree, '-p', base, '-m', 'right');
  const combined = git('commit-tree', tree, '-p', left, '-p', right, '-m', 'combined');
  writeFileSync(file, 'dirty');
  const index = join(repo, '.git', 'index');
  const originalIndex = readFileSync(index);
  assert.equal(await resolveDependencyBase(repo, [left, base]), left);
  assert.equal(await resolveDependencyBase(repo, [left, combined, right]), combined);
  assert.equal(await resolveDependencyBase(repo, [left, left]), left);
  await assert.rejects(resolveDependencyBase(repo, [left, right]), /人工汇合/);
  await assert.rejects(resolveDependencyBase(repo, ['HEAD']), /完整提交号/);
  assert.equal(git('rev-parse', 'main'), base);
  assert.equal(git('symbolic-ref', 'HEAD'), 'refs/heads/main');
  assert.deepEqual(readFileSync(index), originalIndex);
  assert.equal(readFileSync(file, 'utf8'), 'dirty');
});
