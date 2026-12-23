'use strict';

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const run = promisify(execFile);
const { childEnvironment } = require('./execution-policy');

async function resolveDependencyBase(repoPath, baseRefs) {
  if (typeof repoPath !== 'string' || !repoPath || !Array.isArray(baseRefs) || !baseRefs.length ||
      baseRefs.some(reference => typeof reference !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(reference))) {
    throw new Error('缺少有效的仓库或前置任务的完整提交号');
  }

  // --independent 仅保留未被其他输入提交包含的提交。
  const { stdout } = await run('git', ['--no-optional-locks', 'merge-base', '--independent', ...baseRefs], {
    cwd: repoPath, timeout: 10000, env: { ...childEnvironment('git'), GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
  });
  const independent = stdout.trim().split(/\s+/);
  if (independent.length !== 1 || !baseRefs.some(reference => reference.toLowerCase() === independent[0])) {
    throw new Error('前置任务的提交已分叉，没有一个提交包含所有前置结果，请先人工汇合后再重试。');
  }
  return independent[0];
}

module.exports = { resolveDependencyBase };
