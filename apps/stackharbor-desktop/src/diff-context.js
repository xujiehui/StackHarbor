'use strict';

const fs = require('node:fs');
const path = require('node:path');
const execute = require('node:util').promisify(require('node:child_process').execFile);
const { matchProtectedPath } = require('./engine');
const { childEnvironment } = require('./execution-policy');

const maxBytes = 512 * 1024;
const maxLines = 5000;

function authorize(engine, repoPath, taskId, file) {
  if (typeof repoPath !== 'string' || !path.isAbsolute(repoPath) || !taskId || typeof file !== 'string' ||
      /[\\:\x00-\x1f\x7f]/.test(file) || file.split('/').some(part => !part || /^\.{1,2}$|^\.git$/i.test(part))) {
    throw new Error('无效的审查路径');
  }
  const queue = engine.loadState()?.repositories?.[repoPath]?.queue;
  const tasks = queue?.tasks?.filter(task => task.id === taskId);
  const task = tasks?.[0];
  const matches = task?.diffs?.filter(diff => diff.file === file);
  if (tasks?.length !== 1 || !task.worktree || matches?.length !== 1 || matches[0].protectedHit ||
      matchProtectedPath(file, queue.protectedPaths) || engine.activeRuns.has(taskId) ||
      queue.tasks.some(other => other !== task && other.worktree?.worktreePath === task.worktree.worktreePath)) {
    throw new Error('文件不属于可审查的任务或已受保护');
  }
  if (task.commitSha && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(task.commitSha)) throw new Error('无效任务提交');
  const { worktreePath, baseSha } = engine._checkWorktree(repoPath, task.worktree);
  const filename = path.join(worktreePath, file);
  let current = worktreePath;
  for (const part of file.split('/')) {
    current = path.join(current, part);
    const info = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!info) return { worktreePath, baseSha, commitSha: task.commitSha, filename, exists: false };
    if (current === filename ? !info.isFile() || info.nlink !== 1 : !info.isDirectory()) throw new Error('拒绝链接或特殊文件');
  }
  if (fs.realpathSync.native(filename) !== filename) throw new Error('拒绝路径别名');
  return { worktreePath, baseSha, commitSha: task.commitSha, filename, exists: true };
}

async function git(directory, args, noIndex = false) {
  try {
    const result = await execute('git', ['--literal-pathspecs', '--no-optional-locks', ...args], {
      cwd: directory, env: childEnvironment('git'), timeout: 10000, maxBuffer: maxBytes, shell: false,
    });
    return result.stdout;
  } catch (error) {
    if (noIndex && error.code === 1) return error.stdout;
    throw new Error('差异读取失败或超出 512 KiB 限制');
  }
}

async function checkVersion(target, file) {
  const { worktreePath, baseSha, commitSha } = target;
  if (commitSha && (await git(worktreePath, ['rev-parse', 'HEAD'])).trim() !== commitSha) throw new Error('任务提交已变化');
  await git(worktreePath, ['merge-base', '--is-ancestor', baseSha, 'HEAD']);
  for (const revision of [baseSha, commitSha].filter(Boolean)) {
    const entry = await git(worktreePath, ['ls-tree', '-z', revision, '--', file]);
    if (entry && !/^100(?:644|755) blob /.test(entry)) throw new Error('拒绝链接或特殊文件');
  }
}

async function readDiffContext(engine, repoPath, taskId, file) {
  const target = authorize(engine, repoPath, taskId, file);
  const { worktreePath, baseSha, commitSha } = target;
  await checkVersion(target, file);
  const untracked = !commitSha && target.exists &&
    await git(worktreePath, ['ls-files', '--others', '--exclude-standard', '-z', '--', file]) === `${file}\0`;
  const options = ['--no-color', '--no-renames', '--no-ext-diff', '--no-textconv', `--unified=${maxLines}`];
  const args = untracked ? ['diff', '--no-index', ...options, '--', '/dev/null', `./${file}`]
    : ['diff', ...options, baseSha, ...(commitSha ? [commitSha] : []), '--', file];
  const patch = await git(worktreePath, args, untracked);
  const lines = patch.split('\n').filter(Boolean);
  if (lines.length > maxLines || lines.some(line => line.length > 10000)) throw new Error('文件过大，请在编辑器中查看');
  if (!lines.some(line => line.startsWith('@@ ')) || patch.includes('\0')) throw new Error('没有可显示的文本差异');
  const latest = authorize(engine, repoPath, taskId, file);
  if (latest.filename !== target.filename || latest.baseSha !== baseSha || latest.commitSha !== commitSha) throw new Error('任务已变化');
  let inHunk = false;
  return { file, lines: lines.map(text => {
    const hunk = text.startsWith('@@ ');
    if (hunk) inHunk = true;
    const type = hunk ? 'hunk' : inHunk && text.startsWith('+') ? 'add' : inHunk && text.startsWith('-') ? 'del' : 'ctx';
    return { t: type, s: text };
  }) };
}

async function openDiffEditor(engine, repoPath, taskId, file, editor, line) {
  if (!['code', 'cursor'].includes(editor) || !Number.isSafeInteger(line) || line < 1 || line > 2147483647) {
    throw new Error('无效编辑器或行号');
  }
  const target = authorize(engine, repoPath, taskId, file);
  await checkVersion(target, file);
  const latest = authorize(engine, repoPath, taskId, file);
  if (!latest.exists || latest.filename !== target.filename || latest.baseSha !== target.baseSha || latest.commitSha !== target.commitSha) {
    throw new Error('文件已删除或任务已变化');
  }
  try {
    await execute(editor, ['--goto', `${latest.filename}:${line}`], { env: childEnvironment('editor'), shell: false, timeout: 15000 });
    return { ok: true };
  } catch {
    throw new Error(`无法启动 ${editor}，请确认已安装命令行工具`);
  }
}

module.exports = { readDiffContext, openDiffEditor };
