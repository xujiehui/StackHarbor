'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { preflight } = require('../src/preflight');
const { NightShiftDesktopEngine } = require('../src/engine');

function fixture(context) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-preflight-'));
  const previousPath = process.env.PATH;
  context.after(() => {
    process.env.PATH = previousPath;
    fs.rmSync(root, { recursive: true, force: true });
  });
  process.env.PATH = `${root}${path.delimiter}${previousPath}`;
  const repoPath = path.join(root, 'repo');
  fs.mkdirSync(repoPath);
  const git = (...args) => execFileSync('git', args, { cwd: repoPath, stdio: 'ignore' });
  git('init', '-b', 'main');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'Initial');
  const fake = (name, body) => fs.writeFileSync(path.join(root, name), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
  return { root, git, fake, config: { repoPath, branch: 'main', verifyCmd: 'true' } };
}

test('目标分支不匹配、分离 HEAD 和无效门禁均阻止启动', async context => {
  const { config, git } = fixture(context);
  const result = await preflight({ ...config, branch: 'other', verifyCmd: 'if' });
  assert.match(result.errors.join(' '), /目标分支 other/);
  assert.match(result.errors.join(' '), /门禁/);
  git('switch', '--detach');
  assert.match((await preflight(config)).errors.join(' '), /分离 HEAD/);
});

test('只查询登录状态，预检不执行门禁', async context => {
  const { root, config, fake } = fixture(context);
  fake('claude', `test "$*" = 'auth status' && echo '{"loggedIn":true}'`);
  fake('codex', `test "$*" = 'login status' && echo 'Logged in using ChatGPT' >&2`);
  const marker = path.join(root, 'executed');
  const result = await preflight({ ...config, providers: ['claude', 'codex'], verifyCmd: `touch '${marker}'` });
  assert.deepEqual(result.errors, []);
  assert.ok(!result.warnings.some(message => /登录/.test(message)));
  assert.equal(fs.existsSync(marker), false);
});

test('明确未登录阻止启动，不支持登录检查的旧 CLI 仅提示', async context => {
  const { config, fake } = fixture(context);
  fake('claude', `echo '{"loggedIn":false}'`);
  fake('codex', 'echo "Missing Codex model override" >&2; exit 2');
  const result = await preflight({ ...config, providers: ['claude', 'codex'], verifyCmd: '' });
  assert.deepEqual(result.errors.length, 1);
  assert.match(result.errors[0], /claude 未登录/);
  assert.match(result.warnings.join(' '), /codex/);
  assert.match(result.warnings.join(' '), /门禁/);
});

test('创建 Worktree 时取消不会启动 CLI', async context => {
  const { root, config } = fixture(context);
  const engine = new NightShiftDesktopEngine(root);
  const pending = engine.runLocalTask({ id: 'cancel', title: 'cancel' }, { ...config, claudeCmd: '/usr/bin/false' });
  assert.equal(engine.stopTask('cancel').ok, true);
  const result = await pending;
  assert.equal(result.status, 'canceled');
  assert.equal(result.attempt, 0);
  assert.ok(fs.existsSync(result.worktreePath));
});

test('CLI 故障仍正确分类，不再记录费用未知标记', async context => {
  const { root, config, fake } = fixture(context);
  const engine = new NightShiftDesktopEngine(root);
  for (const [kind, message] of Object.entries({ missing: null, auth: 'Not logged in', network: 'ECONNRESET',
    proxy: 'HTTP 407 Proxy Authentication Required', service: 'HTTP/2 503 Service Unavailable', no_output: '' })) {
    if (message !== null) fake('agent', `printf '%s' '${message}' >&2; exit 1`);
    const result = await engine.runLocalTask({ id: kind, title: kind }, { ...config, claudeCmd: path.join(root, 'agent') });
    assert.equal(result.failureKind, kind);
    assert.equal(result.status, 'needs_human');
    assert.equal(Object.hasOwn(result, 'costUnknown'), false);
  }
});
