'use strict';

const fs = require('fs/promises');
const os = require('os');
const { childEnvironment } = require('./execution-policy');
const { executeFileAsync: execute } = require('./platform-process');

async function preflight({ repoPath, branch, providers = [], verifyCmd } = {}) {
  const errors = [];
  const warnings = [];
  const env = childEnvironment('preflight');
  const options = { env, timeout: 8000, maxBuffer: 65536 };

  if (!repoPath) errors.push('请选择 Git 仓库');
  else {
    try {
      const { stdout } = await execute('git', ['rev-parse', '--show-toplevel', '--symbolic-full-name', 'HEAD'], { ...options, cwd: repoPath });
      const reference = stdout.trim().split('\n').pop();
      if (!reference.startsWith('refs/heads/')) errors.push('当前 Git 仓库处于分离 HEAD 状态，请切换到目标分支');
      else if (branch && reference !== `refs/heads/${branch}`) errors.push(`当前分支 ${reference.slice(11)} 与目标分支 ${branch} 不一致，请先切换分支`);
    } catch {
      errors.push('无法读取 Git 仓库，请检查 Git 安装、仓库路径和初始提交');
    }
    try {
      const { bavail, bsize } = await fs.statfs(repoPath);
      const freeBytes = bavail * bsize;
      if (freeBytes < 100 * 1024 ** 2) errors.push('磁盘可用空间不足 100 MiB，请先清理空间');
      else if (freeBytes < 1024 ** 3) warnings.push('磁盘可用空间不足 1 GiB，请留意 Worktree 占用');
    } catch {
      warnings.push('无法确认仓库所在磁盘的可用空间');
    }
  }

  if (!verifyCmd?.trim()) warnings.push('未配置独立门禁，任务不能自动通过验收');
  else if (process.platform === 'win32') {
    // cmd.exe has no parse-only switch. Never run a trusted gate during preflight.
    warnings.push('Windows 门禁使用 cmd.exe，命令语法将在实际执行时检查。');
  } else {
    try {
      await execute('/bin/sh', ['-n', '-c', verifyCmd], options);
    } catch {
      errors.push('独立门禁命令语法检查失败');
    }
  }

  for (const provider of new Set(providers)) {
    if (provider !== 'claude' && provider !== 'codex') {
      errors.push('不支持的 CLI 类型');
      continue;
    }
    const args = provider === 'claude' ? ['auth', 'status'] : ['login', 'status'];
    let status;
    try {
      status = await execute(provider, args, { ...options, env: childEnvironment(provider), cwd: os.tmpdir() });
    } catch (error) {
      if (['ENOENT', 'EACCES'].includes(error.code)) {
        errors.push(`找不到或无法启动 ${provider}，请检查 CLI 安装和 PATH`);
        continue;
      }
      status = error;
    }
    const output = `${status.stdout || ''}\n${status.stderr || ''}`;
    if (/"loggedIn"\s*:\s*false|not (?:logged|signed) in|未登录/i.test(output)) {
      errors.push(`${provider} 未登录，请先执行 ${provider === 'claude' ? 'claude auth login' : 'codex login'}`);
    } else if (status.code || !/"loggedIn"\s*:\s*true|logged in|已登录/i.test(output)) {
      warnings.push(`无法确认 ${provider} 登录状态，请在终端检查 ${provider} ${args.join(' ')}`);
    }
  }
  return { errors, warnings };
}

module.exports = { preflight };
