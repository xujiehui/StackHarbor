'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { NightShiftDesktopEngine } = require('../src/engine');
const { readDiffContext, openDiffEditor } = require('../src/diff-context');
const { buildReviewRows, getReviewFiles } = require('../src/renderer/diff-review');

function fixture(context) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift diff-')));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const repoPath = path.join(directory, 'repo');
  fs.mkdirSync(repoPath);
  const engine = new NightShiftDesktopEngine(path.join(directory, 'data'));
  const git = (...args) => execFileSync('git', args, { cwd: repoPath, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.org');
  git('config', 'commit.gpgsign', 'false');
  const file = 'example $(echo test) [1].js';
  const original = Array.from({ length: 300 }, (_, index) => `line ${index + 1}\n`).join('');
  fs.writeFileSync(path.join(repoPath, file), original);
  fs.writeFileSync(path.join(repoPath, 'deleted'), 'before\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  const slug = `task-${randomUUID()}`;
  const branchName = `nightshift/${slug}`;
  const worktreePath = path.join(engine._worktreeRoot(), slug);
  const worktree = { branchName, worktreePath, baseSha: git('rev-parse', 'HEAD') };
  git('worktree', 'add', '-q', '-b', branchName, worktreePath);
  const filename = path.join(worktreePath, file);
  fs.writeFileSync(filename, original.replace('line 42', 'changed'));
  fs.unlinkSync(path.join(worktreePath, 'deleted'));
  const task = { id: 'task', worktree, diffs: [{ file }, { file: 'deleted' }] };
  const queue = { tasks: [task], protectedPaths: ['.env*', 'private/**'] };
  engine.loadState = () => ({ repositories: { [repoPath]: { queue } } });
  const read = name => readDiffContext(engine, repoPath, task.id, name);
  const open = (name, editor, line) => openDiffEditor(engine, repoPath, task.id, name, editor, line);
  return { directory, git, worktreePath, file, filename, task, queue, read, open };
}

test('完整上下文保留首尾与行号，支持未跟踪、删除和已提交文件', async context => {
  const { git, worktreePath, file, filename, task, read, open } = fixture(context);
  fs.writeFileSync(path.join(worktreePath, 'new'), 'new file\n');
  task.diffs.push({ file: 'new' });
  assert.ok((await read('new')).lines.some(line => line.t === 'add' && line.s === '+new file'));
  assert.ok((await read('deleted')).lines.some(line => line.t === 'del' && line.s === '-before'));
  await assert.rejects(open('deleted', 'cursor', 1), /删除/);
  git('-C', worktreePath, 'add', '-A');
  git('-C', worktreePath, 'commit', '-qm', 'result');
  task.commitSha = git('-C', worktreePath, 'rev-parse', 'HEAD');
  fs.writeFileSync(filename, 'unsaved\n');
  const rows = buildReviewRows((await read(file)).lines, false).filter(row => row.after);
  assert.equal(rows.length, 300);
  assert.equal(rows[0].after.text, ' line 1');
  assert.deepEqual(rows[41].after, { number: 42, text: '+changed' });
  assert.equal(rows[299].after.text, ' line 300');
});

test('拒绝越界路径、未授权文件、已保护文件、链接与重复归属', async context => {
  const { file, filename, task, queue, read, open, worktreePath } = fixture(context);
  const excluded = ['../outside', '/etc/passwd', '.git/config', 'src/.env.local', 'private/nested/secret', 'src\\other'];
  task.diffs.push(...excluded.map(file => ({ file })), { file: 'hidden', protectedHit: true });
  assert.deepEqual(getReviewFiles(task.diffs, queue.protectedPaths).map(diff => diff.file), [file, 'deleted']);
  for (const name of [...excluded, 'hidden', 'unknown']) {
    await assert.rejects(read(name));
    await assert.rejects(open(name, 'code', 1));
  }
  queue.tasks.push({ ...task, id: 'other' });
  await assert.rejects(read(file));
  queue.tasks.pop();
  fs.unlinkSync(filename);
  fs.symlinkSync('/etc/passwd', filename);
  fs.symlinkSync('/etc', path.join(worktreePath, 'link'));
  task.diffs.push({ file: 'link/passwd' });
  for (const name of [file, 'link/passwd']) {
    await assert.rejects(read(name), /链接/);
    await assert.rejects(open(name, 'cursor', 1), /链接/);
  }
});

test('假编辑器仅收到 --goto 和原样绝对路径行号', async context => {
  const { directory, file, filename, open } = fixture(context);
  const originalPath = process.env.PATH;
  context.after(() => { process.env.PATH = originalPath; });
  process.env.PATH = directory + path.delimiter + originalPath;
  for (const editor of ['cursor', 'code']) {
    const command = path.join(directory, editor);
    fs.writeFileSync(command, '#!/bin/sh\nprintf "%s\\n" "$@" > "$0.args"\n', { mode: 0o700 });
    await open(file, editor, 42);
    assert.equal(fs.readFileSync(`${command}.args`, 'utf8'), `--goto\n${filename}:42\n`);
  }
  await assert.rejects(open(file, '/bin/sh', 42), /编辑器/);
  await assert.rejects(open(file, 'cursor', '1;echo'), /行号/);
  await assert.rejects(open(file, 'cursor', 0), /行号/);
});
