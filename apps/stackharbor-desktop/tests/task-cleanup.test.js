'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isHistoryTask, getTaskRemovalReason, getHistoryCleanupTasks } = require('../src/renderer/local-shift');

test('only final history without a worktree can be cleaned; unexecuted deletion remains available', () => {
  for (const status of ['merged', 'approved', 'published', 'discarded']) {
    const task = { id: 'history', status, commitSha: 'saved-commit', logs: [{ msg: 'saved log' }] };
    assert.equal(isHistoryTask(task), true);
    assert.equal(getTaskRemovalReason(task, [task]), '');
    assert.deepEqual(getHistoryCleanupTasks([task]), [task]);
    task.worktree = { worktreePath: '/preserved-worktree' };
    assert.ok(getTaskRemovalReason(task, [task]));
    assert.deepEqual(getHistoryCleanupTasks([task]), []);
  }
  const queued = { id: 'queued', status: 'queued' };
  assert.equal(getTaskRemovalReason(queued, [queued]), '');
  assert.deepEqual(getHistoryCleanupTasks([queued]), []);
  queued.worktree = { worktreePath: '/retry-worktree' };
  assert.ok(getTaskRemovalReason(queued, [queued]));
  for (const status of ['running', 'verifying', 'cooling_down', 'ready_for_review', 'needs_human', 'budget_halted', 'unknown']) {
    const task = { id: 'preserved', status };
    assert.equal(isHistoryTask(task), false);
    assert.ok(getTaskRemovalReason(task, [task]));
    assert.deepEqual(getHistoryCleanupTasks([task]), []);
  }
});

test('single removal preserves dependencies and collaboration references, including final consumers', () => {
  const source = { id: 'source', status: 'merged' };
  for (const reference of [
    { dependsOn: 'source' }, { dependsOn: ['other', 'source'] }, { parentTaskId: 'source' },
    { mergeSourceIds: ['source'] }, { teamBusinessDependsOn: ['source'] }, { codeSourceIds: ['source'] },
  ]) {
    for (const status of ['queued', 'discarded', 'approved']) {
      const consumer = { id: 'consumer', status, ...reference };
      assert.ok(getTaskRemovalReason(source, [source, consumer]));
    }
  }
  assert.equal(getTaskRemovalReason(source, [source, { id: 'unrelated', status: 'queued', dependsOn: 'other' }]), '');
});

test('bulk cleanup retains transitive dependencies and all sources needed by surviving tasks', () => {
  const tasks = [
    { id: 'ancestor', status: 'merged' },
    { id: 'parent', status: 'approved', dependsOn: 'ancestor' },
    { id: 'queued', status: 'queued', dependsOn: ['parent'] },
    { id: 'team-parent', status: 'merged', mergeSourceIds: ['team-source'] },
    { id: 'team-source', status: 'approved', codeSourceIds: ['code-source'] },
    { id: 'code-source', status: 'merged' },
    { id: 'team-child', status: 'discarded', parentTaskId: 'team-parent', worktree: {} },
    { id: 'business-source', status: 'published' },
    { id: 'review', status: 'ready_for_review', teamBusinessDependsOn: ['business-source'] },
    { id: 'removable', status: 'discarded' },
  ];
  const before = structuredClone(tasks);
  assert.deepEqual(getHistoryCleanupTasks(tasks), [tasks.at(-1)]);
  assert.deepEqual(getHistoryCleanupTasks([...tasks].reverse()), [tasks.at(-1)]);
  assert.deepEqual(tasks, before, 'Eligibility checks must not mutate queue records');
});

test('bulk cleanup can remove a complete final chain or cycle together without dangling surviving references', () => {
  const tasks = [
    { id: 'parent', status: 'merged' },
    { id: 'child', status: 'approved', dependsOn: 'parent' },
    { id: 'cycle-first', status: 'discarded', dependsOn: 'cycle-second' },
    { id: 'cycle-second', status: 'discarded', dependsOn: 'cycle-first' },
    { id: 'queued', status: 'queued' },
  ];
  assert.ok(getTaskRemovalReason(tasks[0], tasks), 'A parent cannot be removed individually');
  assert.deepEqual(getHistoryCleanupTasks(tasks), tasks.slice(0, -1));
  assert.deepEqual(getHistoryCleanupTasks([]), []);
});
