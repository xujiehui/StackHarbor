'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { previewMerge, readActiveScope } = require('../src/conflicts');
const { applyTaskScope, hasScopeConflict, acceptanceRows } = require('../src/renderer/task-scope');

test('快进预判只读，识别已合入、目标未检出、脏工作区和分叉', async context => {
  const repo = mkdtempSync(join(tmpdir(), 'nightshift-preview-'));
  context.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  const file = join(repo, 'file');
  writeFileSync(file, 'base');
  git('add', 'file');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  git('switch', '-qc', 'task');
  writeFileSync(file, 'task');
  git('commit', '-qam', 'task');
  const commit = git('rev-parse', 'HEAD');
  assert.match((await previewMerge(repo, 'main', commit)).message, /切换/);
  git('switch', '-q', 'main');
  const index = join(repo, '.git', 'index');
  const originalIndex = readFileSync(index);
  assert.equal((await previewMerge(repo, 'main', commit)).ok, true);
  assert.deepEqual(readFileSync(index), originalIndex);
  assert.equal(git('rev-parse', 'HEAD'), base);
  assert.equal(readFileSync(file, 'utf8'), 'base');
  writeFileSync(file, 'local');
  assert.match((await previewMerge(repo, 'main', commit)).message, /未提交/);
  assert.equal(readFileSync(file, 'utf8'), 'local');
  git('commit', '-qam', 'local');
  assert.match((await previewMerge(repo, 'main', commit)).message, /分叉/);
  assert.match((await previewMerge(repo, 'main', base)).message, /已包含/);
  assert.equal((await previewMerge(repo, 'main', 'HEAD')).ok, false);
  assert.equal((await previewMerge(repo, 'main~1', commit)).ok, false);
  assert.equal((await previewMerge(repo, 'missing', commit)).ok, false);
});

test('只读轮询真实 Worktree，覆盖提交、暂存、未暂存和未跟踪文件，拒绝伪造路径', async context => {
  const { NightShiftDesktopEngine } = require('../src/engine');
  const repo = mkdtempSync(join(tmpdir(), 'nightshift-scope-'));
  context.after(() => rmSync(repo, { recursive: true, force: true }));
  const engine = new NightShiftDesktopEngine(join(repo, 'data'));
  engine.activeRuns.set('active', { taskId: 'active' });
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'tracked'), 'base');
  git('add', 'tracked');
  git('commit', '-qm', 'base');
  const slug = `task-${require('node:crypto').randomUUID()}`;
  const worktreePath = join(engine._worktreeRoot(), slug);
  const worktree = { worktreePath, branchName: `nightshift/${slug}`, baseSha: git('rev-parse', 'HEAD') };
  git('worktree', 'add', '-q', '-b', worktree.branchName, worktreePath);
  writeFileSync(join(worktreePath, 'committed'), 'new');
  git('-C', worktreePath, 'add', 'committed');
  git('-C', worktreePath, 'commit', '-qm', 'task');
  writeFileSync(join(worktreePath, 'tracked'), 'changed');
  writeFileSync(join(worktreePath, 'staged'), 'staged');
  git('-C', worktreePath, 'add', 'staged');
  writeFileSync(join(worktreePath, '新 文件\n名'), 'new');
  const read = metadata => readActiveScope(engine, repo, 'active', metadata);
  assert.deepEqual((await read(worktree)).sort(), ['committed', 'staged', 'tracked', '新 文件\n名']);
  await assert.rejects(read({ ...worktree, worktreePath: repo }), /无效/);
  await assert.rejects(read({ ...worktree, baseSha: '--help' }), /无效/);
  git('-C', worktreePath, 'switch', '-q', '--detach');
  await assert.rejects(read(worktree), /切换/);
  engine.activeRuns.clear();
  await assert.rejects(read(worktree), /不在运行/);
});

test('轮询合并并发请求、限频、提示重叠并阻止后续派单，不污染重跑任务', async () => {
  let now = 10000;
  let calls = 0;
  let finish;
  const messages = [];
  const tasks = ['A', 'B'].map(id => ({ id, worktree: {} }));
  const inFlight = new Map(tasks.map(task => [task.id, { task }]));
  const sandbox = {
    Date: { now: () => now }, activeRepo: { repoPath: '/repo' }, inFlight,
    showToast: message => messages.push(message),
    desktop: { readActiveScope: () => { calls++; return ['shared.js']; } },
  };
  require('node:vm').runInNewContext(readFileSync(require.resolve('../src/renderer/task-scope'), 'utf8'), sandbox);
  const blocked = file => sandbox.hasScopeConflict({ id: 'C', plannedFiles: [file] }, tasks);
  const first = sandbox.pollActiveScopes();
  assert.equal(sandbox.pollActiveScopes(), first);
  await first;
  await sandbox.pollActiveScopes();
  assert.equal(calls, 2);
  assert.match(messages[0], /#A.*#B.*shared.js/);
  assert.equal(inFlight.size, 2);
  assert.ok(blocked('shared.js'));
  now += 6000;
  await sandbox.pollActiveScopes();
  assert.equal(messages.length, 1);
  now += 6000;
  sandbox.desktop.readActiveScope = (_, id) => id === 'A' ? new Promise(resolve => { finish = resolve; }) : [];
  const pending = sandbox.pollActiveScopes();
  inFlight.set('A', { task: tasks[0] });
  finish(['stale.js']);
  await pending;
  assert.equal(blocked('stale.js'), false);
  assert.equal(blocked('shared.js'), false);
});

test('计划路径规范化，核对在途实际文件，忽略自己、相似前缀及旧任务', () => {
  const task = { id: 'A', plannedFiles: ['./src/lib/../app.js'] };
  assert.ok(hasScopeConflict(task, [{ plannedFiles: ['src\\app.js'] }]));
  assert.ok(hasScopeConflict(task, [{ diffs: [{ file: 'src/app.js' }] }]));
  assert.ok(hasScopeConflict(task, [{ changedFiles: ['src/app.js'] }]));
  assert.ok(hasScopeConflict(task, [{ plannedFiles: ['src/'] }]));
  assert.equal(hasScopeConflict(task, [{ plannedFiles: ['/src/app.js', '../src/app.js'] }]), false);
  assert.equal(hasScopeConflict(task, [{ ...task }, {}, { plannedFiles: ['src/app.jsx'] }]), false);
});

test('逐项展示证据，不用整体门禁或其他条目的结果代替人工确认', context => {
  const fields = { plannedFiles: './src/app.js\nsrc/app.js', acceptanceCriteria: '重复请求\n边界条件\n截图' };
  global.document = { getElementById: name => ({ value: fields[name] }) };
  context.after(() => { delete global.document; });
  const task = applyTaskScope({ prompt: '修复', verify: { test: 'pass' } });
  assert.deepEqual(task.plannedFiles, ['src/app.js']);
  assert.match(task.prompt, /2\. 边界条件/);
  task.diffs = [{ file: 'src/app.js' }];
  task.aiSummary = ['[验收1] src/app.js:12，单测成功\n[验收3] 无证据'];
  const rows = acceptanceRows(task);
  assert.equal(rows.length, 3);
  assert.match(rows[0], /变更文件：src\/app.js/);
  assert.match(rows[0], /未核实/);
  for (const row of rows) assert.match(row, /待人工确认/);
  for (const row of rows.slice(1)) assert.match(row, /暂无对应证据/);
  assert.deepEqual(acceptanceRows({}), []);
});
