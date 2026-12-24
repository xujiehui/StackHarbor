'use strict';

const { execFile } = require('node:child_process');
const { realpath } = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');
const run = promisify(execFile);
const { childEnvironment } = require('./execution-policy');

async function readActiveScope(engine, repoPath, taskId, worktree) {
  const current = engine.activeRuns.get(taskId);
  if (!current || current.canceled) throw new Error('任务不在运行中');
  const { branchName, worktreePath, baseSha } = worktree || {};
  if (typeof repoPath !== 'string' || !path.isAbsolute(repoPath) ||
      typeof branchName !== 'string' || !/^nightshift\/task-[0-9a-f-]{36}$/.test(branchName) ||
      typeof baseSha !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseSha) ||
      worktreePath !== path.join(engine._worktreeRoot(), path.basename(branchName)) ||
      await realpath(worktreePath) !== worktreePath) throw new Error('无效的任务 Worktree');

  // 轮询不调用同步的 _checkWorktree，避免 Git 阻塞主进程。
  async function git(directory, ...args) {
    const { stdout } = await run('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
      cwd: directory, timeout: 5000, env: { ...childEnvironment('git'), GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
    });
    return stdout;
  }
  const registrations = await git(repoPath, '-c', 'core.quotePath=false', 'worktree', 'list', '--porcelain');
  if (!registrations.split('\n\n').some(record => {
    const fields = record.split('\n');
    return fields[0].startsWith('worktree ') && path.normalize(fields[0].slice('worktree '.length)) === worktreePath &&
      fields.includes(`branch refs/heads/${branchName}`);
  })) throw new Error('Worktree 不属于所选仓库或分支已切换');

  const files = new Set();
  for (const args of [
    ['diff', '--no-renames', '--name-only', '-z', baseSha, 'HEAD', '--'],
    ['diff', '--no-renames', '--name-only', '-z', 'HEAD', '--'],
    ['ls-files', '--others', '--exclude-standard', '-z', '--'],
  ]) {
    const output = await git(worktreePath, ...args);
    for (const file of output.split('\0')) {
      if (!file) continue;
      if (path.win32.isAbsolute(file) || file.split(/[\\/]/).includes('..')) throw new Error('无效的文件路径');
      files.add(file);
    }
  }
  if (engine.activeRuns.get(taskId) !== current || current.canceled) throw new Error('任务已结束');
  return [...files];
}

async function previewMerge(repoPath, targetBranch, commitSha) {
  const blocked = message => ({ ok: false, message });
  if (typeof repoPath !== 'string' || !repoPath || typeof targetBranch !== 'string' || !targetBranch ||
      targetBranch === 'HEAD' || typeof commitSha !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(commitSha)) {
    return blocked('缺少有效的仓库、目标分支或完整提交号');
  }

  const git = async (...args) => {
    const { stdout } = await run('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
      cwd: repoPath, timeout: 10000, env: { ...childEnvironment('git'), GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
    });
    return stdout.trim();
  };
  async function isAncestor(ancestor, descendant) {
    try {
      await git('merge-base', '--is-ancestor', ancestor, descendant);
      return true;
    } catch (error) {
      if (error.code === 1) return false;
      throw error;
    }
  }

  try {
    const targetRef = `refs/heads/${targetBranch}`;
    await git('check-ref-format', targetRef);
    const targetSha = await git('show-ref', '--verify', '--hash', targetRef);
    if (await isAncestor(commitSha, targetSha)) return { ok: true, message: '目标分支已包含任务提交' };
    if (await git('symbolic-ref', '-q', 'HEAD').catch(error => {
      if (error.code === 1) return '';
      throw error;
    }) !== targetRef) return blocked(`请先切换到目标分支 ${targetBranch}`);
    if (await git('status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none')) {
      return blocked('目标工作区有未提交改动，不能快进合并');
    }
    if (!await isAncestor(targetSha, commitSha)) return blocked('目标分支与任务提交已分叉，不能快进合并');
    return { ok: true, message: '当前可快进，实际验收时仍需复核' };
  } catch {
    return blocked('无法完成只读预判，请核对仓库、目标分支及任务提交');
  }
}

module.exports = { previewMerge, readActiveScope };
