'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { NightShiftDesktopEngine } = require('../src/engine');
const { listWorktrees, assertCleanupAllowed } = require('../src/worktree-manager');

function fixture(context) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift manager-')));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const engine = new NightShiftDesktopEngine(path.join(directory, 'data'));
  const repoPath = path.join(directory, 'repo');
  fs.mkdirSync(repoPath);
  const git = (...args) => execFileSync('git', args, { cwd: repoPath, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.org');
  git('config', 'commit.gpgsign', 'false');
  git('commit', '-qm', 'base', '--allow-empty');
  const slug = `task-${randomUUID()}`;
  const branchName = `nightshift/${slug}`;
  const worktreePath = path.join(engine._worktreeRoot(), slug);
  const worktree = { branchName, worktreePath, baseSha: git('rev-parse', 'HEAD') };
  git('worktree', 'add', '-q', '-b', branchName, worktreePath);
  fs.writeFileSync(path.join(worktreePath, 'file'), 'test');
  git('-C', worktreePath, 'add', 'file');
  git('-C', worktreePath, 'commit', '-qm', 'task');
  const task = { id: '123', title: 'test', status: 'merged', worktree, baseBranch: 'main', commitSha: git('rev-parse', branchName) };
  const save = tasks => {
    engine.loadState = () => ({ repositories: { [repoPath]: { queue: { tasks, protectedPaths: [] } } } });
  };
  save([]);
  const list = () => listWorktrees(engine, repoPath);
  const check = () => assertCleanupAllowed(engine, task.id, repoPath, worktree, task.commitSha, task.baseBranch);
  return { engine, repoPath, git, task, save, list, check };
}

test('only managed worktrees are listed; orphan and unreviewed tasks cannot be cleaned', async context => {
  const { engine, repoPath, git, task, save, list, check } = fixture(context);
  git('worktree', 'add', '-q', '--detach', path.join(repoPath, '..', 'unmanaged'));
  git('merge', '--ff-only', task.worktree.branchName);
  const entries = await list();
  assert.equal(entries.length, 1);
  const [entry] = entries;
  assert.equal(entry.orphan, true);
  assert.equal(entry.canCleanup, false);
  assert.equal(engine.getWorktreePath(repoPath, entry.worktree), task.worktree.worktreePath);
  assert.ok(entry.sizeBytes > 0 && entry.modifiedAt > 0);
  assert.throws(check);
  save([{ ...task, status: 'ready_for_review' }]);
  assert.equal((await list())[0].canCleanup, false);
  assert.throws(check);
  save([task, { ...task, id: '456' }]);
  assert.throws(check);
});

test('cleanup requires verified ancestry, matching task, clean worktree and no active run', async context => {
  const { engine, git, task, save, list, check } = fixture(context);
  save([task]);
  assert.equal((await list())[0].canCleanup, false);
  git('merge', '--ff-only', task.worktree.branchName);
  const [entry] = await list();
  assert.equal(entry.taskTitle, task.title);
  assert.equal(entry.canCleanup, true);
  assert.doesNotThrow(check);
  engine.activeRuns.set(task.id, {});
  assert.throws(check);
  engine.activeRuns.clear();
  git('config', 'status.showUntrackedFiles', 'no');
  fs.writeFileSync(path.join(task.worktree.worktreePath, 'untracked'), 'local changes');
  assert.equal((await list())[0].canCleanup, false);
  save([]);
  assert.throws(check);
});
