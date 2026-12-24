'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');
const { promisify } = require('node:util');
const execute = promisify(require('node:child_process').execFile);
const { childEnvironment } = require('./execution-policy');

async function git(directory, ...args) {
  const { stdout } = await execute('git', ['--no-optional-locks', ...args], { cwd: directory, env: childEnvironment('git') });
  return stdout;
}

function findOwner(queue, worktreePath, branchName) {
  if (!Array.isArray(queue?.tasks)) return null;
  const matches = queue.tasks.filter(task => task?.worktree?.worktreePath === worktreePath);
  if (matches.length !== 1 || matches[0].worktree.branchName !== branchName) return null;
  return matches[0];
}

// Recheck persisted ownership after the native prompt, before mergeReviewedTask(..., true).
function assertCleanupAllowed(engine, taskId, repoPath, worktree, commitSha, targetBranch) {
  const queue = engine.loadState()?.repositories?.[repoPath]?.queue;
  const task = findOwner(queue, worktree.worktreePath, worktree.branchName);
  if (!task || !task.id || task.id !== taskId || task.status !== 'merged' ||
      task.worktree.baseSha !== worktree.baseSha || task.commitSha !== commitSha ||
      task.baseBranch !== targetBranch || !targetBranch || targetBranch === 'HEAD' ||
      targetBranch === worktree.branchName || engine.activeRuns.has(taskId)) {
    throw new Error('无法确认任务已验收合并，已保留 Worktree');
  }
  return queue.protectedPaths;
}

async function listWorktrees(engine, repoPath) {
  const root = engine._worktreeRoot();
  const registrations = await git(repoPath, '-c', 'core.quotePath=false', 'worktree', 'list', '--porcelain');
  const queue = engine.loadState()?.repositories?.[repoPath]?.queue;
  const entries = [];
  for (const record of registrations.split('\n\n')) {
    const fields = record.split('\n');
    const worktreePath = path.normalize(fields[0].slice('worktree '.length));
    const slug = path.basename(worktreePath);
    if (!/^task-[0-9a-f-]{36}$/.test(slug) || worktreePath !== path.join(root, slug)) continue;
    const branchName = `nightshift/${slug}`;
    const registered = fields.includes(`branch refs/heads/${branchName}`);
    const task = registered ? findOwner(queue, worktreePath, branchName) : null;
    const head = fields.find(field => field.startsWith('HEAD '))?.slice(5);
    // An orphan has no known starting commit. HEAD is only used for openWorktree.
    const worktree = { worktreePath, branchName, baseSha: task?.worktree.baseSha || head };
    const entry = {
      worktree, taskId: task?.id ?? null, taskTitle: task?.title, status: task?.status,
      commitSha: task?.commitSha, baseBranch: task?.baseBranch, orphan: !task,
      sizeBytes: null, modifiedAt: null, canOpen: false, canCleanup: false,
      reason: '目录缺失或路径无法验证',
    };
    entries.push(entry);
    try {
      if (await fs.realpath(worktreePath) !== worktreePath) continue;
      const stats = await fs.stat(worktreePath);
      if (!stats.isDirectory()) continue;
      entry.modifiedAt = stats.mtimeMs;
      const usage = await execute('du', ['-sk', worktreePath], { env: childEnvironment('diagnostics') }).catch(() => null);
      if (usage) entry.sizeBytes = Number.parseInt(usage.stdout, 10) * 1024;
      entry.canOpen = registered && /^[a-f0-9]{40,64}$/.test(worktree.baseSha);
      entry.reason = !registered ? '分支已更改' : !task ? '孤立 · 仅可打开' : '尚未验收合并';
      if (!task || task.status !== 'merged') continue;
      entry.reason = 'Worktree 已锁定';
      if (fields.some(field => /^locked(?: |$)/.test(field))) continue;
      const protectedPaths = assertCleanupAllowed(engine, task.id, repoPath, worktree, task.commitSha, task.baseBranch);
      entry.reason = '工作区有改动或无法验证';
      if (await git(worktreePath, 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none')) continue;
      engine.confirmReview(task.id, repoPath, worktree, task.commitSha, protectedPaths);
      entry.reason = '无法核实目标分支包含任务提交';
      const target = `refs/heads/${task.baseBranch}`;
      await git(repoPath, 'check-ref-format', target);
      await git(repoPath, 'merge-base', '--is-ancestor', worktree.baseSha, task.commitSha);
      await git(repoPath, 'merge-base', '--is-ancestor', task.commitSha, target);
      entry.canCleanup = true;
      entry.reason = '已合并 · 工作区干净';
    } catch {
      // A failed check must never enable cleanup or hide the other entries.
      entry.reason = '无法验证，已保留 Worktree';
    }
  }
  return entries;
}

module.exports = { listWorktrees, assertCleanupAllowed };
